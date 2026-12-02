import type { RegionMetadata } from '../world/types';

export class TerrainQuery {
  readonly meta: RegionMetadata;
  readonly heights: Float32Array;

  constructor(meta: RegionMetadata, int16Buffer: ArrayBuffer) {
    this.meta = meta;
    const raw = new Int16Array(int16Buffer);
    this.heights = new Float32Array(raw.length);
    for (let i = 0; i < raw.length; i++) {
      this.heights[i] = raw[i] * meta.elevationScale;
    }
  }

  sampleRawHeight(x: number, z: number): number {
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
    return (h00 * (1 - fx) + h10 * fx) * (1 - fz) + (h01 * (1 - fx) + h11 * fx) * fz;
  }
}
