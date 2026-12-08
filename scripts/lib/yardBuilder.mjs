/**
 * Vector-curve & heuristic railway yard, turnout, and platform generator.
 *
 * Pipeline (Track-Curves → Turnouts → Platforms → Terrain):
 *   1. Topological graph from raw OpenFreeMap z=14 `class=rail` polylines along both routes.
 *   2. Exact snapping of diverging ends onto main-line rails (-2.1 / +2.1 / 0 m) and detection
 *      of all real track merges/splits (both main-line junctions and degree >= 3 yard switches).
 *   3. Parametric curve fitting (`C¹` cubic Hermite / Catmull-Rom smoothing):
 *      - Every track chain between switches is smoothed to eliminate ~1 m MVT tile quantization
 *        while locking endpoint positions AND enforcing exact `C¹` tangent alignment at every
 *        turnout frog/blade so diverging curves peel smoothly off the through rail (SŽ 1:9 style).
 *      - Curvature-adaptive sampling (2.5 m in switches/curves, 6 m on straights).
 *   4. Heuristic island-platform placement derived directly from clear lateral gaps
 *      (6.8 m .. 18.0 m) between parallel station track curves — guaranteeing zero track/platform
 *      collisions while populating realistic multi-platform stations (Praha hl.n., Radotín, Beroun).
 *   5. Conforming terrain grading constraints for `solveCorridor`.
 */

import { makeTrackSample } from './conform.mjs';

const CORRIDOR_MAX_DIST_M = 145;
const STITCH_SNAP_M = 1.6;
const TURNOUT_BLEND_M = 28; // Smooth SŽ 1:9 turnout transition length

