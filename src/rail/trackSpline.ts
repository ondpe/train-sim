import * as THREE from 'three';
import type { RouteData, TrackStructure } from '../world/types';

export interface TrackSample {
  s: number;
  x: number;
  y: number;
  z: number;
  /** Unit forward tangent along increasing s (Praha -> Beroun) */
  tx: number;
  ty: number;
  tz: number;
  /** Unit right vector (perpendicular in XZ plane, pointing right when facing increasing s) */
  rx: number;
  rz: number;
  /** Signed longitudinal grade dy/ds (positive = uphill toward Beroun) */
  grade: number;
  /** Signed horizontal curvature (rad/m, positive = turning right) */
  curvature: number;
  /** Smooth superelevation / cant angle in radians */
  cantRad: number;
  structure: TrackStructure;
  maxSpeedKmh: number;
}

export interface TunnelPortalInfo {
  s: number;
  x: number;
  y: number;
  z: number;
  tx: number;
  tz: number;
  isEntry: boolean;
}

export interface TunnelSpanInfo {
  sStart: number;
  sEnd: number;
}

function decodeStructure(st: 'g' | 'e' | 'b' | 't'): TrackStructure {
  if (st === 'b') return 'bridge';
  if (st === 't') return 'tunnel';
  if (st === 'e') return 'embankment';
  return 'ground';
}

/**
 * C1-smooth Cubic Hermite / Catmull-Rom arc-length parameterized 3D railway spline for Line 171.
 * - Eliminates polygonal corner kinks & jerky cab motion by computing analytical cubic position P(t),
 *   exact continuous tangent P'(t), and smooth curvature / cant P''(t) across all 20 m knots.
 * - Track 0 (Praha -> Beroun, right-hand Czech traffic): lateral offset = +trackSpacingM * 0.5 (+2.1 m)
 * - Track 1 (Beroun -> Praha, right-hand Czech traffic): lateral offset = -trackSpacingM * 0.5 (-2.1 m)
 */
export class TrackSpline {
  readonly route: RouteData;
  readonly lengthM: number;
  readonly trackCount: 1 | 2;
  readonly halfTrackSpacingM: number;
  readonly tunnelSpans: TunnelSpanInfo[] = [];
  readonly tunnelPortals: TunnelPortalInfo[] = [];

  private readonly sArr: Float64Array;
  private readonly xArr: Float64Array;
  private readonly yArr: Float64Array;
  private readonly zArr: Float64Array;

  // Cubic Hermite derivatives dP/ds at every knot (smooth across knots!)
  private readonly mxArr: Float64Array;
  private readonly myArr: Float64Array;
  private readonly mzArr: Float64Array;
  // Smoothed cant/curvature per knot for silky superelevation transitions (přechodnice)
  private readonly smoothCurvArr: Float32Array;

  private readonly structArr: TrackStructure[];
  private readonly speedArr: Uint16Array;

  // Precomputed tunnel knots + padded AABB for O(1) fast-reject across 420k terrain triangles
  private readonly tunnelKnots: { x: number; y: number; z: number }[] = [];
  private tunnelMinX = Infinity;
  private tunnelMaxX = -Infinity;
  private tunnelMinZ = Infinity;
  private tunnelMaxZ = -Infinity;

