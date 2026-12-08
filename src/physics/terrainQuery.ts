import type { RegionMetadata } from '../world/types';

export const DETAIL_DEM_ZOOM = 12;
const DEM_N = 2 ** DETAIL_DEM_ZOOM;
const DEM_RES = 256;

export interface CorridorData {
  sub: number;
  cellCount: number;
  /** Coarse cell coordinates [ix0, iz0, ix1, iz1, ...] */
  cellCoords: Uint16Array;
  /** Lookup (gridX-1)*(gridZ-1) -> cell index or -1 */
  cellLookup: Int32Array;
  /** Fine vertex heights in meters, length = cellCount * (sub+1)^2 */
  heights: Float32Array;
  /** Fine vertex kind byte: earthKind (0..3) | (landClass << 4) */
  kinds: Uint8Array;
}

/**
 * Adaptive-diagonal triangle interpolation matching scripts/lib/conform.mjs and terrainMesh.ts:
 * Splits along b-c (h10-h01) when |h10 - h01| <= |h00 - h11|, else along a-d (h00-h11).
 */
export function triInterp(
  h00: number,
  h10: number,
  h01: number,
  h11: number,
  u: number,
  v: number,
): number {
  if (Math.abs(h10 - h01) <= Math.abs(h00 - h11)) {
    if (u + v <= 1) return h00 + (h10 - h00) * u + (h01 - h00) * v;
    return h11 + (h01 - h11) * (1 - u) + (h10 - h11) * (1 - v);
  }
  if (u <= v) return h00 + (h11 - h01) * u + (h01 - h00) * v;
  return h00 + (h10 - h00) * u + (h11 - h10) * v;
}

export class TerrainQuery {
  readonly meta: RegionMetadata;
  readonly heights: Float32Array;
  readonly corridor: CorridorData | null = null;
  readonly landclass: Uint8Array | null = null;

  private readonly mPerLat = 111320;
  private readonly mPerLon: number;
  /** Streamed z=12 Terrarium DEM tiles (~24.5 m spacing) keyed by `${tx}_${ty}` */
  private readonly demTiles = new Map<string, Float32Array>();

  constructor(
    meta: RegionMetadata,
    int16Buffer: ArrayBuffer,
    corridorBuffer?: ArrayBuffer | null,
    landclassBuffer?: ArrayBuffer | null,
  ) {
    this.meta = meta;
    this.mPerLon = 111320 * Math.cos((meta.originLat * Math.PI) / 180);

    const raw = new Int16Array(int16Buffer);
    this.heights = new Float32Array(raw.length);
    for (let i = 0; i < raw.length; i++) {
      this.heights[i] = raw[i] * meta.elevationScale;
    }

    if (landclassBuffer && landclassBuffer.byteLength === meta.gridX * meta.gridZ) {
      this.landclass = new Uint8Array(landclassBuffer);
    }

    if (corridorBuffer && corridorBuffer.byteLength >= 8) {
      const dv = new DataView(corridorBuffer);
      const cellCount = dv.getUint32(0, true);
      const sub = dv.getUint32(4, true);
      const V = (sub + 1) * (sub + 1);
      const expected = 8 + cellCount * 4 + cellCount * V * 2 + cellCount * V;
      if (corridorBuffer.byteLength >= expected && cellCount > 0 && sub >= 2) {
        const cellCoords = new Uint16Array(cellCount * 2);
        const cellsX = meta.gridX - 1;
        const cellsZ = meta.gridZ - 1;
        const cellLookup = new Int32Array(cellsX * cellsZ).fill(-1);
        for (let k = 0; k < cellCount; k++) {
          const ix = dv.getUint16(8 + k * 4, true);
          const iz = dv.getUint16(8 + k * 4 + 2, true);
          cellCoords[k * 2] = ix;
          cellCoords[k * 2 + 1] = iz;
          if (ix < cellsX && iz < cellsZ) {
            cellLookup[iz * cellsX + ix] = k;
          }
        }
        const hOff = 8 + cellCount * 4;
        const fHeights = new Float32Array(cellCount * V);
        for (let i = 0; i < cellCount * V; i++) {
          fHeights[i] = dv.getUint16(hOff + i * 2, true) * 0.01;
        }
        const kOff = hOff + cellCount * V * 2;
        const kinds = new Uint8Array(corridorBuffer, kOff, cellCount * V);
        this.corridor = { sub, cellCount, cellCoords, cellLookup, heights: fHeights, kinds };
      }
    }
  }

  registerDemTile(tx: number, ty: number, grid256: Float32Array): void {
    this.demTiles.set(`${tx}_${ty}`, grid256);
  }

  unregisterDemTile(tx: number, ty: number): void {
    this.demTiles.delete(`${tx}_${ty}`);
  }

