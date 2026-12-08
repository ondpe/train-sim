import * as THREE from 'three';
import { PbfReader } from 'pbf';
import { VectorTile } from '@mapbox/vector-tile';
import { DETAIL_DEM_ZOOM, type TerrainQuery } from '../physics/terrainQuery';
import type { TrackSpline } from '../rail/trackSpline';
import { appendSmoothRibbon } from './ribbon';
import { createSmoothTerrainMaterial, type TerrainSeasonUniforms } from './terrainShader';

const TILE_ZOOM = DETAIL_DEM_ZOOM; // 12 (~6.3 km per tile, ~24.5 m DEM)
const TILE_N = 2 ** TILE_ZOOM;
const DEM_RES = 256;
const SPLAT_RES = 256;
const SPLAT_PAD = 4;
const SKIRT_DROP_M = 40;
const MAX_CONCURRENT_FETCHES = 6;

interface LoadedWorldTile {
  key: string;
  tx: number;
  ty: number;
  cx: number;
  cz: number;
  group: THREE.Group;
  splatTex: THREE.DataTexture;
  terrainMat: THREE.Material;
  lastUsedMs: number;
}

export interface RailWorldStreamerCallbacks {
  onTileLoaded?: (tx: number, ty: number) => void;
  onTileEvicted?: (tx: number, ty: number) => void;
}