  constructor(route: RouteData) {
    this.route = route;
    this.trackCount = route.trackCount ?? 2;
    this.halfTrackSpacingM = this.trackCount === 1 ? 0 : (route.trackSpacingM || 4.2) * 0.5;
    const pts = route.points;
    const n = pts.length;

    this.sArr = new Float64Array(n);
    this.xArr = new Float64Array(n);
    this.yArr = new Float64Array(n);
    this.zArr = new Float64Array(n);
    this.mxArr = new Float64Array(n);
    this.myArr = new Float64Array(n);
    this.mzArr = new Float64Array(n);
    this.smoothCurvArr = new Float32Array(n);
    this.structArr = new Array(n);
    this.speedArr = new Uint16Array(n);

    for (let i = 0; i < n; i++) {
      this.sArr[i] = pts[i].s;
      this.xArr[i] = pts[i].x;
      this.yArr[i] = pts[i].y;
      this.zArr[i] = pts[i].z;
      this.structArr[i] = decodeStructure(pts[i].st);
      this.speedArr[i] = pts[i].v || 100;
    }
    this.lengthM = this.sArr[n - 1];

    // 1. Compute Catmull-Rom / central-difference derivatives dP/ds at every knot
    for (let i = 0; i < n; i++) {
      const i0 = Math.max(0, i - 1);
      const i1 = Math.min(n - 1, i + 1);
      const ds = Math.max(1e-3, this.sArr[i1] - this.sArr[i0]);
      this.mxArr[i] = (this.xArr[i1] - this.xArr[i0]) / ds;
      this.myArr[i] = (this.yArr[i1] - this.yArr[i0]) / ds;
      this.mzArr[i] = (this.zArr[i1] - this.zArr[i0]) / ds;
    }

    // 2. Smooth tangent vectors gently (2 passes) so transitions into curves are C2-like without overshoot
    for (let pass = 0; pass < 2; pass++) {
      const nx = new Float64Array(this.mxArr);
      const ny = new Float64Array(this.myArr);
      const nz = new Float64Array(this.mzArr);
      for (let i = 1; i < n - 1; i++) {
        nx[i] = this.mxArr[i - 1] * 0.2 + this.mxArr[i] * 0.6 + this.mxArr[i + 1] * 0.2;
        ny[i] = this.myArr[i - 1] * 0.2 + this.myArr[i] * 0.6 + this.myArr[i + 1] * 0.2;
        nz[i] = this.mzArr[i - 1] * 0.2 + this.mzArr[i] * 0.6 + this.mzArr[i + 1] * 0.2;
        const len = Math.hypot(nx[i], ny[i], nz[i]) || 1;
        nx[i] /= len;
        ny[i] /= len;
        nz[i] /= len;
      }
      this.mxArr.set(nx);
      this.myArr.set(ny);
      this.mzArr.set(nz);
    }

    // 3. Precompute smoothed knot curvature for realistic transition cant (přechodnice)
    const rawCurv = new Float32Array(n);
    for (let i = 1; i < n - 1; i++) {
      const ds = Math.max(1, this.sArr[i + 1] - this.sArr[i - 1]);
      const dtx = this.mxArr[i + 1] - this.mxArr[i - 1];
      const dtz = this.mzArr[i + 1] - this.mzArr[i - 1];
      const hLen = Math.hypot(this.mxArr[i], this.mzArr[i]) || 1;
      const rx = -this.mzArr[i] / hLen;
      const rz = this.mxArr[i] / hLen;
      rawCurv[i] = Math.max(-0.008, Math.min(0.008, (dtx * rx + dtz * rz) / ds));
    }
    rawCurv[0] = rawCurv[1];
    rawCurv[n - 1] = rawCurv[n - 2];

    let curC = rawCurv;
    for (let pass = 0; pass < 4; pass++) {
      const nxt = new Float32Array(n);
      nxt[0] = curC[0];
      nxt[n - 1] = curC[n - 1];
      for (let i = 1; i < n - 1; i++) {
        nxt[i] = curC[i - 1] * 0.25 + curC[i] * 0.5 + curC[i + 1] * 0.25;
      }
      curC = nxt;
    }
    this.smoothCurvArr.set(curC);

    // 4. Identify tunnel spans, portals, and padded AABB for O(1) fast terrain carving
    let i = 0;
    while (i < n) {
      if (this.structArr[i] === 'tunnel') {
        const sStart = this.sArr[i];
        let e = i;
        while (e < n - 1 && this.structArr[e + 1] === 'tunnel') e++;
        const sEnd = this.sArr[e];
        this.tunnelSpans.push({ sStart, sEnd });

        for (let k = i; k <= e; k++) {
          const kx = this.xArr[k], ky = this.yArr[k], kz = this.zArr[k];
          this.tunnelKnots.push({ x: kx, y: ky, z: kz });
          if (kx - 90 < this.tunnelMinX) this.tunnelMinX = kx - 90;
          if (kx + 90 > this.tunnelMaxX) this.tunnelMaxX = kx + 90;
          if (kz - 90 < this.tunnelMinZ) this.tunnelMinZ = kz - 90;
          if (kz + 90 > this.tunnelMaxZ) this.tunnelMaxZ = kz + 90;
        }

        const pIn = this.sample(sStart, 0);
        const pOut = this.sample(sEnd, 0);
        this.tunnelPortals.push(
          { s: sStart, x: pIn.x, y: pIn.y, z: pIn.z, tx: pIn.tx, tz: pIn.tz, isEntry: true },
          { s: sEnd, x: pOut.x, y: pOut.y, z: pOut.z, tx: pOut.tx, tz: pOut.tz, isEntry: false },
        );
        i = e + 1;
      } else {
        i++;
      }
    }
  }