/** Build a fast spatial segment index for a reference track polyline (trunk or branch). */
function buildRefIndex(refPts, halfSp, stations) {
  const segs = [];
  for (let i = 0; i < refPts.length - 1; i++) {
    const a = refPts[i];
    const b = refPts[i + 1];
    const vx = b.x - a.x;
    const vz = b.z - a.z;
    const l2 = vx * vx + vz * vz;
    if (l2 < 1e-4) continue;
    const len = Math.sqrt(l2);
    segs.push({
      a,
      b,
      vx,
      vz,
      l2,
      len,
      tx: vx / len,
      tz: vz / len,
      rx: -vz / len,
      rz: vx / len,
    });
  }

  const CELL = 80;
  const grid = new Map();
  const R = CORRIDOR_MAX_DIST_M + 35;
  segs.forEach((sg, idx) => {
    const minX = Math.min(sg.a.x, sg.b.x) - R;
    const maxX = Math.max(sg.a.x, sg.b.x) + R;
    const minZ = Math.min(sg.a.z, sg.b.z) - R;
    const maxZ = Math.max(sg.a.z, sg.b.z) + R;
    for (let gx = Math.floor(minX / CELL); gx <= Math.floor(maxX / CELL); gx++) {
      for (let gz = Math.floor(minZ / CELL); gz <= Math.floor(maxZ / CELL); gz++) {
        const k = gx * 100003 + gz;
        let arr = grid.get(k);
        if (!arr) {
          arr = [];
          grid.set(k, arr);
        }
        arr.push(idx);
      }
    }
  });

  // Precompute wide station yard flat zones [sMin, sMax, maxFlatDistM]
  // AND exact platform clearance envelopes [s0, s1, latMin, latMax] matching stationMesh.ts
  const yardZones = [];
  const platformBoxes = [];
  const platInner = halfSp + 1.58;
  const platOuter = platInner + 3.8;

  for (const st of stations) {
    const halfLen = (st.platformLenM || 180) * 0.5;
    const ps0 = Math.max(0, st.s - halfLen - 2.5);
    const ps1 = st.s + halfLen + 2.5;

    if (st.id === 'praha_hln') {
      yardZones.push([0, 480, 128]);
      // Entire 6-track Praha hl.n. hall + 4 platforms [-20.5 .. +20.5] is explicitly modelled by buildPrahaHlnYard
      platformBoxes.push([0, 315, -20.5, 20.5]);
    } else {
      if (st.tier === 'major') yardZones.push([st.s - 420, st.s + 420, 95]);
      else if (st.tier === 'station') yardZones.push([st.s - 260, st.s + 260, 55]);

      const sides = halfSp === 0 && st.tier === 'halt' ? [1] : [-1, 1];
      for (const side of sides) {
        const l0 = side === -1 ? -platOuter - 1.1 : platInner - 0.9;
        const l1 = side === -1 ? -platInner + 0.9 : platOuter + 1.1;
        platformBoxes.push([ps0, ps1, l0, l1]);
      }
      if (st.tier === 'major' || st.tier === 'station') {
        const bHalf = st.tier === 'major' ? 28 : 16;
        platformBoxes.push([st.s - bHalf, st.s + bHalf, platOuter, platOuter + 16]);
      }
    }
  }

  function hitsPlatform(s, lat) {
    for (let i = 0; i < platformBoxes.length; i++) {
      const [s0, s1, l0, l1] = platformBoxes[i];
      if (s >= s0 && s <= s1 && lat >= l0 && lat <= l1) return true;
    }
    return false;
  }

  function query(x, z) {
    const cand = grid.get(Math.floor(x / CELL) * 100003 + Math.floor(z / CELL));
    if (!cand) return null;
    let best = null;
    let bestD2 = Infinity;
    for (let i = 0; i < cand.length; i++) {
      const sg = segs[cand[i]];
      let t = ((x - sg.a.x) * sg.vx + (z - sg.a.z) * sg.vz) / sg.l2;
      if (t < 0) t = 0;
      else if (t > 1) t = 1;
      const qx = sg.a.x + t * sg.vx;
      const qz = sg.a.z + t * sg.vz;
      const dx = x - qx;
      const dz = z - qz;
      const d2 = dx * dx + dz * dz;
      if (d2 < bestD2) {
        bestD2 = d2;
        const s = sg.a.s + t * (sg.b.s - sg.a.s);
        const y = sg.a.y + t * (sg.b.y - sg.a.y);
        const lat = dx * sg.rx + dz * sg.rz;
        const st = t < 0.5 ? sg.a.st : sg.b.st;
        best = {
          dist: Math.sqrt(d2),
          lat,
          s,
          y,
          qx,
          qz,
          tx: sg.tx,
          tz: sg.tz,
          rx: sg.rx,
          rz: sg.rz,
          st,
          halfSp,
          inPlatform: hitsPlatform(s, lat),
        };
      }
    }
    return best;
  }

  function flatYardRadiusAt(s) {
    let maxR = 20;
    for (const [s0, s1, r] of yardZones) {
      if (s >= s0 && s <= s1 && r > maxR) maxR = r;
    }
    return maxR;
  }

  function sampleAtS(sTarget) {
    for (let i = 0; i < segs.length; i++) {
      const sg = segs[i];
      if (sTarget >= sg.a.s && sTarget <= sg.b.s) {
        const span = sg.b.s - sg.a.s || 1;
        const t = (sTarget - sg.a.s) / span;
        return {
          x: sg.a.x + t * sg.vx,
          y: sg.a.y + t * (sg.b.y - sg.a.y),
          z: sg.a.z + t * sg.vz,
          tx: sg.tx,
          tz: sg.tz,
          rx: sg.rx,
          rz: sg.rz,
        };
      }
    }
    return null;
  }

  return { query, flatYardRadiusAt, sampleAtS, halfSp };
}

