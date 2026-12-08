/**
 * Offline real-OSM detailed railway yard, siding, branch & switch extractor.
 *
 * Uses raw OpenFreeMap z=14 `transportation` (`class=rail`) polylines along both routes
 * (Line 171 Praha hl.n. – Beroun and Line 122 Praha-Smíchov – Praha-Řepy) to build:
 *   1. Continuous stitched 3D tracks for all parallel station tracks, yards, sidings,
 *      crossovers, and diverging branch lines within CORRIDOR_MAX_DIST_M of either route.
 *   2. Exact turnout/switch locations (both main-line junctions and degree >= 3 yard switches)
 *      with tangent direction and diverging side for 3D switch stands & lanterns.
 *   3. Conforming terrain constraint samples so `solveCorridor` grades flat station yards
 *      and smooth branch embankments/cuttings under every single real track.
 */

import { makeTrackSample } from './conform.mjs';

const CORRIDOR_MAX_DIST_M = 145;
const STITCH_SNAP_M = 1.6;
const RESAMPLE_STEP_M = 5.0;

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
      // Also keep station building footprint clear on major/regional stations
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

  return { query, flatYardRadiusAt, halfSp };
}

function smoothstep(edge0, edge1, x) {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

/** Resample a 2D polyline to uniform spacing so curves & height transitions are crisp. */
function resamplePolyline2D(pts, stepM) {
  if (pts.length < 2) return pts;
  const out = [pts[0]];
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
  if (Math.hypot(last[0] - prev[0], last[1] - prev[1]) > 0.5) {
    out.push(last);
  }
  return out;
}

/**
 * Build detailed real-OSM yard tracks, branch lines, switch locations, and corridor grading constraints.
 */
export function buildDetailedYardNetwork({
  rawRails,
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

  // 1. Collect all in-corridor non-tunnel rail sub-segments & snap endpoints into a graph
  const nodeMap = new Map();
  const nodes = []; // { x, z, deg, adj: [] }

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

  const edges = []; // { u, v, bridge, svc, used }
  const edgeDedup = new Set();

  for (const seg of rawRails) {
    if (seg.brunnel === 'tunnel') continue;
    const isBridge = seg.brunnel === 'bridge';
    const pts = seg.pts;
    if (!pts || pts.length < 2) continue;

    // Quick bbox/point corridor filter
    let anyNear = false;
    for (let i = 0; i < pts.length; i += Math.max(1, Math.floor(pts.length / 4))) {
      const q = queryNearest(pts[i][0], pts[i][1]);
      if (q && q.dist <= CORRIDOR_MAX_DIST_M + 20) {
        anyNear = true;
        break;
      }
    }
    if (!anyNear) continue;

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

      // Skip anything overlapping underground tunnel sections or right inside tunnel portals
      if (qm.st === 't' && qm.dist < 28) continue;
      if (nearTunnelPortal(mx, mz, 22) && qm.dist < 14) continue;

      // Check if this segment is directly duplicating our main modelled rails
      const dx = (x1 - x0) / len;
      const dz = (z1 - z0) / len;
      const cosAng = Math.abs(dx * qm.tx + dz * qm.tz);
      const overlapW = qm.ref === 'trunk' ? 3.2 : 1.5;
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

  // 2. Stitch edges into maximal smooth polylines stopping at junctions (deg != 2) or sharp corners
  const stitched = []; // { pts: [[x,z], ...], bridge: boolean }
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

      // Check turning angle so we never stitch across a sharp V-reversal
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

    return { pts, bridge: bridgeCount * 2 >= totalCount };
  }

  // First pass: start from all junction/endpoint nodes (deg !== 2)
  for (let nid = 0; nid < nodes.length; nid++) {
    if (!isJunctionNode(nid)) continue;
    for (const a of nodes[nid].adj) {
      if (edges[a.edge].used) continue;
      stitched.push(traceChain(nid, a.edge));
    }
  }
  // Second pass: any closed loops (all deg === 2)
  for (let ei = 0; ei < edges.length; ei++) {
    if (edges[ei].used) continue;
    stitched.push(traceChain(edges[ei].u, ei));
  }

  // 3. Snap endpoints that meet our main tracks to exact rail centerlines (-2.1 / +2.1 / 0)
  //    and record authentic main-line turnout switches!
  const rawSwitches = [];

  for (const chain of stitched) {
    if (chain.pts.length < 2) continue;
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
        // Only snap if the chain is actually diverging away from the rail (not a tiny stub)
        const dSeg = Math.hypot(nx - px, nz - pz);
        if (dSeg > 0.5) {
          chain.pts[idx] = [sx, sz];
          // Orient turnout (tx, tz) strictly in the diverging direction (from blades toward frog)
          const alongDot = (nx - sx) * q.tx + (nz - sz) * q.tz;
          const signDir = alongDot >= 0 ? 1 : -1;
          const swTx = q.tx * signDir;
          const swTz = q.tz * signDir;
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

  // Also record degree >= 3 yard switches from the stitched OSM graph
  for (let nid = 0; nid < nodes.length; nid++) {
    const nd = nodes[nid];
    if (nd.adj.length < 3) continue;
    const q = queryNearest(nd.x, nd.z);
    if (!q || q.dist > CORRIDOR_MAX_DIST_M - 5 || q.st === 't' || q.inPlatform) continue;

    // Pick principal through-axis from the two most-collinear incident edges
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

    // Find the diverging branch edge (not pairA/pairB) and ensure (bestTx, bestTz) points INTO the fork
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

    const rx = -bestTz, rz = bestTx;
    const lat = divDir.dx * rx + divDir.dz * rz;
    rawSwitches.push({
      x: nd.x,
      y: q.y, // refined below
      z: nd.z,
      tx: bestTx,
      tz: bestTz,
      s: lat >= 0 ? 1 : -1,
    });
  }

  // 4. Resample chains, compute smooth realistic 3D elevations, and build corridor constraints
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
    // Compute total chain length & drop tiny noise fragments (< 9 m)
    let totalLen = 0;
    for (let i = 0; i < chain.pts.length - 1; i++) {
      totalLen += Math.hypot(chain.pts[i + 1][0] - chain.pts[i][0], chain.pts[i + 1][1] - chain.pts[i][1]);
    }
    if (totalLen < 9) continue;

    const sampled2D = resamplePolyline2D(chain.pts, RESAMPLE_STEP_M);
    const ys = sampled2D.map(([x, z]) => computeTrackY(x, z, chain.bridge));

    // Smooth vertical profile slightly (preserving exact endpoints snapped to main tracks)
    for (let iter = 0; iter < 3; iter++) {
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

      // Add corridor grading constraint for ground yard tracks & nearby branches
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

  // 5. Deduplicate switches (min 9 m apart) and set accurate elevation
  const outSwitches = [];
  for (const sw of rawSwitches) {
    if (outSwitches.some((o) => (o.x - sw.x) ** 2 + (o.z - sw.z) ** 2 < 9 * 9)) continue;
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

  return {
    tracks: outTracks,
    switches: outSwitches,
    corridorConstraints,
  };
}