  /**
   * Smooth lateral offset for trackIndex at arc-length `s` (m).
   * Uses `route.lanes` keyframes (smoothstep interpolation) when present, e.g. for
   * Line 122 sharing double-track trunk up to Smíchov-jih junction and smoothly crossing over.
   */
  laneOffset(trackIndex: 0 | 1, s: number): number {
    const lanes = this.route.lanes;
    if (lanes && lanes.length > 0) {
      if (s <= lanes[0].s) return lanes[0].o[trackIndex];
      const last = lanes[lanes.length - 1];
      if (s >= last.s) return last.o[trackIndex];
      for (let i = 0; i < lanes.length - 1; i++) {
        const a = lanes[i];
        const b = lanes[i + 1];
        if (s <= b.s) {
          const span = Math.max(1e-4, b.s - a.s);
          const t = Math.max(0, Math.min(1, (s - a.s) / span));
          const u = t * t * (3 - 2 * t);
          return a.o[trackIndex] + (b.o[trackIndex] - a.o[trackIndex]) * u;
        }
      }
      return last.o[trackIndex];
    }
    if (this.trackCount === 1) return 0;
    return trackIndex === 0 ? this.halfTrackSpacingM : -this.halfTrackSpacingM;
  }

  /** Lateral offset for right-hand running Czech double track (0 on single-track routes) */
  getTrackLateralOffset(trackIndex: 0 | 1, s?: number): number {
    if (s !== undefined) return this.laneOffset(trackIndex, s);
    if (this.trackCount === 1) return 0;
    return trackIndex === 0 ? this.halfTrackSpacingM : -this.halfTrackSpacingM;
  }

  /** Whether overhead catenary power is available at arc-length `s` (m) */
  isElectrifiedAt(s: number): boolean {
    if (this.route.electrified === 'none') return false;
    if (this.route.electrifiedUntilS !== undefined && s > this.route.electrifiedUntilS) return false;
    return true;
  }

  /**
   * Cubic Hermite spline evaluation at arc-length `s` (m) with optional lateral offset (m).
   * Guaranteed C1 continuous position & tangent everywhere along the 44.4 km route.
   */
  sample(sInput: number, lateralOffsetM = 0): TrackSample {
    const n = this.sArr.length;
    const s = Math.max(0, Math.min(this.lengthM, sInput));

    let lo = 0;
    let hi = n - 2;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (this.sArr[mid + 1] < s) lo = mid + 1;
      else if (this.sArr[mid] > s) hi = mid - 1;
      else {
        lo = mid;
        break;
      }
    }
    const i = Math.max(0, Math.min(n - 2, lo));
    const s0 = this.sArr[i];
    const s1 = this.sArr[i + 1];
    const h = Math.max(1e-4, s1 - s0);
    const t = Math.max(0, Math.min(1, (s - s0) / h));
    const t2 = t * t;
    const t3 = t2 * t;