  hasDetailDemAt(x: number, z: number): boolean {
    if (this.demTiles.size === 0) return false;
    const lon = this.meta.originLon + x / this.mPerLon;
    const lat = this.meta.originLat - z / this.mPerLat;
    const tx = Math.floor(((lon + 180) / 360) * DEM_N);
    const latRad = (lat * Math.PI) / 180;
    const ty = Math.floor(((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * DEM_N);
    return this.demTiles.has(`${tx}_${ty}`);
  }

  /** Whether world (x, z) falls inside a high-resolution conforming rail corridor cell */
  isCorridorPoint(x: number, z: number): boolean {
    if (!this.corridor) return false;
    const { halfSizeX, halfSizeZ, gridX, gridZ, stepX, stepZ } = this.meta;
    const ix = Math.floor((x + halfSizeX) / stepX);
    const iz = Math.floor((z + halfSizeZ) / stepZ);
    if (ix < 0 || ix >= gridX - 1 || iz < 0 || iz >= gridZ - 1) return false;
    return this.corridor.cellLookup[iz * (gridX - 1) + ix] >= 0;
  }

  /** Sample elevation directly from a specific streamed z=12 DEM tile (0.00 m border seam guarantee) */
  sampleTileDem(tx: number, ty: number, u: number, v: number, fallbackX: number, fallbackZ: number): number {
    const grid = this.demTiles.get(`${tx}_${ty}`);
    if (!grid) return this.sampleCoarseHeight(fallbackX, fallbackZ);
    const px = Math.max(0, Math.min(DEM_RES - 1, u * (DEM_RES - 1)));
    const py = Math.max(0, Math.min(DEM_RES - 1, v * (DEM_RES - 1)));
    const ix = Math.min(DEM_RES - 2, Math.floor(px));
    const iy = Math.min(DEM_RES - 2, Math.floor(py));
    const fx = px - ix;
    const fy = py - iy;
    const i00 = iy * DEM_RES + ix;
    const h00 = grid[i00];
    const h10 = grid[i00 + 1];
    const h01 = grid[i00 + DEM_RES];
    const h11 = grid[i00 + DEM_RES + 1];
    return (h00 * (1 - fx) + h10 * fx) * (1 - fy) + (h01 * (1 - fx) + h11 * fx) * fy;
  }

  /** Coarse static terrain height using exact b-c diagonal triangulation */
  sampleCoarseHeight(x: number, z: number): number {
    const { halfSizeX, halfSizeZ, gridX, gridZ, stepX, stepZ } = this.meta;
    const gx = (x + halfSizeX) / stepX;
    const gz = (z + halfSizeZ) / stepZ;
    const ix = Math.max(0, Math.min(gridX - 2, Math.floor(gx)));
    const iz = Math.max(0, Math.min(gridZ - 2, Math.floor(gz)));
    const fx = Math.max(0, Math.min(1, gx - ix));
    const fz = Math.max(0, Math.min(1, gz - iz));
    const h00 = this.heights[iz * gridX + ix];
    const h10 = this.heights[iz * gridX + ix + 1];
    const h01 = this.heights[(iz + 1) * gridX + ix];
    const h11 = this.heights[(iz + 1) * gridX + ix + 1];
    if (fx + fz <= 1) return h00 + (h10 - h00) * fx + (h01 - h00) * fz;
    return h11 + (h01 - h11) * (1 - fx) + (h10 - h11) * (1 - fz);
  }

  /**
   * Unified terrain height:
   * 1. High-resolution conforming rail corridor (~6.7 m) when inside the corridor
   * 2. Streamed z=12 Terrarium DEM (~24.5 m) when loaded for this tile
   * 3. Static base elevation grid fallback
   */
  sampleRawHeight(x: number, z: number): number {
    const { halfSizeX, halfSizeZ, gridX, gridZ, stepX, stepZ } = this.meta;
    const gx = (x + halfSizeX) / stepX;
    const gz = (z + halfSizeZ) / stepZ;
    const ix = Math.max(0, Math.min(gridX - 2, Math.floor(gx)));
    const iz = Math.max(0, Math.min(gridZ - 2, Math.floor(gz)));
    const fx = Math.max(0, Math.min(1, gx - ix));
    const fz = Math.max(0, Math.min(1, gz - iz));

    if (this.corridor && gx >= 0 && gx <= gridX - 1 && gz >= 0 && gz <= gridZ - 1) {
      const ci = this.corridor.cellLookup[iz * (gridX - 1) + ix];
      if (ci >= 0) {
        const sub = this.corridor.sub;
        const S1 = sub + 1;
        const base = ci * S1 * S1;
        const sx = fx * sub;
        const sz = fz * sub;
        const lx = Math.max(0, Math.min(sub - 1, Math.floor(sx)));
        const lz = Math.max(0, Math.min(sub - 1, Math.floor(sz)));
        const u = Math.max(0, Math.min(1, sx - lx));
        const v = Math.max(0, Math.min(1, sz - lz));
        const h00 = this.corridor.heights[base + lz * S1 + lx];
        const h10 = this.corridor.heights[base + lz * S1 + lx + 1];
        const h01 = this.corridor.heights[base + (lz + 1) * S1 + lx];
        const h11 = this.corridor.heights[base + (lz + 1) * S1 + lx + 1];
        return triInterp(h00, h10, h01, h11, u, v);
      }
    }

    if (this.demTiles.size > 0) {
      const lon = this.meta.originLon + x / this.mPerLon;
      const lat = this.meta.originLat - z / this.mPerLat;
      const fxTile = ((lon + 180) / 360) * DEM_N;
      const latRad = (lat * Math.PI) / 180;
      const fyTile = ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * DEM_N;
      const tx = Math.floor(fxTile);
      const ty = Math.floor(fyTile);
      const grid = this.demTiles.get(`${tx}_${ty}`);
      if (grid) {
        const px = Math.max(0, Math.min(DEM_RES - 1.001, (fxTile - tx) * (DEM_RES - 1)));
        const py = Math.max(0, Math.min(DEM_RES - 1.001, (fyTile - ty) * (DEM_RES - 1)));
        const dx = Math.floor(px);
        const dy = Math.floor(py);
        const txF = px - dx;
        const tyF = py - dy;
        const i00 = dy * DEM_RES + dx;
        const h00 = grid[i00];
        const h10 = grid[i00 + 1];
        const h01 = grid[i00 + DEM_RES];
        const h11 = grid[i00 + DEM_RES + 1];
        return (h00 * (1 - txF) + h10 * txF) * (1 - tyF) + (h01 * (1 - txF) + h11 * txF) * tyF;
      }
    }

    return this.sampleCoarseHeight(x, z);
  }
}