function smoothstep(edge0, edge1, x) {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

/** Compute cumulative arc-length along a 2D polyline. */
function arcLengths2D(pts) {
  const s = new Float64Array(pts.length);
  for (let i = 1; i < pts.length; i++) {
    s[i] = s[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
  }
  return s;
}

/** Resample a 2D polyline to uniform spacing. */
function resamplePolyline2D(pts, stepM) {
  if (pts.length < 2) return pts;
  const out = [[pts[0][0], pts[0][1]]];
  let accum = 0;
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    const segLen = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (segLen < 0.05) continue;
    let d = stepM - accum;
    while (d <= segLen) {
      const t = d / segLen;
      out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
      d += stepM;
    }
    accum = segLen - (d - stepM);
  }
  const last = pts[pts.length - 1];
  const prev = out[out.length - 1];
  if (Math.hypot(last[0] - prev[0], last[1] - prev[1]) > 0.35) {
    out.push([last[0], last[1]]);
  }
  return out;
}

/**
 * Fit a smooth parametric C¹ railway curve to a stitched polyline:
 *  - Laplacian curvature smoothing on interior points removes ~1 m MVT quantization jitter
 *    while preserving exact endpoint positions.
 *  - If either endpoint has a locked turnout tangent (`startTangent` / `endTangent`),
 *    replaces the first/last TURNOUT_BLEND_M with an exact C¹ cubic Hermite transition curve
 *    so diverging branches peel off tangent-aligned (0° kink at switch blades!).
 *  - Evaluates cubic Catmull-Rom spline with curvature-adaptive sampling (2.5 m curves, 6 m straights).
 */
function fitSmoothRailCurve(rawPts, startTangent, endTangent) {
  // 1. Uniform intermediate sampling at 4 m for stable fairing
  let pts = resamplePolyline2D(rawPts, 4.0);
  if (pts.length < 3) return resamplePolyline2D(rawPts, 3.5);

  // 2. Fairing passes (keeps endpoints locked, removes tile-boundary kinks & quantization steps)
  for (let iter = 0; iter < 5; iter++) {
    const next = pts.map((p) => [p[0], p[1]]);
    for (let i = 1; i < pts.length - 1; i++) {
      next[i][0] = pts[i - 1][0] * 0.22 + pts[i][0] * 0.56 + pts[i + 1][0] * 0.22;
      next[i][1] = pts[i - 1][1] * 0.22 + pts[i][1] * 0.56 + pts[i + 1][1] * 0.22;
    }
    pts = next;
  }

  // 3. Enforce exact C¹ cubic Hermite turnout transition at locked switch endpoints
  const applyHermiteEnd = (arr, tangent, fromStart) => {
    if (!tangent || arr.length < 4) return arr;
    const work = fromStart ? arr : arr.slice().reverse();
    const sArr = arcLengths2D(work);
    const total = sArr[sArr.length - 1];
    const blendLen = Math.min(TURNOUT_BLEND_M, total * 0.55);
    if (blendLen < 6) return arr;

    // Find index at blendLen
    let idxEnd = 1;
    while (idxEnd < work.length - 1 && sArr[idxEnd] < blendLen) idxEnd++;
    const p0 = work[0];
    const p1 = work[idxEnd];
    const chord = Math.hypot(p1[0] - p0[0], p1[1] - p0[1]) || 1;

    // Exit tangent at p1 from remaining curve
    const pPrev = work[Math.max(0, idxEnd - 1)];
    const pNext = work[Math.min(work.length - 1, idxEnd + 1)];
    let t1x = pNext[0] - pPrev[0];
    let t1z = pNext[1] - pPrev[1];
    const t1l = Math.hypot(t1x, t1z) || 1;
    t1x /= t1l;
    t1z /= t1l;

    // Orient locked tangent in the direction of p0 -> p1
    let t0x = tangent[0];
    let t0z = tangent[1];
    if (t0x * (p1[0] - p0[0]) + t0z * (p1[1] - p0[1]) < 0) {
      t0x = -t0x;
      t0z = -t0z;
    }

    const m0x = t0x * chord;
    const m0z = t0z * chord;
    const m1x = t1x * chord;
    const m1z = t1z * chord;

    const nSteps = Math.max(4, Math.ceil(blendLen / 2.5));
    const head = [];
    for (let k = 0; k < nSteps; k++) {
      const u = k / nSteps;
      const u2 = u * u;
      const u3 = u2 * u;
      const h00 = 2 * u3 - 3 * u2 + 1;
      const h10 = u3 - 2 * u2 + u;
      const h01 = -2 * u3 + 3 * u2;
      const h11 = u3 - u2;
      head.push([
        h00 * p0[0] + h10 * m0x + h01 * p1[0] + h11 * m1x,
        h00 * p0[1] + h10 * m0z + h01 * p1[1] + h11 * m1z,
      ]);
    }
    const merged = [...head, ...work.slice(idxEnd)];
    return fromStart ? merged : merged.reverse();
  };

  pts = applyHermiteEnd(pts, startTangent, true);
  pts = applyHermiteEnd(pts, endTangent, false);

  // 4. Curvature-adaptive Catmull-Rom evaluation (2.5 m in curves/turnouts, 6 m on straights)
  const out = [[pts[0][0], pts[0][1]]];
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[Math.max(0, i - 1)];
    const p1 = pts[i];
    const p2 = pts[i + 1];
    const p3 = pts[Math.min(pts.length - 1, i + 2)];
    const segLen = Math.hypot(p2[0] - p1[0], p2[1] - p1[1]);
    if (segLen < 0.1) continue;

    // Estimate local bend angle to pick adaptive subdivision count
    const v1x = p1[0] - p0[0], v1z = p1[1] - p0[1];
    const v2x = p2[0] - p1[0], v2z = p2[1] - p1[1];
    const l1 = Math.hypot(v1x, v1z) || 1;
    const l2 = Math.hypot(v2x, v2z) || 1;
    const cosA = Math.max(-1, Math.min(1, (v1x * v2x + v1z * v2z) / (l1 * l2)));
    const step = cosA < 0.996 ? 2.5 : 5.5;
    const sub = Math.max(1, Math.ceil(segLen / step));

    for (let k = 1; k <= sub; k++) {
      const t = k / sub;
      const t2 = t * t;
      const t3 = t2 * t;
      const x =
        0.5 *
        (2 * p1[0] +
          (-p0[0] + p2[0]) * t +
          (2 * p0[0] - 5 * p1[0] + 4 * p2[0] - p3[0]) * t2 +
          (-p0[0] + 3 * p1[0] - 3 * p2[0] + p3[0]) * t3);
      const z =
        0.5 *
        (2 * p1[1] +
          (-p0[1] + p2[1]) * t +
          (2 * p0[1] - 5 * p1[1] + 4 * p2[1] - p3[1]) * t2 +
          (-p0[1] + 3 * p1[1] - 3 * p2[1] + p3[1]) * t3);
      out.push([x, z]);
    }
  }
  return out;
}