    // Cubic Hermite basis functions
    const h00 = 2 * t3 - 3 * t2 + 1;
    const h10 = t3 - 2 * t2 + t;
    const h01 = -2 * t3 + 3 * t2;
    const h11 = t3 - t2;

    // Exact first-derivative basis functions (d/dt)
    const dh00 = 6 * t2 - 6 * t;
    const dh10 = 3 * t2 - 4 * t + 1;
    const dh01 = -6 * t2 + 6 * t;
    const dh11 = 3 * t2 - 2 * t;

    const x0 = this.xArr[i], y0 = this.yArr[i], z0 = this.zArr[i];
    const x1 = this.xArr[i + 1], y1 = this.yArr[i + 1], z1 = this.zArr[i + 1];
    const mx0 = this.mxArr[i], my0 = this.myArr[i], mz0 = this.mzArr[i];
    const mx1 = this.mxArr[i + 1], my1 = this.myArr[i + 1], mz1 = this.mzArr[i + 1];

    const cx = h00 * x0 + h10 * h * mx0 + h01 * x1 + h11 * h * mx1;
    const cy = h00 * y0 + h10 * h * my0 + h01 * y1 + h11 * h * my1;
    const cz = h00 * z0 + h10 * h * mz0 + h01 * z1 + h11 * h * mz1;

    let tx = (dh00 * x0 + dh01 * x1) / h + dh10 * mx0 + dh11 * mx1;
    let ty = (dh00 * y0 + dh01 * y1) / h + dh10 * my0 + dh11 * my1;
    let tz = (dh00 * z0 + dh01 * z1) / h + dh10 * mz0 + dh11 * mz1;
    const tLen = Math.hypot(tx, ty, tz) || 1;
    tx /= tLen;
    ty /= tLen;
    tz /= tLen;

    const hLen = Math.hypot(tx, tz) || 1;
    const rx = -tz / hLen;
    const rz = tx / hLen;

    // Smooth cubic-blended curvature & superelevation cant
    const smoothT = t * t * (3 - 2 * t);
    const curv = this.smoothCurvArr[i] + (this.smoothCurvArr[i + 1] - this.smoothCurvArr[i]) * smoothT;
    const cantRad = Math.max(-0.075, Math.min(0.075, curv * 16));