function latLonToTile(lat: number, lon: number, z: number): [number, number] {
  const n = 2 ** z;
  const x = Math.floor(((lon + 180) / 360) * n);
  const latRad = (lat * Math.PI) / 180;
  const y = Math.floor(((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n);
  return [x, y];
}

function tilePixelToLatLon(tx: number, ty: number, px: number, py: number, extent: number, z: number): [number, number] {
  const n = 2 ** z;
  const lon = ((tx + px / extent) / n) * 360 - 180;
  const latRad = Math.atan(Math.sinh(Math.PI * (1 - (2 * (ty + py / extent)) / n)));
  const lat = (latRad * 180) / Math.PI;
  return [lat, lon];
}

async function maybeGunzip(bytes: Uint8Array): Promise<Uint8Array> {
  if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b && typeof DecompressionStream !== 'undefined') {
    const stream = new Blob([bytes.buffer as ArrayBuffer]).stream().pipeThrough(new DecompressionStream('gzip'));
    const buf = await new Response(stream).arrayBuffer();
    return new Uint8Array(buf);
  }
  return bytes;
}

function makeLayerMesh(positions: number[], mat: THREE.Material): THREE.Mesh | null {
  if (positions.length === 0) return null;
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geom.computeVertexNormals();
  geom.computeBoundingSphere();
  return new THREE.Mesh(geom, mat);
}

/**
 * Smooth procedural landscape streamer (ported from prague-flight-sim):
 * Streams z=12 (~6.3×6.3 km) Terrarium DEM + OpenFreeMap MVT splat tiles around the train,
 * with analytical border-seamless normals, seasonal heatmap shading (Jaro/Léto/Podzim/Zima),
 * and clean depression beneath the high-resolution conforming rail corridor.
 */
export class RailWorldStreamer {
  readonly group = new THREE.Group();

  private readonly terrain: TerrainQuery;
  private readonly seasonUniforms: TerrainSeasonUniforms;
  private readonly splines: TrackSpline[];
  private readonly callbacks: RailWorldStreamerCallbacks;
  private readonly mPerLat = 111320;
  private readonly mPerLon: number;
  private readonly radiusTiles: number;
  private readonly maxCachedTiles: number;
  private readonly meshDivs: number;

  private readonly demCanvas: HTMLCanvasElement;
  private readonly demCtx: CanvasRenderingContext2D;
  private readonly splatCanvas: HTMLCanvasElement;
  private readonly splatCtx: CanvasRenderingContext2D;

  private readonly overpassCoords: [number, number][] = [];
  private readonly roadTiers: Record<
    'm' | 't' | 'p' | 's',
    { halfW: number; yOff: number; smoothIters: number; minSegM: number; mat: THREE.Material }
  >;

  private readonly loaded = new Map<string, LoadedWorldTile>();
  private readonly pending = new Set<string>();
  private readonly queue: { tx: number; ty: number; dist2: number }[] = [];
  private activeFetches = 0;

  private tileTemplate: string | null = null;
  private templateRequested = false;
  private lastCenterKey = '';
  private updateAccum = 1.0;

  constructor(
    terrain: TerrainQuery,
    seasonUniforms: TerrainSeasonUniforms,
    splines: TrackSpline[],
    isMobile: boolean,
    callbacks: RailWorldStreamerCallbacks = {},
  ) {
    this.terrain = terrain;
    this.seasonUniforms = seasonUniforms;
    this.splines = splines;
    this.callbacks = callbacks;
    this.mPerLon = 111320 * Math.cos((terrain.meta.originLat * Math.PI) / 180);
    this.radiusTiles = isMobile ? 2 : 3;
    this.maxCachedTiles = isMobile ? 24 : 56;
    this.meshDivs = isMobile ? 64 : 112;

    for (const sp of splines) {
      for (const ov of sp.route.roadOverpasses ?? []) {
        const smp = sp.sample(ov.s, 0);
        this.overpassCoords.push([smp.x, smp.z]);
      }
    }

    this.demCanvas = document.createElement('canvas');
    this.demCanvas.width = DEM_RES;
    this.demCanvas.height = DEM_RES;
    this.demCtx = this.demCanvas.getContext('2d', { willReadFrequently: true })!;

    this.splatCanvas = document.createElement('canvas');
    this.splatCanvas.width = SPLAT_RES + SPLAT_PAD * 2;
    this.splatCanvas.height = SPLAT_RES + SPLAT_PAD * 2;
    this.splatCtx = this.splatCanvas.getContext('2d', { willReadFrequently: true })!;

    this.roadTiers = {
      s: {
        halfW: 3.8,
        yOff: 0.32,
        smoothIters: 1,
        minSegM: 10,
        mat: new THREE.MeshLambertMaterial({
          color: '#7d838c',
          flatShading: true,
          side: THREE.DoubleSide,
          polygonOffset: true,
          polygonOffsetFactor: -4,
          polygonOffsetUnits: -4,
        }),
      },
      p: {
        halfW: 5.5,
        yOff: 0.38,
        smoothIters: 1,
        minSegM: 10,
        mat: new THREE.MeshLambertMaterial({
          color: '#676d76',
          flatShading: true,
          side: THREE.DoubleSide,
          polygonOffset: true,
          polygonOffsetFactor: -4.4,
          polygonOffsetUnits: -4.4,
        }),
      },
      t: {
        halfW: 7.8,
        yOff: 0.44,
        smoothIters: 1,
        minSegM: 12,
        mat: new THREE.MeshLambertMaterial({
          color: '#545b65',
          flatShading: true,
          side: THREE.DoubleSide,
          polygonOffset: true,
          polygonOffsetFactor: -5,
          polygonOffsetUnits: -5,
        }),
      },
      m: {
        halfW: 11.0,
        yOff: 0.5,
        smoothIters: 1,
        minSegM: 12,
        mat: new THREE.MeshLambertMaterial({
          color: '#434952',
          flatShading: true,
          side: THREE.DoubleSide,
          polygonOffset: true,
          polygonOffsetFactor: -5.4,
          polygonOffsetUnits: -5.4,
        }),
      },
    };
  }

  private latLonToXZ(lat: number, lon: number): [number, number] {
    return [
      (lon - this.terrain.meta.originLon) * this.mPerLon,
      -(lat - this.terrain.meta.originLat) * this.mPerLat,
    ];
  }

  private xzToLatLon(x: number, z: number): [number, number] {
    return [
      this.terrain.meta.originLat - z / this.mPerLat,
      this.terrain.meta.originLon + x / this.mPerLon,
    ];
  }

  private async ensureTemplate(): Promise<void> {
    if (this.templateRequested) return;
    this.templateRequested = true;
    try {
      const res = await fetch('https://tiles.openfreemap.org/planet', {
        signal: AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined,
      });
      if (!res.ok) return;
      const tj = (await res.json()) as { tiles?: string[] };
      if (tj.tiles && tj.tiles.length > 0) {
        this.tileTemplate = tj.tiles[0];
        this.lastCenterKey = '';
      }
    } catch {
      // Offline fallback: base horizon terrain + conforming rail corridor stay active
    }
  }

  private async fetchDemTile(tx: number, ty: number): Promise<Float32Array | null> {
    const url = `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${TILE_ZOOM}/${tx}/${ty}.png`;
    try {
      const res = await fetch(url, {
        mode: 'cors',
        signal: AbortSignal.timeout ? AbortSignal.timeout(9000) : undefined,
      });
      if (!res.ok) return null;
      const blob = await res.blob();
      const bitmap =
        typeof createImageBitmap === 'function'
          ? await createImageBitmap(blob, { colorSpaceConversion: 'none', premultiplyAlpha: 'none' }).catch(() =>
              createImageBitmap(blob),
            )
          : null;
      if (!bitmap) return null;
      this.demCtx.clearRect(0, 0, DEM_RES, DEM_RES);
      this.demCtx.drawImage(bitmap, 0, 0, DEM_RES, DEM_RES);
      bitmap.close();
      const rgba = this.demCtx.getImageData(0, 0, DEM_RES, DEM_RES).data;
      let cur = new Float32Array(DEM_RES * DEM_RES);
      for (let i = 0; i < cur.length; i++) {
        const o = i * 4;
        cur[i] = rgba[o] * 256 + rgba[o + 1] + rgba[o + 2] / 256 - 32768;
      }

      // 2 gentle 3×3 binomial smoothing passes on interior pixels (1-px border untouched for seamless tile seams)
      let tmp = new Float32Array(cur.length);
      for (let pass = 0; pass < 2; pass++) {
        tmp.set(cur);
        for (let y = 1; y < DEM_RES - 1; y++) {
          const row = y * DEM_RES;
          const up = row - DEM_RES;
          const dn = row + DEM_RES;
          for (let x = 1; x < DEM_RES - 1; x++) {
            tmp[row + x] =
              (cur[up + x - 1] +
                2 * cur[up + x] +
                cur[up + x + 1] +
                2 * cur[row + x - 1] +
                4 * cur[row + x] +
                2 * cur[row + x + 1] +
                cur[dn + x - 1] +
                2 * cur[dn + x] +
                cur[dn + x + 1]) *
              0.0625;
          }
        }
        const swap = cur;
        cur = tmp;
        tmp = swap;
      }
      return cur;
    } catch {
      return null;
    }
  }

  private buildLandcoverSplatTexture(tile: VectorTile): THREE.DataTexture {
    const ctx = this.splatCtx;
    const S = SPLAT_RES;
    const P = SPLAT_PAD;
    const FULL = S + P * 2;

    const fillLayerPolys = (
      layer: VectorTile['layers'][string] | undefined,
      colorForClass: (cls: unknown) => string | null,
    ) => {
      if (!layer) return;
      for (let i = 0; i < layer.length; i++) {
        const feat = layer.feature(i);
        if (feat.type !== 3) continue;
        const fill = colorForClass(feat.properties.class);
        if (!fill) continue;
        const scale = S / feat.extent;
        const geom = feat.loadGeometry();
        ctx.fillStyle = fill;
        ctx.beginPath();
        for (const ring of geom) {
          if (!ring || ring.length < 3) continue;
          ctx.moveTo(P + ring[0].x * scale, P + ring[0].y * scale);
          for (let k = 1; k < ring.length; k++) {
            ctx.lineTo(P + ring[k].x * scale, P + ring[k].y * scale);
          }
          ctx.closePath();
        }
        ctx.fill('evenodd');
      }
    };

    // Pass 1: R = forest, G = residential, B = industrial/commercial
    ctx.save();
    ctx.globalCompositeOperation = 'source-over';
    ctx.filter = 'none';
    ctx.fillStyle = '#000000';
    ctx.fillRect(0, 0, FULL, FULL);

    ctx.globalCompositeOperation = 'lighter';
    ctx.filter = 'blur(1.1px)';
    fillLayerPolys(tile.layers.landcover, (cls) => (cls === 'wood' ? '#ff0000' : null));
    fillLayerPolys(tile.layers.landuse, (cls) =>
      cls === 'residential'
        ? '#00ff00'
        : cls === 'industrial' || cls === 'commercial'
          ? '#0000ff'
          : null,
    );
    ctx.restore();

    const rgbData = ctx.getImageData(P, P, S, S).data;
    const out = new Uint8Array(S * S * 4);
    for (let i = 0; i < out.length; i += 4) {
      out[i] = rgbData[i];
      out[i + 1] = rgbData[i + 1];
      out[i + 2] = rgbData[i + 2];
      out[i + 3] = 0;
    }

    // Pass 2: A = water (lakes, rivers, streams)
    ctx.save();
    ctx.globalCompositeOperation = 'source-over';
    ctx.filter = 'none';
    ctx.fillStyle = '#000000';
    ctx.fillRect(0, 0, FULL, FULL);
    ctx.filter = 'blur(0.6px)';

    fillLayerPolys(tile.layers.water, (cls) => (cls === 'swimming_pool' ? null : '#ffffff'));

    const wwLayer = tile.layers.waterway;
    if (wwLayer) {
      ctx.strokeStyle = '#ffffff';
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      for (let i = 0; i < wwLayer.length; i++) {
        const feat = wwLayer.feature(i);
        if (feat.type !== 2) continue;
        const cls = feat.properties.class;
        if (cls !== 'river' && cls !== 'canal' && cls !== 'stream') continue;
        const scale = S / feat.extent;
        ctx.lineWidth = cls === 'stream' ? 0.95 : 2.1;
        const geom = feat.loadGeometry();
        ctx.beginPath();
        for (const line of geom) {
          if (!line || line.length < 2) continue;
          ctx.moveTo(P + line[0].x * scale, P + line[0].y * scale);
          for (let k = 1; k < line.length; k++) {
            ctx.lineTo(P + line[k].x * scale, P + line[k].y * scale);
          }
        }
        ctx.stroke();
      }
    }
    ctx.restore();

    const waterData = ctx.getImageData(P, P, S, S).data;
    for (let i = 0; i < out.length; i += 4) {
      out[i + 3] = waterData[i];
    }

    const tex = new THREE.DataTexture(out, S, S, THREE.RGBAFormat);
    tex.minFilter = THREE.LinearFilter;
    tex.magFilter = THREE.LinearFilter;
    tex.wrapS = THREE.ClampToEdgeWrapping;
    tex.wrapT = THREE.ClampToEdgeWrapping;
    tex.generateMipmaps = false;
    tex.flipY = false;
    tex.needsUpdate = true;
    return tex;
  }

  private buildTileTerrainMesh(
    tx: number,
    ty: number,
    splatTex: THREE.DataTexture,
  ): { mesh: THREE.Mesh; mat: THREE.Material } {
    const N = this.meshDivs;
    const cols = N + 1;
    const mainVerts = cols * cols;
    const skirtVerts = cols * 4;
    const totalVerts = mainVerts + skirtVerts;

    const positions = new Float32Array(totalVerts * 3);
    const normals = new Float32Array(totalVerts * 3);
    const uvs = new Float32Array(totalVerts * 2);
    const heights = new Float32Array(mainVerts);
    const portalFlags = new Uint8Array(mainVerts);
    const corrFlags = new Uint8Array(mainVerts);

    const lon0 = (tx / TILE_N) * 360 - 180;
    const lon1 = ((tx + 1) / TILE_N) * 360 - 180;
    const x0 = (lon0 - this.terrain.meta.originLon) * this.mPerLon;
    const x1 = (lon1 - this.terrain.meta.originLon) * this.mPerLon;
    const cellW = (x1 - x0) / N;

    let zFirst = 0;
    let zLast = 0;
    for (let iz = 0; iz <= N; iz++) {
      const v = iz / N;
      const fy = ty + v;
      const lat = (Math.atan(Math.sinh(Math.PI * (1 - (2 * fy) / TILE_N))) * 180) / Math.PI;
      const wz = -(lat - this.terrain.meta.originLat) * this.mPerLat;
      if (iz === 0) zFirst = wz;
      if (iz === N) zLast = wz;

      for (let ix = 0; ix <= N; ix++) {
        const u = ix / N;
        const wx = x0 + u * (x1 - x0);
        const idx = iz * cols + ix;
        let h = this.terrain.sampleTileDem(tx, ty, u, v, wx, wz);

        // Mark & depress vertices inside the high-resolution conforming rail corridor so 60 m z=12 triangles
        // never bridge across deep railway cuttings (e.g. Řepy / Stodůlky / Cibulka) or tunnel portals.
        if (this.terrain.isCorridorPoint(wx, wz)) {
          corrFlags[idx] = 1;
          const corrH = this.terrain.sampleRawHeight(wx, wz);
          h = Math.min(h - 1.5, corrH - 2.4);
          for (let s = 0; s < this.splines.length; s++) {
            if (this.splines[s].isNearTunnelPortal(wx, wz, 55)) {
              portalFlags[idx] = 1;
              break;
            }
          }
        }

        heights[idx] = h;
        positions[idx * 3] = wx;
        positions[idx * 3 + 1] = h;
        positions[idx * 3 + 2] = wz;
        uvs[idx * 2] = u;
        uvs[idx * 2 + 1] = v;
      }
    }

    // Analytical surface normals from elevation gradient (zero skirt corruption)
    const cellH = Math.abs(zLast - zFirst) / N;
    for (let iz = 0; iz <= N; iz++) {
      const izL = Math.max(0, iz - 1);
      const izR = Math.min(N, iz + 1);
      const spanZ = Math.max(1, izR - izL) * cellH;
      for (let ix = 0; ix <= N; ix++) {
        const ixL = Math.max(0, ix - 1);
        const ixR = Math.min(N, ix + 1);
        const spanX = Math.max(1, ixR - ixL) * cellW;
        const idx = iz * cols + ix;

        const dhdx = (heights[iz * cols + ixR] - heights[iz * cols + ixL]) / spanX;
        const dhdz = (heights[izR * cols + ix] - heights[izL * cols + ix]) / spanZ;
        const invLen = 1 / Math.hypot(dhdx, 1, dhdz);
        normals[idx * 3] = -dhdx * invLen;
        normals[idx * 3 + 1] = invLen;
        normals[idx * 3 + 2] = -dhdz * invLen;
      }
    }

    const skirtBase = mainVerts;
    const setSkirtVert = (dstIdx: number, srcIdx: number) => {
      positions[dstIdx * 3] = positions[srcIdx * 3];
      positions[dstIdx * 3 + 1] = positions[srcIdx * 3 + 1] - SKIRT_DROP_M;
      positions[dstIdx * 3 + 2] = positions[srcIdx * 3 + 2];
      normals[dstIdx * 3] = normals[srcIdx * 3];
      normals[dstIdx * 3 + 1] = normals[srcIdx * 3 + 1];
      normals[dstIdx * 3 + 2] = normals[srcIdx * 3 + 2];
      uvs[dstIdx * 2] = uvs[srcIdx * 2];
      uvs[dstIdx * 2 + 1] = uvs[srcIdx * 2 + 1];
    };

    const topSkirt = skirtBase;
    const botSkirt = skirtBase + cols;
    const leftSkirt = skirtBase + cols * 2;
    const rightSkirt = skirtBase + cols * 3;
    for (let i = 0; i <= N; i++) {
      setSkirtVert(topSkirt + i, i);
      setSkirtVert(botSkirt + i, N * cols + i);
      setSkirtVert(leftSkirt + i, i * cols);
      setSkirtVert(rightSkirt + i, i * cols + N);
    }

    const triInCorridor = (i0: number, i1: number, i2: number): boolean => {
      if (portalFlags[i0] || portalFlags[i1] || portalFlags[i2]) return true;
      if (corrFlags[i0] && corrFlags[i1] && corrFlags[i2]) return true;
      if (corrFlags[i0] || corrFlags[i1] || corrFlags[i2]) {
        const cx = (positions[i0 * 3] + positions[i1 * 3] + positions[i2 * 3]) / 3;
        const cz = (positions[i0 * 3 + 2] + positions[i1 * 3 + 2] + positions[i2 * 3 + 2]) / 3;
        if (this.terrain.isCorridorPoint(cx, cz)) return true;
      }
      return false;
    };

    const indices: number[] = [];
    for (let iz = 0; iz < N; iz++) {
      for (let ix = 0; ix < N; ix++) {
        const a = iz * cols + ix;
        const b = a + 1;
        const c = (iz + 1) * cols + ix;
        const d = c + 1;
        if (!triInCorridor(a, c, b)) {
          indices.push(a, c, b);
        }
        if (!triInCorridor(b, c, d)) {
          indices.push(b, c, d);
        }
      }
    }
    for (let i = 0; i < N; i++) {
      const a0 = i, b0 = i + 1, c0 = topSkirt + i, d0 = topSkirt + i + 1;
      indices.push(a0, b0, c0, b0, d0, c0);
      const a1 = N * cols + i, b1 = a1 + 1, c1 = botSkirt + i, d1 = botSkirt + i + 1;
      indices.push(a1, c1, b1, b1, c1, d1);
      const a2 = i * cols, b2 = (i + 1) * cols, c2 = leftSkirt + i, d2 = leftSkirt + i + 1;
      indices.push(a2, c2, b2, b2, c2, d2);
      const a3 = i * cols + N, b3 = (i + 1) * cols + N, c3 = rightSkirt + i, d3 = rightSkirt + i + 1;
      indices.push(a3, b3, c3, b3, d3, c3);
    }

    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geom.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
    geom.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
    geom.setIndex(indices);
    geom.computeBoundingSphere();

    const mat = createSmoothTerrainMaterial(this.seasonUniforms, { splatTex });
    return { mesh: new THREE.Mesh(geom, mat), mat };
  }

  private async fetchAndBuildTile(tx: number, ty: number): Promise<void> {
    const key = `${tx}_${ty}`;
    if (!this.tileTemplate) return;
    const url = this.tileTemplate
      .replace('{z}', String(TILE_ZOOM))
      .replace('{x}', String(tx))
      .replace('{y}', String(ty));

    try {
      const [mvtRes, demGrid] = await Promise.all([
        fetch(url, { signal: AbortSignal.timeout ? AbortSignal.timeout(9000) : undefined }),
        this.fetchDemTile(tx, ty),
      ]);
      if (!mvtRes.ok) return;
      const rawBytes = new Uint8Array(await mvtRes.arrayBuffer());
      const pbfBytes = await maybeGunzip(rawBytes);
      const tile = new VectorTile(new PbfReader(pbfBytes));

      if (demGrid) {
        this.terrain.registerDemTile(tx, ty, demGrid);
      }

      const tileGroup = new THREE.Group();
      const splatTex = this.buildLandcoverSplatTexture(tile);
      const { mesh: terrainMesh, mat: terrainMat } = this.buildTileTerrainMesh(tx, ty, splatTex);
      tileGroup.add(terrainMesh);

      // Major surface roads (motorways, trunk, primary, secondary) outside tunnel portals & 3D overpasses
      const transp = tile.layers.transportation;
      if (transp) {
        const rdPos: Record<'m' | 't' | 'p' | 's', number[]> = { m: [], t: [], p: [], s: [] };
        for (let i = 0; i < transp.length; i++) {
          const feat = transp.feature(i);
          if (feat.type !== 2) continue;
          const props = feat.properties;
          if (props.brunnel === 'tunnel' || (typeof props.layer === 'number' && props.layer < 0)) continue;
          const cls = props.class;
          const keyTier: 'm' | 't' | 'p' | 's' | null =
            cls === 'motorway'
              ? 'm'
              : cls === 'trunk'
                ? 't'
                : cls === 'primary'
                  ? 'p'
                  : cls === 'secondary'
                    ? 's'
                    : null;
          if (!keyTier) continue;
          const tier = this.roadTiers[keyTier];
          const geom = feat.loadGeometry();
          for (const line of geom) {
            if (!line || line.length < 2) continue;
            const flat: number[] = [];
            let skip = false;
            for (const pt of line) {
              const [lat, lon] = tilePixelToLatLon(tx, ty, pt.x, pt.y, feat.extent, TILE_ZOOM);
              const [wx, wz] = this.latLonToXZ(lat, lon);
              for (let s = 0; s < this.splines.length; s++) {
                if (this.splines[s].isNearTunnelPortal(wx, wz, 72)) {
                  skip = true;
                  break;
                }
              }
              if (skip) break;
              for (let o = 0; o < this.overpassCoords.length; o++) {
                const dx = wx - this.overpassCoords[o][0];
                const dz = wz - this.overpassCoords[o][1];
                if (dx * dx + dz * dz < 46 * 46) {
                  skip = true;
                  break;
                }
              }
              if (skip) break;
              flat.push(wx, wz);
            }
            if (skip || flat.length < 4) continue;
            appendSmoothRibbon(
              flat,
              tier.halfW,
              (x, z) => this.terrain.sampleRawHeight(x, z) + tier.yOff,
              rdPos[keyTier],
              tier.smoothIters,
              tier.minSegM,
            );
          }
        }
        for (const k of ['m', 't', 'p', 's'] as const) {
          const m = makeLayerMesh(rdPos[k], this.roadTiers[k].mat);
          if (m) tileGroup.add(m);
        }
      }

      const [cLat, cLon] = tilePixelToLatLon(tx, ty, 2048, 2048, 4096, TILE_ZOOM);
      const [cx, cz] = this.latLonToXZ(cLat, cLon);
      this.group.add(tileGroup);
      this.loaded.set(key, {
        key,
        tx,
        ty,
        cx,
        cz,
        group: tileGroup,
        splatTex,
        terrainMat,
        lastUsedMs: performance.now(),
      });
      this.callbacks.onTileLoaded?.(tx, ty);
      this.evictOldTiles();
    } catch {
      // Ignore transient network errors
    } finally {
      this.pending.delete(key);
      this.activeFetches = Math.max(0, this.activeFetches - 1);
      this.pumpQueue();
    }
  }

  private pumpQueue(): void {
    while (this.activeFetches < MAX_CONCURRENT_FETCHES && this.queue.length > 0) {
      const next = this.queue.shift()!;
      const key = `${next.tx}_${next.ty}`;
      if (this.loaded.has(key) || this.pending.has(key)) continue;
      this.pending.add(key);
      this.activeFetches++;
      void this.fetchAndBuildTile(next.tx, next.ty);
    }
  }

  private evictOldTiles(): void {
    if (this.loaded.size <= this.maxCachedTiles) return;
    const entries = [...this.loaded.values()].sort((a, b) => a.lastUsedMs - b.lastUsedMs);
    while (entries.length > this.maxCachedTiles) {
      const victim = entries.shift()!;
      this.group.remove(victim.group);
      victim.group.traverse((obj) => {
        if (obj instanceof THREE.Mesh) obj.geometry.dispose();
      });
      victim.splatTex.dispose();
      victim.terrainMat.dispose();
      this.terrain.unregisterDemTile(victim.tx, victim.ty);
      this.loaded.delete(victim.key);
      this.callbacks.onTileEvicted?.(victim.tx, victim.ty);
    }
  }

  update(dt: number, camX: number, camZ: number): void {
    this.updateAccum += dt;
    if (this.updateAccum < 0.4) return;
    this.updateAccum = 0;

    if (!this.tileTemplate) {
      void this.ensureTemplate();
      return;
    }

    const [lat, lon] = this.xzToLatLon(camX, camZ);
    const [ctx, cty] = latLonToTile(lat, lon, TILE_ZOOM);
    const centerKey = `${ctx}_${cty}`;
    const now = performance.now();

    for (const tile of this.loaded.values()) {
      if (Math.abs(tile.tx - ctx) <= this.radiusTiles && Math.abs(tile.ty - cty) <= this.radiusTiles) {
        tile.lastUsedMs = now;
      }
    }

    if (centerKey !== this.lastCenterKey) {
      this.lastCenterKey = centerKey;
      this.queue.length = 0;
      const R = this.radiusTiles;
      for (let dy = -R; dy <= R; dy++) {
        for (let dx = -R; dx <= R; dx++) {
          const tx = ctx + dx;
          const ty = cty + dy;
          const key = `${tx}_${ty}`;
          if (this.loaded.has(key) || this.pending.has(key)) continue;
          this.queue.push({ tx, ty, dist2: dx * dx + dy * dy });
        }
      }
      this.queue.sort((a, b) => a.dist2 - b.dist2);
      this.pumpQueue();
    }
  }
}