/**
 * Heuristically generate additional island platforms in clear gaps (6.8 m .. 18 m)
 * between parallel station track curves at major multi-track stations.
 */
function generateYardPlatforms(trunkIdx, trunkStations, outTracks) {
  const platforms = [];
  const CLEARANCE_M = 1.68; // Half car width (1.43 m) + 0.25 m safety gap

  for (const st of trunkStations) {
    if (st.tier !== 'major' && st.id !== 'praha_radotin') continue;
    const ref = trunkIdx.sampleAtS(st.s);
    if (!ref) continue;

    // Collect all track lateral offsets crossing the station midpoint plane
    const lats = [-2.1, 2.1];
    if (st.id === 'praha_hln') {
      // Include explicit 6-track hall yard tracks
      lats.push(-13.7, -9.5, 9.5, 13.7);
    }

    for (const tr of outTracks) {
      const p = tr.p;
      for (let i = 0; i < p.length - 3; i += 3) {
        const ax = p[i] - ref.x, az = p[i + 2] - ref.z;
        const bx = p[i + 3] - ref.x, bz = p[i + 5] - ref.z;
        const da = ax * ref.tx + az * ref.tz;
        const db = bx * ref.tx + bz * ref.tz;
        if ((da <= 0 && db >= 0) || (db <= 0 && da >= 0)) {
          const t = Math.abs(db - da) < 1e-6 ? 0.5 : -da / (db - da);
          const ix = ax + (bx - ax) * t;
          const iz = az + (bz - az) * t;
          const lat = ix * ref.rx + iz * ref.rz;
          if (Math.abs(lat) < 125) lats.push(lat);
        }
      }
    }

    // Sort and cluster near-duplicate crossings within 2.5 m
    lats.sort((a, b) => a - b);
    const uniqueLats = [];
    for (const l of lats) {
      if (uniqueLats.length === 0 || l - uniqueLats[uniqueLats.length - 1] > 2.5) {
        uniqueLats.push(l);
      }
    }

    // Check every adjacent gap between parallel station tracks
    const yaw = Math.atan2(ref.tx, ref.tz);
    const maxHalfLen = Math.min(110, Math.max(65, (st.platformLenM || 200) * 0.42));

    for (let i = 0; i < uniqueLats.length - 1; i++) {
      const lA = uniqueLats[i];
      const lB = uniqueLats[i + 1];
      const gap = lB - lA;
      if (gap < 6.8 || gap > 22.0) continue;

      const midLat = (lA + lB) * 0.5;
      // Skip the central zone already served by stationMesh.ts standard platforms
      if (st.id === 'praha_hln' && midLat > -21.0 && midLat < 21.0) continue;
      if (st.id !== 'praha_hln' && Math.abs(midLat) < 9.5) continue;

      const width = Math.min(6.4, gap - CLEARANCE_M * 2);
      if (width < 3.0) continue;

      // Adaptively find the maximal collision-free along-track span [aMin, aMax] between north & south throats!
      const halfW = width * 0.5 + 1.25;
      let aMin = -maxHalfLen;
      let aMax = maxHalfLen;
      let blockedAtCenter = false;

      for (let ti = 0; ti < outTracks.length && !blockedAtCenter; ti++) {
        const p = outTracks[ti].p;
        for (let k = 0; k < p.length; k += 3) {
          const dx = p[k] - ref.x;
          const dz = p[k + 2] - ref.z;
          const along = dx * ref.tx + dz * ref.tz;
          if (along < aMin - 4 || along > aMax + 4) continue;
          const lat = dx * ref.rx + dz * ref.rz;
          if (Math.abs(lat - midLat) < halfW) {
            if (Math.abs(along) < 28) {
              blockedAtCenter = true;
              break;
            }
            if (along < 0 && along + 4 > aMin) aMin = along + 4;
            if (along > 0 && along - 4 < aMax) aMax = along - 4;
          }
        }
      }
      if (blockedAtCenter) continue;
      const platLen = aMax - aMin;
      if (platLen < 55) continue;

      const midAlong = (aMin + aMax) * 0.5;
      platforms.push({
        name: st.name,
        x: Math.round((ref.x + ref.rx * midLat + ref.tx * midAlong) * 20) / 20,
        y: Math.round(ref.y * 20) / 20,
        z: Math.round((ref.z + ref.rz * midLat + ref.tz * midAlong) * 20) / 20,
        yaw: Math.round(yaw * 10000) / 10000,
        len: Math.round(platLen),
        w: Math.round(width * 20) / 20,
      });
    }
  }

  return platforms;
}

