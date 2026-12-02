import type { RegionMetadata } from '../world/types';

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
    // Diagonal b(1,0) - c(0,1)
    if (u + v <= 1) return h00 + (h10 - h00) * u + (h01 - h00) * v;
    return h11 + (h01 - h11) * (1 - u) + (h10 - h11) * (1 - v);
  }
  // Diagonal a(0,0) - d(1,1)
  if (u <= v) return h00 + (h11 - h01) * u + (h01 - h00) * v;
  return h00 + (h10 - h00) * u + (h11 - h10) * v;
}

export class TerrainQuery {
  readonly meta: RegionMetadata;
  readonly heights: Float32Array;
  readonly corridor: CorridorData | null = null;
  readonly landclass: Uint8Array | null = null;

  constructor(
    meta: RegionMetadata,
    int16Buffer: ArrayBuffer,
    corridorBuffer?: ArrayBuffer | null,
    landclassBuffer?: ArrayBuffer | null,
  ) {
    this.meta = meta;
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

  /** Coarse terrain height using the exact b-c diagonal triangulation of the coarse mesh */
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
    // Coarse mesh always splits along b(1,0) - c(0,1): triangles (a,c,b) and (b,c,d)
    if (fx + fz <= 1) return h00 + (h10 - h00) * fx + (h01 - h00) * fz;
    return h11 + (h01 - h11) * (1 - fx) + (h10 - h11) * (1 - fz);
  }

  /** Unified terrain height: fine conforming corridor cell when present, else coarse mesh */
  sampleRawHeight(x: number, z: number): number {
    const { halfSizeX, halfSizeZ, gridX, gridZ, stepX, stepZ } = this.meta;
    const gx = (x + halfSizeX) / stepX;
    const gz = (z + halfSizeZ) / stepZ;
    const ix = Math.max(0, Math.min(gridX - 2, Math.floor(gx)));
    const iz = Math.max(0, Math.min(gridZ - 2, Math.floor(gz)));
    const fx = Math.max(0, Math.min(1, gx - ix));
    const fz = Math.max(0, Math.min(1, gz - iz));

    if (this.corridor) {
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

    const h00 = this.heights[iz * gridX + ix];
    const h10 = this.heights[iz * gridX + ix + 1];
    const h01 = this.heights[(iz + 1) * gridX + ix];
    const h11 = this.heights[(iz + 1) * gridX + ix + 1];
    if (fx + fz <= 1) return h00 + (h10 - h00) * fx + (h01 - h00) * fz;
    return h11 + (h01 - h11) * (1 - fx) + (h10 - h11) * (1 - fz);
  }
}
