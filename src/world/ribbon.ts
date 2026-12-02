/**
 * Smooth continuous 3D ribbon geometry generator for roads, highways, and airport taxiways.
 * 1. Applies Chaikin corner rounding to sharp bends so polylines flow as smooth curves.
 * 2. Generates seamless miter-joined triangle strips with shared vertices (zero corner gaps).
 */

/** Subdivide a flat [x0,z0,x1,z1,...] polyline with Chaikin corner smoothing */
export function smoothPolyline(flat: number[], iterations = 1, minSegmentM = 3): number[] {
  const n = Math.floor(flat.length / 2);
  if (n <= 2) return flat;

  let cur: [number, number][] = [];
  for (let i = 0; i < n; i++) {
    const x = flat[i * 2];
    const z = flat[i * 2 + 1];
    if (cur.length === 0 || Math.hypot(x - cur[cur.length - 1][0], z - cur[cur.length - 1][1]) >= minSegmentM) {
      cur.push([x, z]);
    }
  }
  if (cur.length <= 2) return flat;

  for (let iter = 0; iter < iterations; iter++) {
    const next: [number, number][] = [cur[0]];
    for (let i = 0; i < cur.length - 1; i++) {
      const p0 = cur[i];
      const p1 = cur[i + 1];
      const len = Math.hypot(p1[0] - p0[0], p1[1] - p0[1]);
      // Don't over-subdivide already short segments
      if (len < minSegmentM * 1.8) {
        if (i > 0) next.push(p0);
        continue;
      }
      // Keep endpoints exact; round interior corners
      const qx = p0[0] * 0.78 + p1[0] * 0.22;
      const qz = p0[1] * 0.78 + p1[1] * 0.22;
      const rx = p0[0] * 0.22 + p1[0] * 0.78;
      const rz = p0[1] * 0.22 + p1[1] * 0.78;
      if (i > 0) next.push([qx, qz]);
      if (i < cur.length - 2) next.push([rx, rz]);
    }
    next.push(cur[cur.length - 1]);
    cur = next;
  }

  const out: number[] = [];
  for (const [x, z] of cur) out.push(x, z);
  return out;
}

/**
 * Append a continuous mitered 3D ribbon strip to `outPositions`.
 * `sampleY(x, z)` supplies exact ground/plateau elevation at each edge vertex.
 */
export function appendSmoothRibbon(
  flat: number[],
  halfW: number,
  sampleY: (x: number, z: number) => number,
  outPositions: number[],
  smoothIters = 1,
  minSegM = 3,
): void {
  const smoothed = smoothIters > 0 ? smoothPolyline(flat, smoothIters, minSegM) : flat;
  const rawCount = Math.floor(smoothed.length / 2);
  if (rawCount < 2) return;

  // Subdivide any long straight segment (> 26 m) so the ribbon hugs valleys/hills instead of floating as a chord!
  const maxStepM = 26;
  const pts: number[] = [smoothed[0], smoothed[1]];
  for (let i = 0; i < rawCount - 1; i++) {
    const ax = smoothed[i * 2];
    const az = smoothed[i * 2 + 1];
    const bx = smoothed[(i + 1) * 2];
    const bz = smoothed[(i + 1) * 2 + 1];
    const d = Math.hypot(bx - ax, bz - az);
    const steps = Math.max(1, Math.ceil(d / maxStepM));
    for (let s = 1; s <= steps; s++) {
      const t = s / steps;
      pts.push(ax + (bx - ax) * t, az + (bz - az) * t);
    }
  }
  const count = Math.floor(pts.length / 2);
  if (count < 2) return;

  // Compute unit normals for each segment
  const segNx = new Float32Array(count - 1);
  const segNz = new Float32Array(count - 1);
  for (let i = 0; i < count - 1; i++) {
    const dx = pts[(i + 1) * 2] - pts[i * 2];
    const dz = pts[(i + 1) * 2 + 1] - pts[i * 2 + 1];
    const len = Math.hypot(dx, dz);
    if (len > 1e-4) {
      segNx[i] = -dz / len;
      segNz[i] = dx / len;
    } else if (i > 0) {
      segNx[i] = segNx[i - 1];
      segNz[i] = segNz[i - 1];
    }
  }

  // Compute left/right mitered edge vertices at every joint
  const leftX = new Float32Array(count);
  const leftY = new Float32Array(count);
  const leftZ = new Float32Array(count);
  const rightX = new Float32Array(count);
  const rightY = new Float32Array(count);
  const rightZ = new Float32Array(count);

  const miterLimit = 1.65;
  for (let i = 0; i < count; i++) {
    const px = pts[i * 2];
    const pz = pts[i * 2 + 1];

    let mx: number;
    let mz: number;
    let scale = halfW;

    if (i === 0) {
      mx = segNx[0];
      mz = segNz[0];
    } else if (i === count - 1) {
      mx = segNx[count - 2];
      mz = segNz[count - 2];
    } else {
      const n0x = segNx[i - 1], n0z = segNz[i - 1];
      const n1x = segNx[i], n1z = segNz[i];
      mx = n0x + n1x;
      mz = n0z + n1z;
      const mLen = Math.hypot(mx, mz);
      if (mLen < 1e-3) {
        mx = n0x;
        mz = n0z;
      } else {
        mx /= mLen;
        mz /= mLen;
        const dot = Math.max(0.25, mx * n0x + mz * n0z);
        scale = halfW * Math.min(miterLimit, 1 / dot);
      }
    }

    const lx = px - mx * scale;
    const lz = pz - mz * scale;
    const rx = px + mx * scale;
    const rz = pz + mz * scale;

    leftX[i] = lx;
    leftZ[i] = lz;
    leftY[i] = sampleY(lx, lz);
    rightX[i] = rx;
    rightZ[i] = rz;
    rightY[i] = sampleY(rx, rz);
  }

  // Emit seamless connected quads (2 upward-facing triangles per segment)
  for (let i = 0; i < count - 1; i++) {
    const ax = leftX[i], ay = leftY[i], az = leftZ[i];
    const bx = rightX[i], by = rightY[i], bz = rightZ[i];
    const cx = leftX[i + 1], cy = leftY[i + 1], cz = leftZ[i + 1];
    const dx = rightX[i + 1], dy = rightY[i + 1], dz = rightZ[i + 1];

    outPositions.push(
      ax, ay, az, cx, cy, cz, bx, by, bz,
      bx, by, bz, cx, cy, cz, dx, dy, dz,
    );
  }
}