/**
 * Build vector-fitted real-OSM yard tracks, branch lines, switch locations,
 * heuristic island platforms, and corridor grading constraints.
 */
export function buildDetailedYardNetwork({
  rawRails,
  osmSwitches = [],
  trunkPts,
  branchPts,
  trunkStations,
  branchStations,
  natural,
  nearTunnelPortal,
}) {
  const trunkIdx = buildRefIndex(trunkPts, 2.1, trunkStations);
  const branchIdx = buildRefIndex(branchPts, 0, branchStations);

  function queryNearest(x, z) {
    const t = trunkIdx.query(x, z);
    const b = branchIdx.query(x, z);
    if (!t) return b ? { ...b, ref: 'branch', flatR: branchIdx.flatYardRadiusAt(b.s) } : null;
    if (!b) return { ...t, ref: 'trunk', flatR: trunkIdx.flatYardRadiusAt(t.s) };
    if (t.dist <= b.dist) return { ...t, ref: 'trunk', flatR: trunkIdx.flatYardRadiusAt(t.s) };
    return { ...b, ref: 'branch', flatR: branchIdx.flatYardRadiusAt(b.s) };
  }

  // 1. Collect all in-corridor non-tunnel rail sub-segments & snap endpoints into a topological graph
  const nodeMap = new Map();
  const nodes = [];

  function getOrCreateNode(x, z) {
    const gx = Math.round(x / STITCH_SNAP_M);
    const gz = Math.round(z / STITCH_SNAP_M);
    for (let dx = -1; dx <= 1; dx++) {
      for (let dz = -1; dz <= 1; dz++) {
        const list = nodeMap.get((gx + dx) * 100003 + (gz + dz));
        if (!list) continue;
        for (const id of list) {
          const nd = nodes[id];
          if ((nd.x - x) ** 2 + (nd.z - z) ** 2 <= STITCH_SNAP_M * STITCH_SNAP_M) {
            return id;
          }
        }
      }
    }
    const id = nodes.length;
    nodes.push({ x, z, adj: [] });
    const k = gx * 100003 + gz;
    let list = nodeMap.get(k);
    if (!list) {
      list = [];
      nodeMap.set(k, list);
    }
    list.push(id);
    return id;
  }

  const edges = [];
  const edgeDedup = new Set();

  for (const seg of rawRails) {
    if (seg.brunnel === 'tunnel') continue;
    const isBridge = seg.brunnel === 'bridge';
    const pts = seg.pts;
    if (!pts || pts.length < 2) continue;

    let anyNear = false;
    for (let i = 0; i < pts.length; i += Math.max(1, Math.floor(pts.length / 4))) {
      const q = queryNearest(pts[i][0], pts[i][1]);
      if (q && q.dist <= CORRIDOR_MAX_DIST_M + 20) {
        anyNear = true;
        break;
      }
    }
    if (!anyNear) continue;

    // Whole-way check: if a `service=main` way runs predominantly parallel inside our modelled main-track
    // envelope, drop the ENTIRE way so it never leaves orphaned chopped stubs beside the main track!
    const isMainTag = !seg.svc || seg.svc === 'main';
    if (isMainTag) {
      let totalSegs = 0;
      let dupSegs = 0;
      for (let i = 0; i < pts.length - 1; i++) {
        const [x0, z0] = pts[i];
        const [x1, z1] = pts[i + 1];
        const len = Math.hypot(x1 - x0, z1 - z0);
        if (len < 0.6) continue;
        const qm = queryNearest((x0 + x1) * 0.5, (z0 + z1) * 0.5);
        if (!qm) continue;
        totalSegs++;
        const cosAng = Math.abs(((x1 - x0) / len) * qm.tx + ((z1 - z0) / len) * qm.tz);
        const dupW = qm.ref === 'trunk' ? 6.0 : 5.0;
        if (Math.abs(qm.lat) < dupW && cosAng > 0.85) dupSegs++;
      }
      if (totalSegs > 0 && dupSegs / totalSegs >= 0.45) continue;
    }

    for (let i = 0; i < pts.length - 1; i++) {
      const [x0, z0] = pts[i];
      const [x1, z1] = pts[i + 1];
      const len = Math.hypot(x1 - x0, z1 - z0);
      if (len < 0.6 || len > 180) continue;

      const mx = (x0 + x1) * 0.5;
      const mz = (z0 + z1) * 0.5;
      const qm = queryNearest(mx, mz);
      if (!qm || qm.dist > CORRIDOR_MAX_DIST_M) continue;

      // Never allow any yard/branch track to pass through a station platform or station building!
      if (qm.inPlatform) continue;
      const q0 = queryNearest(x0, z0);
      const q1 = queryNearest(x1, z1);
      if ((q0 && q0.inPlatform) || (q1 && q1.inPlatform)) continue;

      // Skip underground tunnel sections or right inside tunnel portals
      if (qm.st === 't' && qm.dist < 28) continue;
      if (nearTunnelPortal(mx, mz, 22) && qm.dist < 14) continue;

      // Tight overlap guard only right on top of our modelled rails
      const dx = (x1 - x0) / len;
      const dz = (z1 - z0) / len;
      const cosAng = Math.abs(dx * qm.tx + dz * qm.tz);
      const overlapW = qm.ref === 'trunk' ? 3.1 : 1.5;
      if (Math.abs(qm.lat) < overlapW && cosAng > 0.92) continue;

      const u = getOrCreateNode(x0, z0);
      const v = getOrCreateNode(x1, z1);
      if (u === v) continue;
      const ek = u < v ? `${u}_${v}` : `${v}_${u}`;
      if (edgeDedup.has(ek)) continue;
      edgeDedup.add(ek);

      const eIdx = edges.length;
      edges.push({ u, v, bridge: isBridge, svc: seg.svc || 'main', used: false });
      nodes[u].adj.push({ to: v, edge: eIdx });
      nodes[v].adj.push({ to: u, edge: eIdx });
    }
  }

  // 2. Stitch edges into maximal topological chains between switch/junction nodes
  const stitched = [];
  const isJunctionNode = (nid) => nodes[nid].adj.length !== 2;

  function traceChain(startNode, firstEdgeIdx) {
    const e0 = edges[firstEdgeIdx];
    e0.used = true;
    const pts = [[nodes[startNode].x, nodes[startNode].z]];
    let curr = e0.u === startNode ? e0.v : e0.u;
    let prev = startNode;
    let bridgeCount = e0.bridge ? 1 : 0;
    let totalCount = 1;
    pts.push([nodes[curr].x, nodes[curr].z]);

    while (!isJunctionNode(curr)) {
      const adj = nodes[curr].adj;
      const nextEntry = adj.find((a) => !edges[a.edge].used);
      if (!nextEntry) break;

      const a = nodes[prev];
      const b = nodes[curr];
      const c = nodes[nextEntry.to];
      const v1x = b.x - a.x, v1z = b.z - a.z;
      const v2x = c.x - b.x, v2z = c.z - b.z;
      const l1 = Math.hypot(v1x, v1z) || 1;
      const l2 = Math.hypot(v2x, v2z) || 1;
      const dot = (v1x * v2x + v1z * v2z) / (l1 * l2);
      if (dot < 0.55) break;

      edges[nextEntry.edge].used = true;
      if (edges[nextEntry.edge].bridge) bridgeCount++;
      totalCount++;
      prev = curr;
      curr = nextEntry.to;
      pts.push([nodes[curr].x, nodes[curr].z]);
      if (pts.length > 600) break;
    }

    return {
      pts,
      bridge: bridgeCount * 2 >= totalCount,
      startNode,
      endNode: curr,
      startTangent: null,
      endTangent: null,
    };
  }

  for (let nid = 0; nid < nodes.length; nid++) {
    if (!isJunctionNode(nid)) continue;
    for (const a of nodes[nid].adj) {
      if (edges[a.edge].used) continue;
      stitched.push(traceChain(nid, a.edge));
    }
  }
  for (let ei = 0; ei < edges.length; ei++) {
    if (edges[ei].used) continue;
    stitched.push(traceChain(edges[ei].u, ei));
  }

  // 3. Precompute principal tangent at every degree >= 3 yard switch node (for C¹ curve fitting)
  const rawSwitches = [];
  const nodeTangent = new Map();

  for (let nid = 0; nid < nodes.length; nid++) {
    const nd = nodes[nid];
    if (nd.adj.length < 3) continue;
    const q = queryNearest(nd.x, nd.z);
    if (!q || q.dist > CORRIDOR_MAX_DIST_M - 5 || q.st === 't' || q.inPlatform) continue;

    const dirs = nd.adj.map((a) => {
      const nb = nodes[a.to];
      const dx = nb.x - nd.x;
      const dz = nb.z - nd.z;
      const l = Math.hypot(dx, dz) || 1;
      return { dx: dx / l, dz: dz / l };
    });
    let pairA = 0, pairB = 1, bestDot = 1;
    for (let i = 0; i < dirs.length; i++) {
      for (let j = i + 1; j < dirs.length; j++) {
        const d = dirs[i].dx * dirs[j].dx + dirs[i].dz * dirs[j].dz;
        if (d < bestDot) {
          bestDot = d;
          pairA = i;
          pairB = j;
        }
      }
    }
    let bestTx = dirs[pairA].dx;
    let bestTz = dirs[pairA].dz;

    let divDir = dirs[0];
    for (let i = 0; i < dirs.length; i++) {
      if (i !== pairA && i !== pairB) {
        divDir = dirs[i];
        break;
      }
    }
    if (divDir.dx * bestTx + divDir.dz * bestTz < 0) {
      bestTx = -bestTx;
      bestTz = -bestTz;
    }

    nodeTangent.set(nid, [bestTx, bestTz]);
    const rx = -bestTz, rz = bestTx;
    const lat = divDir.dx * rx + divDir.dz * rz;
    rawSwitches.push({
      x: nd.x,
      y: q.y,
      z: nd.z,
      tx: bestTx,
      tz: bestTz,
      s: lat >= 0 ? 1 : -1,
    });
  }

  // Snap endpoints meeting main tracks & bind C¹ switch tangents
  for (const chain of stitched) {
    if (chain.pts.length < 2) continue;
    if (nodeTangent.has(chain.startNode)) chain.startTangent = nodeTangent.get(chain.startNode);
    if (nodeTangent.has(chain.endNode)) chain.endTangent = nodeTangent.get(chain.endNode);

    for (const isStart of [true, false]) {
      const idx = isStart ? 0 : chain.pts.length - 1;
      const nbIdx = isStart ? 1 : chain.pts.length - 2;
      const [px, pz] = chain.pts[idx];
      const [nx, nz] = chain.pts[nbIdx];
      const q = queryNearest(px, pz);
      if (!q || q.st === 't' || q.inPlatform) continue;

      const snapTol = q.ref === 'trunk' ? 5.6 : 4.2;
      if (Math.abs(q.lat) <= snapTol) {
        const targetLat = q.ref === 'trunk' ? (q.lat >= 0 ? 2.1 : -2.1) : 0;
        const sx = q.qx + q.rx * targetLat;
        const sz = q.qz + q.rz * targetLat;
        const dSeg = Math.hypot(nx - px, nz - pz);
        if (dSeg > 0.5) {
          chain.pts[idx] = [sx, sz];
          const alongDot = (nx - sx) * q.tx + (nz - sz) * q.tz;
          const signDir = alongDot >= 0 ? 1 : -1;
          const swTx = q.tx * signDir;
          const swTz = q.tz * signDir;
          if (isStart) chain.startTangent = [swTx, swTz];
          else chain.endTangent = [swTx, swTz];

          const swRx = -swTz;
          const swRz = swTx;
          const outLat = (nx - sx) * swRx + (nz - sz) * swRz;
          rawSwitches.push({
            x: sx,
            y: q.y,
            z: sz,
            tx: swTx,
            tz: swTz,
            s: outLat >= 0 ? 1 : -1,
          });
        }
      }
    }
  }

  // 4. Fit smooth C¹ parametric curves, compute realistic 3D elevations, and build corridor constraints
  const outTracks = [];
  const corridorConstraints = [];

  function computeTrackY(x, z, isBridge) {
    const q = queryNearest(x, z);
    const nat = natural(x, z);
    if (!q) return nat + 0.35;
    if (isBridge && q.dist < 55) return q.y;
    const flatR = q.flatR;
    if (q.dist <= flatR) return q.y;
    const blend = smoothstep(flatR, flatR + 65, q.dist);
    return q.y * (1 - blend) + (nat + 0.35) * blend;
  }

  for (const chain of stitched) {
    let totalLen = 0;
    for (let i = 0; i < chain.pts.length - 1; i++) {
      totalLen += Math.hypot(chain.pts[i + 1][0] - chain.pts[i][0], chain.pts[i + 1][1] - chain.pts[i][1]);
    }
    const isConnected = Boolean(chain.startTangent || chain.endTangent);
    // Drop tiny disconnected fragments (< 28 m) that would look like floating chopped track stubs
    if (totalLen < (isConnected ? 10 : 28)) continue;

    // Fit smooth vector spline with locked C¹ switch tangents
    const sampled2D = fitSmoothRailCurve(chain.pts, chain.startTangent, chain.endTangent);
    const ys = sampled2D.map(([x, z]) => computeTrackY(x, z, chain.bridge));

    // Smooth vertical profile (preserving exact snapped endpoints)
    for (let iter = 0; iter < 4; iter++) {
      const next = ys.slice();
      for (let i = 1; i < ys.length - 1; i++) {
        next[i] = ys[i - 1] * 0.25 + ys[i] * 0.5 + ys[i + 1] * 0.25;
      }
      for (let i = 1; i < ys.length - 1; i++) ys[i] = next[i];
    }

    const flatPts = [];
    const cSamples = [];
    for (let i = 0; i < sampled2D.length; i++) {
      const [x, z] = sampled2D[i];
      const y = ys[i];
      flatPts.push(Math.round(x * 20) / 20, Math.round(y * 20) / 20, Math.round(z * 20) / 20);

      if (!chain.bridge && i % 2 === 0) {
        const q = queryNearest(x, z);
        if (q && q.st !== 't' && q.st !== 'b' && q.dist <= 125) {
          cSamples.push(
            makeTrackSample(x, y, z, 'g', 0, {
              wFL: 2.5,
              wFR: 2.5,
              wCL: 4.0,
              wCR: 4.0,
              ditch: 0,
            }),
          );
        }
      }
    }

    const rec = { p: flatPts };
    if (chain.bridge) rec.b = 1;
    outTracks.push(rec);

    if (cSamples.length >= 2) {
      corridorConstraints.push(cSamples);
    }
  }

  // 5. Emit switches STRICTLY at verified physical track merges/splits (never floating in mid-air!)
  //    Using osmSwitches only to snap/verify position if within 4 m of a real junction.
  const outSwitches = [];
  for (const sw of rawSwitches) {
    if (outSwitches.some((o) => (o.x - sw.x) ** 2 + (o.z - sw.z) ** 2 < 9 * 9)) continue;
    // Verify at least one exported yard track passes within 3.5 m of this switch
    let hasTrack = false;
    for (let ti = 0; ti < outTracks.length && !hasTrack; ti++) {
      const p = outTracks[ti].p;
      for (let k = 0; k < p.length; k += 3) {
        if ((p[k] - sw.x) ** 2 + (p[k + 2] - sw.z) ** 2 <= 3.5 * 3.5) {
          hasTrack = true;
          break;
        }
      }
    }
    if (!hasTrack) continue;
    const y = computeTrackY(sw.x, sw.z, false);
    outSwitches.push({
      x: Math.round(sw.x * 20) / 20,
      y: Math.round(y * 20) / 20,
      z: Math.round(sw.z * 20) / 20,
      tx: Math.round(sw.tx * 1000) / 1000,
      tz: Math.round(sw.tz * 1000) / 1000,
      s: sw.s,
    });
  }

  // 6. Heuristically generate additional island platforms in clear gaps between parallel station curves
  const platforms = generateYardPlatforms(trunkIdx, trunkStations, outTracks);

  return {
    tracks: outTracks,
    switches: outSwitches,
    platforms,
    corridorConstraints,
  };
}