    return {
      s,
      x: cx + rx * lateralOffsetM,
      y: cy,
      z: cz + rz * lateralOffsetM,
      tx,
      ty,
      tz,
      rx,
      rz,
      grade: ty,
      curvature: curv,
      cantRad,
      structure: t < 0.5 ? this.structArr[i] : this.structArr[i + 1],
      maxSpeedKmh: t < 0.5 ? this.speedArr[i] : this.speedArr[i + 1],
    };
  }

  /**
   * Build curvature-adaptive arc-length samples along `[sStart, sEnd]`:
   * - Tight curves: ~2.5–3.5 m spacing for silky smooth circular arcs
   * - Straight sections: up to ~10 m spacing for optimal triangle count
   */
  sampleAdaptiveRange(sStart: number, sEnd: number, minStepM = 2.5, maxStepM = 10): TrackSample[] {
    const out: TrackSample[] = [];
    let s = Math.max(0, sStart);
    const end = Math.min(this.lengthM, sEnd);
    while (s < end - 0.05) {
      const smp = this.sample(s, 0);
      out.push(smp);
      const absK = Math.abs(smp.curvature);
      // Target max angular deflection ~0.45 deg (0.008 rad) per segment
      const step = absK > 1e-4 ? Math.max(minStepM, Math.min(maxStepM, 0.008 / absK)) : maxStepM;
      // Also refine near tunnel/bridge transitions for clean structure boundaries
      const nextS = Math.min(end, s + step);
      const nextStruct = this.sample(nextS, 0).structure;
      if (nextStruct !== smp.structure && step > 3.5) {
        s = Math.min(end, s + 3.0);
      } else {
        s = nextS;
      }
    }
    out.push(this.sample(end, 0));
    return out;
  }

  /**
   * Check whether world point `(x, z)` lies within a tunnel portal safe zone
   * (used to prevent surface DEM terrain & draped road/urban polygons from slicing across tunnel openings).
   */
  isNearTunnelPortal(x: number, z: number, radiusM = 48): boolean {
    const r2 = radiusM * radiusM;
    for (let i = 0; i < this.tunnelPortals.length; i++) {
      const p = this.tunnelPortals[i];
      const dx = x - p.x;
      const dz = z - p.z;
      if (dx * dx + dz * dz < r2) return true;
    }
    return false;
  }

  /**
   * Check whether a single point `(cx, cy, cz)` cuts through a tunnel portal safe zone or interior bore.
   */
  cutsTunnelBore(cx: number, cy: number, cz: number): boolean {
    if (this.tunnelKnots.length === 0) return false;
    if (cx < this.tunnelMinX || cx > this.tunnelMaxX || cz < this.tunnelMinZ || cz > this.tunnelMaxZ) return false;
    if (this.isNearTunnelPortal(cx, cz, 62)) return true;
    for (let i = 0; i < this.tunnelKnots.length; i++) {
      const tk = this.tunnelKnots[i];
      const dx = cx - tk.x;
      const dz = cz - tk.z;
      if (dx * dx + dz * dz < 40 * 40 && cy < tk.y + 10.5) return true;
    }
    return false;
  }

  /**
   * Full-triangle check (vertices + centroid + edge midpoints) with O(1) AABB fast-reject
   * so giant z=12 urban/forest polygons and 67 m DEM triangles NEVER cut a tunnel portal or bore.
   */
  triangleCutsTunnel(
    x0: number,
    y0: number,
    z0: number,
    x1: number,
    y1: number,
    z1: number,
    x2: number,
    y2: number,
    z2: number,
  ): boolean {
    if (this.tunnelKnots.length === 0) return false;
    const maxX = Math.max(x0, x1, x2);
    const minX = Math.min(x0, x1, x2);
    if (maxX < this.tunnelMinX || minX > this.tunnelMaxX) return false;
    const maxZ = Math.max(z0, z1, z2);
    const minZ = Math.min(z0, z1, z2);
    if (maxZ < this.tunnelMinZ || minZ > this.tunnelMaxZ) return false;

    const minY = Math.min(y0, y1, y2);
    const cx = (x0 + x1 + x2) / 3;
    const cz = (z0 + z1 + z2) / 3;
    if (this.cutsTunnelBore(cx, minY, cz)) return true;
    if (this.cutsTunnelBore(x0, y0, z0)) return true;
    if (this.cutsTunnelBore(x1, y1, z1)) return true;
    if (this.cutsTunnelBore(x2, y2, z2)) return true;
    if (this.cutsTunnelBore((x0 + x1) * 0.5, (y0 + y1) * 0.5, (z0 + z1) * 0.5)) return true;
    if (this.cutsTunnelBore((x1 + x2) * 0.5, (y1 + y2) * 0.5, (z1 + z2) * 0.5)) return true;
    if (this.cutsTunnelBore((x2 + x0) * 0.5, (y2 + y0) * 0.5, (z2 + z0) * 0.5)) return true;
    return false;
  }

  /** Fast helper to sample a Three.js position vector on a given track */
  samplePosition(s: number, trackIndex: 0 | 1, out: THREE.Vector3, yOffset = 0): THREE.Vector3 {
    const smp = this.sample(s, this.getTrackLateralOffset(trackIndex, s));
    return out.set(smp.x, smp.y + yOffset, smp.z);
  }

  /** Compute heading in degrees (0 = North/-Z, 90 = East/+X) along travel direction */
  getHeadingDeg(s: number, dir: 1 | -1): number {
    const smp = this.sample(s, 0);
    const fx = smp.tx * dir;
    const fz = smp.tz * dir;
    return ((Math.atan2(fx, -fz) * 180) / Math.PI + 360) % 360;
  }
}
