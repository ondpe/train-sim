import * as THREE from 'three';
import earcut from 'earcut';
import type { BuildingMode, CoverData, InfraData } from './types';
import type { TerrainQuery } from '../physics/terrainQuery';
import type { TrackSpline } from '../rail/trackSpline';
import { appendSmoothRibbon } from './ribbon';

const CHUNK_SIZE_M = 4500;
const BLDG_CELL_M = 2000;

function nextFrameYield(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

const CORRIDOR_BLOCK_CELLS = 22;

function computeNaturalColor(
  h: number,
  slope: number,
  landClass: number,
  jitter: number,
  out: THREE.Color,
): void {
  const elevT = Math.max(0, Math.min(1, (h - 190) / 260));
  if (elevT < 0.45) {
    const t = elevT / 0.45;
    out.setRGB(
      0.435 + (0.518 - 0.435) * t,
      0.588 + (0.624 - 0.588) * t,
      0.325 + (0.357 - 0.325) * t,
    );
  } else {
    const t = (elevT - 0.45) / 0.55;
    out.setRGB(
      0.518 + (0.400 - 0.518) * t,
      0.624 + (0.502 - 0.624) * t,
      0.357 + (0.286 - 0.357) * t,
    );
  }

  // Baked landcover tint (1=forest, 2=urban, 3=water)
  if (landClass === 1) {
    // Forest #3f6a3a
    out.lerp(TMP_C_FOREST, 0.78);
  } else if (landClass === 2) {
    // Urban #a39a8c
    out.lerp(TMP_C_URBAN, 0.72);
  } else if (landClass === 3) {
    // Water #3a78a8
    out.lerp(TMP_C_WATER, 0.85);
  }

  // Limestone cliff tones for Český kras / Barrandov / Srbsko canyon slopes
  if (slope > 0.16 && landClass !== 3) {
    out.lerp(TMP_C_ROCK, Math.min(0.75, (slope - 0.16) * 2.4));
  }

  out.r = Math.max(0, Math.min(1, out.r + jitter));
  out.g = Math.max(0, Math.min(1, out.g + jitter));
  out.b = Math.max(0, Math.min(1, out.b + jitter * 0.8));
}

const TMP_C_FOREST = new THREE.Color('#3f6a3a');
const TMP_C_URBAN = new THREE.Color('#a39a8c');
const TMP_C_WATER = new THREE.Color('#3a78a8');
const TMP_C_ROCK = new THREE.Color('#8e897b');
const TMP_C_EMBANK = new THREE.Color('#7aa257');
const TMP_C_CUT_SOIL = new THREE.Color('#8a7a5c');
const TMP_C_FORMATION = new THREE.Color('#6d655a');

function makeFlatColoredTerrain(terrain: TerrainQuery): THREE.Mesh {
  const { halfSizeX, halfSizeZ, gridX, gridZ, stepX, stepZ } = terrain.meta;
  const vertCount = gridX * gridZ;
  const positions = new Float32Array(vertCount * 3);
  const colors = new Float32Array(vertCount * 3);
  const landclass = terrain.landclass;
  const tmpColor = new THREE.Color();

  for (let iz = 0; iz < gridZ; iz++) {
    const z = -halfSizeZ + iz * stepZ;
    for (let ix = 0; ix < gridX; ix++) {
      const x = -halfSizeX + ix * stepX;
      const idx = iz * gridX + ix;
      const h = terrain.heights[idx];

      positions[idx * 3] = x;
      positions[idx * 3 + 1] = h;
      positions[idx * 3 + 2] = z;

      const hL = terrain.heights[iz * gridX + Math.max(0, ix - 1)];
      const hR = terrain.heights[iz * gridX + Math.min(gridX - 1, ix + 1)];
      const hU = terrain.heights[Math.max(0, iz - 1) * gridX + ix];
      const hD = terrain.heights[Math.min(gridZ - 1, iz + 1) * gridX + ix];
      const slope = Math.hypot((hR - hL) / (2 * stepX), (hD - hU) / (2 * stepZ));

      const lc = landclass ? landclass[idx] : 0;
      const hash = Math.sin(ix * 12.9898 + iz * 78.233) * 43758.5453;
      const jitter = (hash - Math.floor(hash) - 0.5) * 0.028;

      computeNaturalColor(h, slope, lc, jitter, tmpColor);
      colors[idx * 3] = tmpColor.r;
      colors[idx * 3 + 1] = tmpColor.g;
      colors[idx * 3 + 2] = tmpColor.b;
    }
  }

  const corrLookup = terrain.corridor?.cellLookup ?? null;
  const cellsX = gridX - 1;
  const indices: number[] = [];

  for (let iz = 0; iz < gridZ - 1; iz++) {
    for (let ix = 0; ix < cellsX; ix++) {
      // Skip coarse cells replaced by the high-resolution conforming corridor mesh
      if (corrLookup && corrLookup[iz * cellsX + ix] >= 0) continue;
      const a = iz * gridX + ix;
      const b = a + 1;
      const c = (iz + 1) * gridX + ix;
      const d = c + 1;
      indices.push(a, c, b, b, c, d);
    }
  }

  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geom.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  geom.setIndex(indices);
  geom.computeVertexNormals();

  const mat = new THREE.MeshLambertMaterial({
    vertexColors: true,
    flatShading: true,
  });

  return new THREE.Mesh(geom, mat);
}

interface PortalBox {
  px: number;
  py: number;
  pz: number;
  inX: number;
  inZ: number;
  rX: number;
  rZ: number;
}

function collectPortalBoxes(splines: TrackSpline[]): PortalBox[] {
  const boxes: PortalBox[] = [];
  for (const sp of splines) {
    for (const p of sp.tunnelPortals) {
      const sign = p.isEntry ? 1 : -1;
      const len = Math.hypot(p.tx, p.tz) || 1;
      const inX = (p.tx / len) * sign;
      const inZ = (p.tz / len) * sign;
      const rX = -inZ;
      const rZ = inX;
      boxes.push({ px: p.x, py: p.y, pz: p.z, inX, inZ, rX, rZ });
    }
  }
  return boxes;
}

function isInPortalCutout(x: number, z: number, portals: PortalBox[]): boolean {
  for (let i = 0; i < portals.length; i++) {
    const p = portals[i];
    const dx = x - p.px;
    const dz = z - p.pz;
    const u = dx * p.inX + dz * p.inZ;
    if (u >= -6.0 && u <= 12.0) {
      const d = Math.abs(dx * p.rX + dz * p.rZ);
      if (d < 13.5) return true;
    }
  }
  return false;
}

/** High-resolution conforming corridor terrain (~6.7 m step), chunked into 22×22 coarse-cell blocks */
function makeCorridorTerrain(terrain: TerrainQuery, splines: TrackSpline[]): THREE.Group {
  const group = new THREE.Group();
  const corr = terrain.corridor;
  if (!corr || corr.cellCount === 0) return group;

  const { halfSizeX, halfSizeZ, stepX, stepZ } = terrain.meta;
  const sub = corr.sub;
  const S1 = sub + 1;
  const V = S1 * S1;
  const fStepX = stepX / sub;
  const fStepZ = stepZ / sub;
  const portals = collectPortalBoxes(splines);

  // Group corridor cells into spatial blocks for frustum culling
  const blocks = new Map<string, number[]>();
  for (let ci = 0; ci < corr.cellCount; ci++) {
    const ix = corr.cellCoords[ci * 2];
    const iz = corr.cellCoords[ci * 2 + 1];
    const key = `${Math.floor(ix / CORRIDOR_BLOCK_CELLS)}_${Math.floor(iz / CORRIDOR_BLOCK_CELLS)}`;
    let list = blocks.get(key);
    if (!list) {
      list = [];
      blocks.set(key, list);
    }
    list.push(ci);
  }

  const mat = new THREE.MeshLambertMaterial({
    vertexColors: true,
    flatShading: true,
  });
  const tmpColor = new THREE.Color();

  for (const cellIndices of blocks.values()) {
    const numCells = cellIndices.length;
    const positions = new Float32Array(numCells * V * 3);
    const colors = new Float32Array(numCells * V * 3);
    const cutoutFlags = new Uint8Array(numCells * V);
    const indices: number[] = [];

    for (let bi = 0; bi < numCells; bi++) {
      const ci = cellIndices[bi];
      const ix = corr.cellCoords[ci * 2];
      const iz = corr.cellCoords[ci * 2 + 1];
      const cellX0 = -halfSizeX + ix * stepX;
      const cellZ0 = -halfSizeZ + iz * stepZ;
      const srcBase = ci * V;
      const dstBase = bi * V;

      // 1. Fill vertices, colors, and portal-cutout flags
      for (let lz = 0; lz < S1; lz++) {
        const vz = cellZ0 + lz * fStepZ;
        const gz = iz * sub + lz;
        for (let lx = 0; lx < S1; lx++) {
          const vx = cellX0 + lx * fStepX;
          const gx = ix * sub + lx;
          const loc = lz * S1 + lx;
          const h = corr.heights[srcBase + loc];
          const vIdx = dstBase + loc;

          positions[vIdx * 3] = vx;
          positions[vIdx * 3 + 1] = h;
          positions[vIdx * 3 + 2] = vz;

          if (portals.length > 0 && isInPortalCutout(vx, vz, portals)) {
            cutoutFlags[vIdx] = 1;
          }

          // Local fine slope for rock vs soil cut coloring
          const hL = corr.heights[srcBase + lz * S1 + Math.max(0, lx - 1)];
          const hR = corr.heights[srcBase + lz * S1 + Math.min(sub, lx + 1)];
          const hU = corr.heights[srcBase + Math.max(0, lz - 1) * S1 + lx];
          const hD = corr.heights[srcBase + Math.min(sub, lz + 1) * S1 + lx];
          const dxSpan = (Math.min(sub, lx + 1) - Math.max(0, lx - 1)) * fStepX;
          const dzSpan = (Math.min(sub, lz + 1) - Math.max(0, lz - 1)) * fStepZ;
          const slope = Math.hypot((hR - hL) / dxSpan, (hD - hU) / dzSpan);

          const kindByte = corr.kinds[srcBase + loc];
          const earth = kindByte & 0x0f;
          const land = kindByte >> 4;
          const hash = Math.sin(gx * 12.9898 + gz * 78.233) * 43758.5453;
          const jitter = (hash - Math.floor(hash) - 0.5) * 0.024;

          if (earth === 3) {
            tmpColor.copy(TMP_C_FORMATION);
            tmpColor.r = Math.max(0, Math.min(1, tmpColor.r + jitter * 0.6));
            tmpColor.g = Math.max(0, Math.min(1, tmpColor.g + jitter * 0.6));
            tmpColor.b = Math.max(0, Math.min(1, tmpColor.b + jitter * 0.5));
          } else if (earth === 1) {
            tmpColor.copy(TMP_C_EMBANK);
            tmpColor.r = Math.max(0, Math.min(1, tmpColor.r + jitter));
            tmpColor.g = Math.max(0, Math.min(1, tmpColor.g + jitter));
            tmpColor.b = Math.max(0, Math.min(1, tmpColor.b + jitter * 0.8));
          } else if (earth === 2) {
            if (slope > 0.72) {
              tmpColor.copy(TMP_C_ROCK);
            } else {
              tmpColor.copy(TMP_C_CUT_SOIL);
              if (slope > 0.45) tmpColor.lerp(TMP_C_ROCK, (slope - 0.45) / 0.27);
            }
            tmpColor.r = Math.max(0, Math.min(1, tmpColor.r + jitter));
            tmpColor.g = Math.max(0, Math.min(1, tmpColor.g + jitter));
            tmpColor.b = Math.max(0, Math.min(1, tmpColor.b + jitter * 0.8));
          } else {
            computeNaturalColor(h, slope, land, jitter, tmpColor);
          }

          colors[vIdx * 3] = tmpColor.r;
          colors[vIdx * 3 + 1] = tmpColor.g;
          colors[vIdx * 3 + 2] = tmpColor.b;
        }
      }

      // 2. Emit adaptive-diagonal triangles matching triInterp()
      for (let lz = 0; lz < sub; lz++) {
        for (let lx = 0; lx < sub; lx++) {
          const a = dstBase + lz * S1 + lx;
          const b = a + 1;
          const c = dstBase + (lz + 1) * S1 + lx;
          const d = c + 1;

          const h00 = corr.heights[srcBase + lz * S1 + lx];
          const h10 = corr.heights[srcBase + lz * S1 + lx + 1];
          const h01 = corr.heights[srcBase + (lz + 1) * S1 + lx];
          const h11 = corr.heights[srcBase + (lz + 1) * S1 + lx + 1];

          if (Math.abs(h10 - h01) <= Math.abs(h00 - h11)) {
            if (!(cutoutFlags[a] || cutoutFlags[c] || cutoutFlags[b])) {
              indices.push(a, c, b);
            }
            if (!(cutoutFlags[b] || cutoutFlags[c] || cutoutFlags[d])) {
              indices.push(b, c, d);
            }
          } else {
            if (!(cutoutFlags[a] || cutoutFlags[c] || cutoutFlags[d])) {
              indices.push(a, c, d);
            }
            if (!(cutoutFlags[a] || cutoutFlags[d] || cutoutFlags[b])) {
              indices.push(a, d, b);
            }
          }
        }
      }
    }

    if (indices.length === 0) continue;
    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geom.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    geom.setIndex(indices);
    geom.computeVertexNormals();
    geom.computeBoundingSphere();
    group.add(new THREE.Mesh(geom, mat));
  }

  return group;
}

/**
 * Cleanly stitches the terrain cutout around every tunnel portal:
 * - Apron: approach cutting floor & side slopes extruded from u=-10 to the portal face (u=0)
 * - Cap: hillside roof above the tunnel portal sloping from u=+11 down to the portal parapet (u=-1)
 */
function buildTunnelPortalTransitions(terrain: TerrainQuery, splines: TrackSpline[]): THREE.Group {
  const group = new THREE.Group();
  const portals = collectPortalBoxes(splines);
  if (portals.length === 0) return group;

  const apronPos: number[] = [];
  const capPos: number[] = [];

  const pushQuad = (
    out: number[],
    ax: number, ay: number, az: number,
    bx: number, by: number, bz: number,
    cx: number, cy: number, cz: number,
    dx: number, dy: number, dz: number,
  ) => {
    out.push(ax, ay, az, bx, by, bz, cx, cy, cz);
    out.push(ax, ay, az, cx, cy, cz, dx, dy, dz);
  };

  const dApron = [-15, -12, -9.5, -7.2, -5.5, 0, 5.5, 7.2, 9.5, 12, 15];
  const dCap = [-15, -11.5, -8, -4.5, 0, 4.5, 8, 11.5, 15];

  for (const p of portals) {
    // 1. Approach apron (u = -13 .. +0.5)
    const u0 = -13;
    const u1 = 0.5;
    const row0: [number, number, number][] = [];
    const row1: [number, number, number][] = [];
    for (const d of dApron) {
      const x0 = p.px + p.inX * u0 + p.rX * d;
      const z0 = p.pz + p.inZ * u0 + p.rZ * d;
      const h0 = terrain.sampleRawHeight(x0, z0);
      const y0 = Math.abs(d) <= 5.6 ? Math.min(h0, p.py - 0.68) : h0;
      row0.push([x0, y0, z0]);

      const x1 = p.px + p.inX * u1 + p.rX * d;
      const z1 = p.pz + p.inZ * u1 + p.rZ * d;
      const y1 = Math.abs(d) <= 5.6 ? p.py - 0.72 : Math.max(p.py - 0.72, y0);
      row1.push([x1, y1, z1]);
    }
    for (let i = 0; i < dApron.length - 1; i++) {
      const [a0, a1, a2] = row0[i];
      const [b0, b1, b2] = row0[i + 1];
      const [c0, c1, c2] = row1[i + 1];
      const [d0, d1, d2] = row1[i];
      pushQuad(apronPos, a0, a1, a2, b0, b1, b2, c0, c1, c2, d0, d1, d2);
    }

    // 2. Hillside roof cap above portal (u = -0.5 .. +13.0)
    const cu0 = -0.5;
    const cu1 = 13.0;
    const cap0: [number, number, number][] = [];
    const cap1: [number, number, number][] = [];
    for (const d of dCap) {
      const x1 = p.px + p.inX * cu1 + p.rX * d;
      const z1 = p.pz + p.inZ * cu1 + p.rZ * d;
      const h1 = terrain.sampleRawHeight(x1, z1);
      const y1 = Math.abs(d) <= 7.5 ? Math.max(h1, p.py + 8.6) : h1;
      cap1.push([x1, y1, z1]);

      const x0 = p.px + p.inX * cu0 + p.rX * d;
      const z0 = p.pz + p.inZ * cu0 + p.rZ * d;
      const y0 =
        Math.abs(d) <= 7.5
          ? Math.max(p.py + 7.5, Math.min(y1, p.py + 12.9))
          : Math.min(y1, terrain.sampleRawHeight(x0, z0));
      cap0.push([x0, y0, z0]);
    }
    for (let i = 0; i < dCap.length - 1; i++) {
      const [a0, a1, a2] = cap0[i];
      const [b0, b1, b2] = cap0[i + 1];
      const [c0, c1, c2] = cap1[i + 1];
      const [d0, d1, d2] = cap1[i];
      pushQuad(capPos, a0, a1, a2, b0, b1, b2, c0, c1, c2, d0, d1, d2);
    }
  }

  const apronMat = new THREE.MeshLambertMaterial({
    color: '#7c705b',
    flatShading: true,
    side: THREE.DoubleSide,
  });
  const capMat = new THREE.MeshLambertMaterial({
    color: '#5a7846',
    flatShading: true,
    side: THREE.DoubleSide,
  });

  const apronMesh = makeChunkMesh(apronPos, apronMat);
  if (apronMesh) group.add(apronMesh);
  const capMesh = makeChunkMesh(capPos, capMat);
  if (capMesh) group.add(capMesh);

  return group;
}

function appendTriangulatedPolygon(
  flat: number[],
  terrain: TerrainQuery,
  yOffsetM: number,
  outPositions: number[],
  splines: TrackSpline[],
  useWaterMinY = false,
): void {
  if (flat.length < 6) return;
  const tris = earcut(flat);
  for (let i = 0; i < tris.length; i += 3) {
    const i0 = tris[i] * 2;
    const i1 = tris[i + 1] * 2;
    const i2 = tris[i + 2] * 2;

    const x0 = flat[i0], z0 = flat[i0 + 1];
    const x1 = flat[i1], z1 = flat[i1 + 1];
    const x2 = flat[i2], z2 = flat[i2 + 1];

    const y0 =
      (useWaterMinY
        ? Math.min(terrain.sampleRawHeight(x0, z0), terrain.sampleCoarseHeight(x0, z0))
        : terrain.sampleRawHeight(x0, z0)) + yOffsetM;
    const y1 =
      (useWaterMinY
        ? Math.min(terrain.sampleRawHeight(x1, z1), terrain.sampleCoarseHeight(x1, z1))
        : terrain.sampleRawHeight(x1, z1)) + yOffsetM;
    const y2 =
      (useWaterMinY
        ? Math.min(terrain.sampleRawHeight(x2, z2), terrain.sampleCoarseHeight(x2, z2))
        : terrain.sampleRawHeight(x2, z2)) + yOffsetM;

    let cuts = false;
    for (let s = 0; s < splines.length; s++) {
      if (splines[s].triangleCutsTunnel(x0, y0, z0, x1, y1, z1, x2, y2, z2)) {
        cuts = true;
        break;
      }
    }
    if (cuts) continue;

    const crossY = (x1 - x0) * (z2 - z0) - (z1 - z0) * (x2 - x0);
    if (crossY < 0) {
      outPositions.push(x0, y0, z0, x1, y1, z1, x2, y2, z2);
    } else {
      outPositions.push(x0, y0, z0, x2, y2, z2, x1, y1, z1);
    }
  }
}

function makeChunkMesh(positions: number[], mat: THREE.Material): THREE.Mesh | null {
  if (positions.length === 0) return null;
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geom.computeVertexNormals();
  geom.computeBoundingSphere();
  return new THREE.Mesh(geom, mat);
}

function getChunkKey(x: number, z: number): string {
  return `${Math.floor(x / CHUNK_SIZE_M)}_${Math.floor(z / CHUNK_SIZE_M)}`;
}

function chunkCenterFromKey(key: string): [number, number] {
  const [cx, cz] = key.split('_').map(Number);
  return [(cx + 0.5) * CHUNK_SIZE_M, (cz + 0.5) * CHUNK_SIZE_M];
}

/** Iconic low-poly textureless landmarks along the Praha hl.n. – Beroun corridor */
function buildCorridorLandmarks(terrain: TerrainQuery): THREE.Group {
  const group = new THREE.Group();
  const originLat = terrain.meta.originLat;
  const originLon = terrain.meta.originLon;
  const mPerLat = 111320;
  const mPerLon = 111320 * Math.cos((originLat * Math.PI) / 180);
  const toXZ = (lat: number, lon: number): [number, number] => [
    (lon - originLon) * mPerLon,
    -(lat - originLat) * mPerLat,
  ];

  const stoneMat = new THREE.MeshLambertMaterial({ color: '#d8ceb8', flatShading: true });
  const roofMat = new THREE.MeshLambertMaterial({ color: '#8f3f30', flatShading: true });
  const slateMat = new THREE.MeshLambertMaterial({ color: '#394652', flatShading: true });
  const towerMat = new THREE.MeshLambertMaterial({ color: '#d8dde3', flatShading: true });
  const accentMat = new THREE.MeshLambertMaterial({ color: '#c94c38', flatShading: true });

  // 1. Karlštejn Castle perched on the hill north of Karlštejn station
  {
    const [x, z] = toXZ(49.9395, 14.1881);
    const y = terrain.sampleRawHeight(x, z);
    const castle = new THREE.Group();
    castle.position.set(x, y, z);

    // Curtain walls & lower Imperial Palace
    const wall = new THREE.Mesh(new THREE.BoxGeometry(58, 16, 36), stoneMat);
    wall.position.set(0, 7, 0);
    const palace = new THREE.Mesh(new THREE.BoxGeometry(36, 22, 16), stoneMat);
    palace.position.set(-10, 14, 6);
    const palaceRoof = new THREE.Mesh(new THREE.ConeGeometry(18, 12, 4), roofMat);
    palaceRoof.position.set(-10, 31, 6);
    palaceRoof.rotation.y = Math.PI * 0.25;

    // Marian Tower
    const marian = new THREE.Mesh(new THREE.BoxGeometry(15, 34, 15), stoneMat);
    marian.position.set(8, 22, -2);
    const marianRoof = new THREE.Mesh(new THREE.ConeGeometry(12, 13, 4), slateMat);
    marianRoof.position.set(8, 45, -2);
    marianRoof.rotation.y = Math.PI * 0.25;

    // Great Tower (Velká věž)
    const keep = new THREE.Mesh(new THREE.BoxGeometry(20, 46, 17), stoneMat);
    keep.position.set(22, 28, -9);
    const keepRoof = new THREE.Mesh(new THREE.ConeGeometry(16, 17, 4), slateMat);
    keepRoof.position.set(22, 59, -9);
    keepRoof.rotation.y = Math.PI * 0.25;

    castle.add(wall, palace, palaceRoof, marian, marianRoof, keep, keepRoof);
    group.add(castle);
  }

  // 2. Vyšehrad Basilica (twin neo-Gothic spires overlooking Vyšehradský železniční most!)
  {
    const [x, z] = toXZ(50.0644, 14.4178);
    const y = terrain.sampleRawHeight(x, z);
    const nave = new THREE.Mesh(new THREE.BoxGeometry(22, 22, 42), stoneMat);
    nave.position.set(x, y + 11, z);
    const sp1 = new THREE.Mesh(new THREE.ConeGeometry(4.5, 42, 6), slateMat);
    sp1.position.set(x - 6, y + 39, z - 16);
    const sp2 = new THREE.Mesh(new THREE.ConeGeometry(4.5, 42, 6), slateMat);
    sp2.position.set(x + 6, y + 39, z - 16);
    group.add(nave, sp1, sp2);
  }

  // 3. Žižkov TV Tower (visible right from Praha hl.n.!)
  {
    const [x, z] = toXZ(50.0809, 14.4511);
    const y = terrain.sampleRawHeight(x, z);
    const shaft = new THREE.Mesh(new THREE.CylinderGeometry(4, 7, 216, 6), towerMat);
    shaft.position.set(x, y + 108, z);
    const pod = new THREE.Mesh(new THREE.BoxGeometry(26, 12, 26), accentMat);
    pod.position.set(x, y + 95, z);
    group.add(shaft, pod);
  }

  // 4. Petřín Lookout Tower (visible from Smíchov!)
  {
    const [x, z] = toXZ(50.0835, 14.3951);
    const y = terrain.sampleRawHeight(x, z);
    const cone = new THREE.Mesh(new THREE.ConeGeometry(8, 63, 4), towerMat);
    cone.position.set(x, y + 31.5, z);
    group.add(cone);
  }

  return group;
}

/** Phase 1 (instant): coarse + fine conforming corridor terrain meshes, portal transitions & landmarks */
export function buildBaseTerrainWorld(
  terrain: TerrainQuery,
  splines: TrackSpline[] = [],
): THREE.Group {
  const world = new THREE.Group();
  world.add(makeFlatColoredTerrain(terrain));
  world.add(makeCorridorTerrain(terrain, splines));
  world.add(buildTunnelPortalTransitions(terrain, splines));
  world.add(buildCorridorLandmarks(terrain));
  return world;
}

/** Phase 2: time-sliced water (Vltava & Berounka), roads, and branch railways */
export async function appendInfraWorldAsync(
  parent: THREE.Group,
  terrain: TerrainQuery,
  infra: InfraData,
  focusX: number,
  focusZ: number,
  splines: TrackSpline[] = [],
): Promise<void> {
  interface InfraBucket {
    water: number[][];
    waterways: number[][];
    roads: InfraData['roads'];
  }
  const buckets = new Map<string, InfraBucket>();
  const getBucket = (x: number, z: number): InfraBucket => {
    const k = getChunkKey(x, z);
    let b = buckets.get(k);
    if (!b) {
      b = { water: [], waterways: [], roads: [] };
      buckets.set(k, b);
    }
    return b;
  };

  for (const poly of infra.water) {
    if (poly.length >= 6) getBucket(poly[0], poly[1]).water.push(poly);
  }
  for (const ww of infra.waterways) {
    if (ww.length >= 4) getBucket(ww[0], ww[1]).waterways.push(ww);
  }
  for (const rd of infra.roads) {
    if (rd.p.length >= 4) getBucket(rd.p[0], rd.p[1]).roads.push(rd);
  }

  const entries = [...buckets.entries()].sort((a, b) => {
    const [ax, az] = chunkCenterFromKey(a[0]);
    const [bx, bz] = chunkCenterFromKey(b[0]);
    return Math.hypot(ax - focusX, az - focusZ) - Math.hypot(bx - focusX, bz - focusZ);
  });

  const waterMat = new THREE.MeshPhongMaterial({
    color: '#2e76ad',
    flatShading: true,
    shininess: 42,
    specular: new THREE.Color('#78add1'),
    polygonOffset: true,
    polygonOffsetFactor: -3,
    polygonOffsetUnits: -3,
  });
  const riverMat = new THREE.MeshPhongMaterial({
    color: '#347db5',
    flatShading: true,
    shininess: 35,
    specular: new THREE.Color('#78add1'),
    side: THREE.DoubleSide,
    polygonOffset: true,
    polygonOffsetFactor: -3,
    polygonOffsetUnits: -3,
  });

  const roadTiers: {
    key: 'm' | 't' | 'p' | 's' | 'u' | 'r';
    halfW: number;
    yOff: number;
    mat: THREE.Material;
    smoothIters: number;
    minSegM: number;
  }[] = [
    {
      key: 'u',
      halfW: 2.6,
      yOff: 0.24,
      smoothIters: 0,
      minSegM: 8,
      mat: new THREE.MeshLambertMaterial({
        color: '#888f99',
        flatShading: true,
        side: THREE.DoubleSide,
        polygonOffset: true,
        polygonOffsetFactor: -3.5,
        polygonOffsetUnits: -3.5,
      }),
    },
    {
      key: 's',
      halfW: 3.6,
      yOff: 0.28,
      smoothIters: 1,
      minSegM: 8,
      mat: new THREE.MeshLambertMaterial({
        color: '#7d838c',
        flatShading: true,
        side: THREE.DoubleSide,
        polygonOffset: true,
        polygonOffsetFactor: -4,
        polygonOffsetUnits: -4,
      }),
    },
    {
      key: 'p',
      halfW: 5.2,
      yOff: 0.34,
      smoothIters: 1,
      minSegM: 8,
      mat: new THREE.MeshLambertMaterial({
        color: '#676d76',
        flatShading: true,
        side: THREE.DoubleSide,
        polygonOffset: true,
        polygonOffsetFactor: -4,
        polygonOffsetUnits: -4,
      }),
    },
    {
      key: 't',
      halfW: 7.5,
      yOff: 0.4,
      smoothIters: 1,
      minSegM: 10,
      mat: new THREE.MeshLambertMaterial({
        color: '#545b65',
        flatShading: true,
        side: THREE.DoubleSide,
        polygonOffset: true,
        polygonOffsetFactor: -5,
        polygonOffsetUnits: -5,
      }),
    },
    {
      key: 'm',
      halfW: 10.5,
      yOff: 0.46,
      smoothIters: 1,
      minSegM: 10,
      mat: new THREE.MeshLambertMaterial({
        color: '#434952',
        flatShading: true,
        side: THREE.DoubleSide,
        polygonOffset: true,
        polygonOffsetFactor: -5,
        polygonOffsetUnits: -5,
      }),
    },
    {
      key: 'r',
      halfW: 1.9,
      yOff: 0.2,
      smoothIters: 0,
      minSegM: 10,
      mat: new THREE.MeshLambertMaterial({
        color: '#5a5048',
        flatShading: true,
        side: THREE.DoubleSide,
        polygonOffset: true,
        polygonOffsetFactor: -3.5,
        polygonOffsetUnits: -3.5,
      }),
    },
  ];
  const tierMap = new Map(roadTiers.map((t) => [t.key, t]));

  let sliceStart = performance.now();
  for (let i = 0; i < entries.length; i++) {
    const [, b] = entries[i];
    const chunkGroup = new THREE.Group();

    if (b.water.length > 0) {
      const pos: number[] = [];
      for (const poly of b.water) appendTriangulatedPolygon(poly, terrain, 0.22, pos, splines, true);
      const mesh = makeChunkMesh(pos, waterMat);
      if (mesh) chunkGroup.add(mesh);
    }

    if (b.waterways.length > 0) {
      const pos: number[] = [];
      for (const ww of b.waterways) {
        appendSmoothRibbon(
          ww,
          7.5,
          (x, z) => Math.min(terrain.sampleRawHeight(x, z), terrain.sampleCoarseHeight(x, z)) + 0.2,
          pos,
          1,
          10,
        );
      }
      const mesh = makeChunkMesh(pos, riverMat);
      if (mesh) chunkGroup.add(mesh);
    }

    if (b.roads.length > 0) {
      const rdPos: Record<'m' | 't' | 'p' | 's' | 'u' | 'r', number[]> = { m: [], t: [], p: [], s: [], u: [], r: [] };
      const ovCoords: [number, number][] = [];
      for (const sp of splines) {
        for (const ov of sp.route.roadOverpasses ?? []) {
          const smp = sp.sample(ov.s, 0);
          ovCoords.push([smp.x, smp.z]);
        }
      }
      for (const rd of b.roads) {
        const tier = tierMap.get(rd.c);
        if (!tier) continue;
        // Skip ribbons near tunnel portals or 3D road overpasses on any spline
        if (splines.length > 0) {
          let skip = false;
          for (let k = 0; k < rd.p.length; k += 2) {
            const rx = rd.p[k], rz = rd.p[k + 1];
            for (let s = 0; s < splines.length; s++) {
              if (splines[s].isNearTunnelPortal(rx, rz, 68)) {
                skip = true;
                break;
              }
            }
            if (skip) break;
            if (rd.c !== 'r') {
              for (let o = 0; o < ovCoords.length; o++) {
                const dx = rx - ovCoords[o][0];
                const dz = rz - ovCoords[o][1];
                if (dx * dx + dz * dz < 42 * 42) {
                  skip = true;
                  break;
                }
              }
              if (skip) break;
            }
          }
          if (skip) continue;
        }
        const yOff = tier.yOff;
        appendSmoothRibbon(
          rd.p,
          tier.halfW,
          (x, z) => terrain.sampleRawHeight(x, z) + yOff,
          rdPos[rd.c],
          tier.smoothIters,
          tier.minSegM,
        );
      }
      for (const tier of roadTiers) {
        const m = makeChunkMesh(rdPos[tier.key], tier.mat);
        if (m) chunkGroup.add(m);
      }
    }

    if (chunkGroup.children.length > 0) parent.add(chunkGroup);
    if (performance.now() - sliceStart > 8) {
      await nextFrameYield();
      sliceStart = performance.now();
    }
  }
}

/**
 * Phase 3: forest & urban landcover is now baked directly into the coarse + conforming corridor
 * terrain vertex colors (eliminating floating / hill-slicing earcut ground overlays).
 * CoverData is still retained for the 2D navigation map.
 */
export async function appendCoverWorldAsync(
  _parent: THREE.Group,
  _terrain: TerrainQuery,
  _cover: CoverData,
  _focusX: number,
  _focusZ: number,
  _splines?: TrackSpline[],
): Promise<void> {
  // No-op: landcover baked into terrain vertex colors
}

interface BuildingCell {
  cx: number;
  cz: number;
  indices: number[];
  mesh: THREE.InstancedMesh | null;
  roofMesh: THREE.InstancedMesh | null;
}

export interface PerformanceStats {
  fps: number;
  activeBuildings: number;
  totalBuildings: number;
  mode: BuildingMode;
  buildingRadiusKm: number;
}

/** Lazy FPS-adaptive 3D OSM buildings with low-poly Czech pitched terracotta roofs */
export class AdaptiveBuildingsManager {
  readonly group = new THREE.Group();
  mode: BuildingMode = 'auto';

  private dv: DataView | null = null;
  private totalBuildings = 0;
  private readonly cells: BuildingCell[] = [];

  private readonly boxGeo = new THREE.BoxGeometry(1, 1, 1);
  private readonly roofGeo: THREE.BufferGeometry;
  private readonly mat = new THREE.MeshLambertMaterial({ flatShading: true });
  private readonly dummy = new THREE.Object3D();
  private readonly color = new THREE.Color();

  private readonly cCenter1 = new THREE.Color('#d8b48a');
  private readonly cCenter2 = new THREE.Color('#e2ccb0');
  private readonly cPanel = new THREE.Color('#bcc2ca');
  private readonly cSuburb1 = new THREE.Color('#e2dacb');
  private readonly cSuburb2 = new THREE.Color('#d6cab6');
  private readonly cIndustrial = new THREE.Color('#9aa3ae');
  private readonly cTower = new THREE.Color('#8ea9c0');
  private readonly cRoofRed = new THREE.Color('#9e4232');
  private readonly cRoofBrown = new THREE.Color('#7a3e30');
  private readonly cRoofSlate = new THREE.Color('#47525e');

  private emaDt = 1 / 60;
  private evalAccum = 1.0;
  private adaptiveDensity = 0.9;
  private adaptiveRadiusM = 4800;
  private activeBuildings = 0;

  constructor() {
    // 4-sided hipped roof whose square base is exactly 1.0 x 1.0 (matches boxGeo 1:1!)
    this.roofGeo = new THREE.ConeGeometry(Math.SQRT1_2, 1, 4);
    this.roofGeo.rotateY(Math.PI * 0.25);
  }

  loadBuffer(buildingsBuffer: ArrayBuffer): void {
    const count = Math.floor(buildingsBuffer.byteLength / 20);
    if (count === 0) return;

    this.dv = new DataView(buildingsBuffer);
    this.totalBuildings = count;

    const map = new Map<string, BuildingCell>();
    for (let i = 0; i < count; i++) {
      const o = i * 20;
      const cx = this.dv.getInt32(o, true);
      const cz = this.dv.getInt32(o + 4, true);
      const gx = Math.floor(cx / BLDG_CELL_M);
      const gz = Math.floor(cz / BLDG_CELL_M);
      const key = `${gx}_${gz}`;
      let cell = map.get(key);
      if (!cell) {
        cell = {
          cx: (gx + 0.5) * BLDG_CELL_M,
          cz: (gz + 0.5) * BLDG_CELL_M,
          indices: [],
          mesh: null,
          roofMesh: null,
        };
        map.set(key, cell);
      }
      cell.indices.push(i);
    }

    this.cells.length = 0;
    for (const c of map.values()) this.cells.push(c);
    this.evalAccum = 1.0; // build visible cells on the very next frame!
  }

  setMode(mode: BuildingMode): void {
    this.mode = mode;
    if (mode === 'high') {
      this.adaptiveDensity = 1.0;
      this.adaptiveRadiusM = 8000;
    } else if (mode === 'auto') {
      this.adaptiveDensity = Math.max(0.65, this.adaptiveDensity);
      this.adaptiveRadiusM = Math.max(4200, this.adaptiveRadiusM);
    }
  }

  private buildCellMesh(cell: BuildingCell): void {
    if (!this.dv || cell.mesh) return;
    const n = cell.indices.length;
    const mesh = new THREE.InstancedMesh(this.boxGeo, this.mat, n);
    const roofMesh = new THREE.InstancedMesh(this.roofGeo, this.mat, n);

    let minY = Infinity;
    let maxY = -Infinity;
    for (let k = 0; k < n; k++) {
      const o = cell.indices[k] * 20;
      const cx = this.dv.getInt32(o, true);
      const cz = this.dv.getInt32(o + 4, true);
      const baseY = this.dv.getInt16(o + 8, true) * 0.1;
      const w = this.dv.getInt16(o + 10, true) * 0.1;
      const d = this.dv.getInt16(o + 12, true) * 0.1;
      const h = this.dv.getInt16(o + 14, true) * 0.1;
      const yaw = this.dv.getInt16(o + 16, true) * 0.001;
      const styleCode = this.dv.getInt16(o + 18, true);

      const sink = 4;
      const hasPitchedRoof = styleCode === 0 || styleCode === 1;
      const roofH = hasPitchedRoof ? Math.min(4.2, Math.max(1.8, Math.min(w, d) * 0.28)) : 0;
      const wallH = Math.max(3.0, h - roofH * 0.55);
      const totalWallH = wallH + sink;
      const midY = baseY - sink + totalWallH * 0.5;
      if (baseY < minY) minY = baseY;
      if (baseY + h + roofH > maxY) maxY = baseY + h + roofH;

      this.dummy.position.set(cx, midY, cz);
      this.dummy.rotation.set(0, -yaw, 0);
      this.dummy.scale.set(w, totalWallH, d);
      this.dummy.updateMatrix();
      mesh.setMatrixAt(k, this.dummy.matrix);

      const hHash = Math.abs(cx * 31 + cz * 17) % 100;
      if (styleCode === 3 || h > 34) {
        this.color.copy(h > 36 ? this.cTower : this.cPanel);
      } else if (styleCode === 2) {
        this.color.copy(this.cIndustrial);
      } else if (styleCode === 1) {
        this.color.copy(hHash < 55 ? this.cCenter1 : this.cCenter2);
      } else {
        this.color.copy(hHash < 55 ? this.cSuburb1 : this.cSuburb2);
      }
      const shade = 0.92 + (hHash / 100) * 0.14;
      this.color.multiplyScalar(shade);
      mesh.setColorAt(k, this.color);

      // Pitched Czech terracotta / slate roof (zero-scaled for flat industrial & panelák buildings)
      if (hasPitchedRoof) {
        this.dummy.position.set(cx, baseY + wallH + roofH * 0.5, cz);
        this.dummy.rotation.set(0, -yaw, 0);
        this.dummy.scale.set(w * 1.04, roofH, d * 1.04);
        this.dummy.updateMatrix();
        roofMesh.setMatrixAt(k, this.dummy.matrix);
        this.color.copy(hHash < 62 ? this.cRoofRed : hHash < 86 ? this.cRoofBrown : this.cRoofSlate);
        this.color.multiplyScalar(0.9 + (hHash % 20) * 0.01);
        roofMesh.setColorAt(k, this.color);
      } else {
        this.dummy.position.set(cx, baseY, cz);
        this.dummy.scale.set(0, 0, 0);
        this.dummy.updateMatrix();
        roofMesh.setMatrixAt(k, this.dummy.matrix);
        roofMesh.setColorAt(k, this.cRoofSlate);
      }
    }

    mesh.instanceMatrix.needsUpdate = true;
    roofMesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    if (roofMesh.instanceColor) roofMesh.instanceColor.needsUpdate = true;
    const sphere = new THREE.Sphere(
      new THREE.Vector3(cell.cx, (minY + maxY) * 0.5, cell.cz),
      BLDG_CELL_M * 0.78,
    );
    mesh.boundingSphere = sphere;
    roofMesh.boundingSphere = sphere;
    mesh.frustumCulled = true;
    roofMesh.frustumCulled = true;
    cell.mesh = mesh;
    cell.roofMesh = roofMesh;
    this.group.add(mesh, roofMesh);
  }

  update(frameDt: number, camPos: THREE.Vector3, effectiveVisibilityM: number): void {
    if (frameDt > 0.002 && frameDt < 0.25) {
      this.emaDt = this.emaDt * 0.92 + frameDt * 0.08;
    }
    if (this.cells.length === 0) return;

    this.evalAccum += frameDt;
    if (this.evalAccum < 0.35) return;
    this.evalAccum = 0;

    const fps = 1 / Math.max(0.004, this.emaDt);

    if (this.mode === 'off') {
      this.group.visible = false;
      this.activeBuildings = 0;
      return;
    }

    if (this.mode === 'auto') {
      if (fps >= 48) {
        this.adaptiveDensity = Math.min(1.0, this.adaptiveDensity + 0.08);
        this.adaptiveRadiusM = Math.min(7500, this.adaptiveRadiusM + 600);
      } else if (fps < 24) {
        this.adaptiveDensity = Math.max(0.2, this.adaptiveDensity - 0.18);
        this.adaptiveRadiusM = Math.max(2500, this.adaptiveRadiusM - 900);
      } else if (fps < 38) {
        this.adaptiveDensity = Math.max(0.35, this.adaptiveDensity - 0.08);
        this.adaptiveRadiusM = Math.max(3200, this.adaptiveRadiusM - 500);
      }
    } else {
      this.adaptiveDensity = 1.0;
      this.adaptiveRadiusM = 8500;
    }

    const maxRadius = Math.min(this.adaptiveRadiusM, Math.max(2500, effectiveVisibilityM * 0.9));
    this.group.visible = true;

    let builtThisTick = 0;
    let shownCount = 0;

    for (let i = 0; i < this.cells.length; i++) {
      const cell = this.cells[i];
      const dist = Math.hypot(cell.cx - camPos.x, cell.cz - camPos.z);

      if (dist > maxRadius + BLDG_CELL_M * 0.6) {
        if (cell.mesh) cell.mesh.visible = false;
        if (cell.roofMesh) cell.roofMesh.visible = false;
        continue;
      }

      if (!cell.mesh) {
        if (builtThisTick >= 4) continue;
        this.buildCellMesh(cell);
        builtThisTick++;
      }

      if (cell.mesh && cell.roofMesh) {
        const distFactor = Math.max(0.35, Math.min(1.0, 1.2 - dist / (maxRadius + 1000)));
        const count = Math.max(1, Math.floor(cell.indices.length * this.adaptiveDensity * distFactor));
        cell.mesh.count = count;
        cell.roofMesh.count = count;
        cell.mesh.visible = true;
        cell.roofMesh.visible = true;
        shownCount += count;
      }
    }

    this.activeBuildings = shownCount;
  }

  getStats(): PerformanceStats {
    return {
      fps: Math.round(1 / Math.max(0.004, this.emaDt)),
      activeBuildings: this.activeBuildings,
      totalBuildings: this.totalBuildings,
      mode: this.mode,
      buildingRadiusKm: Math.round(this.adaptiveRadiusM / 1000),
    };
  }
}
