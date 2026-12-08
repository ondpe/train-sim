/**
 * Unified OSM Railway Graph loader & train-valid pathfinder (from osmium OPL).
 *
 * Single source of truth for the entire railway world:
 *   - Reads exact unquantized OSM nodes (`node.id`, lon/lat, `railway=switch`, `railway=buffer_stop`),
 *     exact `railway=rail` ways with shared `node.id` connectivity (zero tile seams, zero false
 *     grade-separated intersections), and real `railway=platform` geometries.
 *   - Runs angle-constrained (no sharp reversal) Dijkstra directly on the real OSM node graph
 *     to trace exact driving routes (e.g., Line 171 Praha hl.n. – Beroun, Line 122 Semmering).
 *   - Every non-route rail edge in the corridor is identified purely by topological edge ID
 *     (never by fragile distance-guessing), guaranteeing:
 *       * ZERO duplicate parallel tracks,
 *       * ZERO chopped/disconnected stubs,
 *       * ZERO floating switches (every switch sits on a real shared degree >= 3 OSM node).
 */

import fs from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

/** Parse osmium OPL tag string `k1=v1,k2=v2` with %xx% decoding */
function parseOplTags(tagStr) {
  const tags = {};
  if (!tagStr) return tags;
  const parts = tagStr.split(',');
  for (let i = 0; i < parts.length; i++) {
    const eq = parts[i].indexOf('=');
    if (eq <= 0) continue;
    const k = parts[i].slice(0, eq);
    const v = parts[i].slice(eq + 1).replace(/%([0-9a-fA-F]+)%/g, (_, hex) => {
      try {
        return String.fromCodePoint(parseInt(hex, 16));
      } catch {
        return ' ';
      }
    });
    tags[k] = v;
  }
  return tags;
}

/**
 * Ensure OPL corridor extract exists from repo-stored `data/osm/cz-railways.osm.pbf`
 * and parse all railway nodes, rail ways, and platforms into local XZ coordinates.
 */
export async function loadOsmRailGraph({
  czPbfPath = path.resolve('data/osm/cz-railways.osm.pbf'),
  oplPath = path.resolve('.cache/osm/praha-beroun-rail.opl'),
  bbox = '14.04,49.90,14.50,50.11',
  latLonToXZ,
}) {
  let oplExists = false;
  try {
    await fs.access(oplPath);
    oplExists = true;
  } catch {
    oplExists = false;
  }

  if (!oplExists) {
    await fs.mkdir(path.dirname(oplPath), { recursive: true });
    const tmpPbf = oplPath.replace(/\.opl$/, '.osm.pbf');
    execFileSync('osmium', ['extract', '-b', bbox, czPbfPath, '-o', tmpPbf, '--overwrite']);
    execFileSync('osmium', ['cat', tmpPbf, '-f', 'opl', '-o', oplPath, '--overwrite']);
  }

  const text = await fs.readFile(oplPath, 'utf8');
  const lines = text.split('\n');

  /** @type {Map<string, { id: string, x: number, z: number, isSwitch: boolean, isBufferStop: boolean, adj: Array<{ to: string, edgeId: number }> }>} */
  const nodes = new Map();
  /** @type {Array<{ id: number, wayId: string, u: string, v: string, len: number, brunnel: string, svc: string, maxspeed: number, electrified: boolean, tx: number, tz: number }>} */
  const edges = [];
  /** @type {Array<{ wayId: string, pts: Array<[number, number]>, isArea: boolean, ref: string, name: string }>} */
  const platforms = [];

  for (let li = 0; li < lines.length; li++) {
    const line = lines[li];
    if (!line) continue;
    const ch = line[0];

    if (ch === 'n') {
      // n<id> v... T<tags> x<lon> y<lat>
      const sp1 = line.indexOf(' ');
      const id = line.slice(1, sp1);
      const xIdx = line.lastIndexOf(' x');
      const yIdx = line.lastIndexOf(' y');
      if (xIdx < 0 || yIdx < 0) continue;
      const lon = parseFloat(line.slice(xIdx + 2, yIdx));
      const lat = parseFloat(line.slice(yIdx + 2));
      if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;

      const tIdx = line.indexOf(' T');
      let isSwitch = false;
      let isBufferStop = false;
      if (tIdx > 0 && tIdx < xIdx) {
        const tagStr = line.slice(tIdx + 2, xIdx);
        if (tagStr.includes('railway=switch')) isSwitch = true;
        if (tagStr.includes('railway=buffer_stop')) isBufferStop = true;
      }

      const [x, z] = latLonToXZ(lat, lon);
      nodes.set(id, { id, x, z, isSwitch, isBufferStop, nearPlatform: false, adj: [] });
    } else if (ch === 'w') {
      // w<id> v... T<tags> Nn1,n2,...
      const sp1 = line.indexOf(' ');
      const wayId = line.slice(1, sp1);
      const tIdx = line.indexOf(' T');
      const nIdx = line.indexOf(' N');
      if (tIdx < 0 || nIdx < 0) continue;
      const tags = parseOplTags(line.slice(tIdx + 2, nIdx));
      const railTag = tags.railway;
      if (railTag !== 'rail' && railTag !== 'platform') continue;

      const rawNodeIds = line.slice(nIdx + 2).split(',');
      const nodeIds = [];
      for (let i = 0; i < rawNodeIds.length; i++) {
        const nid = rawNodeIds[i].startsWith('n') ? rawNodeIds[i].slice(1) : rawNodeIds[i];
        if (nodes.has(nid)) nodeIds.push(nid);
      }
      if (nodeIds.length < 2) continue;

      if (railTag === 'platform') {
        const pts = nodeIds.map((nid) => {
          const nd = nodes.get(nid);
          return [nd.x, nd.z];
        });
        const isArea = nodeIds.length >= 4 && nodeIds[0] === nodeIds[nodeIds.length - 1];
        platforms.push({
          wayId,
          pts,
          isArea,
          ref: tags.ref || '',
          name: tags.name || '',
        });
        continue;
      }

      // Skip non-standard gauge / abandoned / proposed / miniature if any slipped through
      if (tags.gauge && tags.gauge !== '1435') continue;
      const isTunnel = tags.tunnel === 'yes' || tags.tunnel === 'building_passage';
      const isBridge = tags.bridge === 'yes' || tags.bridge === 'viaduct' || tags.bridge === 'trestle';
      const brunnel = isTunnel ? 'tunnel' : isBridge ? 'bridge' : 'ground';
      const svc = tags.service || 'main';
      const maxspeed = parseInt(tags.maxspeed || '0', 10) || 0;
      const electrified = tags.electrified === 'contact_line' || tags.electrified === 'yes';

      for (let i = 0; i < nodeIds.length - 1; i++) {
        const u = nodeIds[i];
        const v = nodeIds[i + 1];
        if (u === v) continue;
        const nu = nodes.get(u);
        const nv = nodes.get(v);
        const dx = nv.x - nu.x;
        const dz = nv.z - nu.z;
        const len = Math.hypot(dx, dz);
        if (len < 0.05) continue;

        const edgeId = edges.length;
        edges.push({
          id: edgeId,
          wayId,
          u,
          v,
          len,
          brunnel,
          svc,
          maxspeed,
          electrified,
          tx: dx / len,
          tz: dz / len,
        });
        nu.adj.push({ to: v, edgeId });
        nv.adj.push({ to: u, edgeId });
      }
    }
  }

  // Mark every rail node adjacent to a real OSM railway=platform (<= 5.8 m) so station routing
  // always selects an actual platform track rather than a middle freight/passing track!
  const PLAT_CELL = 40;
  const platGrid = new Map();
  for (let pi = 0; pi < platforms.length; pi++) {
    const pts = platforms[pi].pts;
    for (let i = 0; i < pts.length - 1; i++) {
      const [ax, az] = pts[i];
      const [bx, bz] = pts[i + 1];
      const minX = Math.min(ax, bx) - 7;
      const maxX = Math.max(ax, bx) + 7;
      const minZ = Math.min(az, bz) - 7;
      const maxZ = Math.max(az, bz) + 7;
      for (let gx = Math.floor(minX / PLAT_CELL); gx <= Math.floor(maxX / PLAT_CELL); gx++) {
        for (let gz = Math.floor(minZ / PLAT_CELL); gz <= Math.floor(maxZ / PLAT_CELL); gz++) {
          const k = gx * 100003 + gz;
          let arr = platGrid.get(k);
          if (!arr) {
            arr = [];
            platGrid.set(k, arr);
          }
          arr.push([ax, az, bx, bz]);
        }
      }
    }
  }
  const PLAT_R2 = 5.8 * 5.8;
  for (const nd of nodes.values()) {
    if (nd.adj.length === 0) continue;
    const segs = platGrid.get(Math.floor(nd.x / PLAT_CELL) * 100003 + Math.floor(nd.z / PLAT_CELL));
    if (!segs) continue;
    for (let i = 0; i < segs.length; i++) {
      const [ax, az, bx, bz] = segs[i];
      const vx = bx - ax, vz = bz - az;
      const l2 = vx * vx + vz * vz || 1;
      let t = ((nd.x - ax) * vx + (nd.z - az) * vz) / l2;
      if (t < 0) t = 0;
      else if (t > 1) t = 1;
      const dx = nd.x - (ax + t * vx);
      const dz = nd.z - (az + t * vz);
      if (dx * dx + dz * dz <= PLAT_R2) {
        nd.nearPlatform = true;
        break;
      }
    }
  }

  return { nodes, edges, platforms };
}

/**
 * Min-heap for fast angle-constrained Dijkstra on the real OSM node graph.
 */
class MinHeap {
  constructor() {
    this.a = [];
  }
  push(item) {
    const a = this.a;
    a.push(item);
    let i = a.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (a[p].cost <= a[i].cost) break;
      const tmp = a[p];
      a[p] = a[i];
      a[i] = tmp;
      i = p;
    }
  }
  pop() {
    const a = this.a;
    if (a.length === 0) return null;
    const top = a[0];
    const last = a.pop();
    if (a.length > 0) {
      a[0] = last;
      let i = 0;
      const n = a.length;
      while (true) {
        let l = (i << 1) + 1;
        let r = l + 1;
        let sm = i;
        if (l < n && a[l].cost < a[sm].cost) sm = l;
        if (r < n && a[r].cost < a[sm].cost) sm = r;
        if (sm === i) break;
        const tmp = a[i];
        a[i] = a[sm];
        a[sm] = tmp;
        i = sm;
      }
    }
    return top;
  }
  get size() {
    return this.a.length;
  }
}

/**
 * Angle-constrained (train-valid, no switch reversals!) Dijkstra from one or more start states
 * to ANY node in `goalSet` (all tracks passing through the next station/waypoint).
 */
function findLegOnGraph(graph, startNodes, goalSet, initDir = null) {
  const { nodes, edges } = graph;
  const dist = new Map();
  const prev = new Map();
  const heap = new MinHeap();

  for (const sNid of startNodes) {
    const startKey = `${sNid}:-1`;
    dist.set(startKey, 0);
    heap.push({
      key: startKey,
      nid: sNid,
      inEdge: -1,
      dirX: initDir ? initDir[0] : 0,
      dirZ: initDir ? initDir[1] : 0,
      cost: 0,
    });
  }

  let goalKey = null;
  let expanded = 0;

  while (heap.size > 0 && expanded < 250000) {
    const cur = heap.pop();
    if (cur.cost > (dist.get(cur.key) ?? Infinity)) continue;
    expanded++;

    if (goalSet.has(cur.nid) && cur.inEdge !== -1) {
      goalKey = cur.key;
      break;
    }

    const nd = nodes.get(cur.nid);
    if (!nd) continue;

    for (let i = 0; i < nd.adj.length; i++) {
      const { to, edgeId } = nd.adj[i];
      if (edgeId === cur.inEdge) continue;
      const e = edges[edgeId];
      const nextNd = nodes.get(to);
      const dx = nextNd.x - nd.x;
      const dz = nextNd.z - nd.z;
      const l = e.len || 1;
      const ux = dx / l;
      const uz = dz / l;

      // Enforce train-valid forward movement (forbid acute V-reversals at switches!)
      if (cur.inEdge !== -1 || initDir) {
        const dot = cur.dirX * ux + cur.dirZ * uz;
        if (dot < 0.35) continue;
      }

      // Strongly prefer main running tracks over sidings/yards, slight turn penalty for smooth routing
      let weight = e.len;
      if (e.svc === 'yard' || e.svc === 'siding' || e.svc === 'spur') weight *= 2.8;
      else if (e.svc === 'crossover') weight *= 1.6;
      if (cur.inEdge !== -1) {
        const dot = cur.dirX * ux + cur.dirZ * uz;
        weight += (1 - dot) * 45;
      }

      const nextCost = cur.cost + weight;
      const nextKey = `${to}:${edgeId}`;
      if (nextCost < (dist.get(nextKey) ?? Infinity)) {
        dist.set(nextKey, nextCost);
        prev.set(nextKey, { prevKey: cur.key, edgeId, nid: to });
        heap.push({ key: nextKey, nid: to, inEdge: edgeId, dirX: ux, dirZ: uz, cost: nextCost });
      }
    }
  }

  if (!goalKey) return null;

  const legNodes = [];
  const legEdges = [];
  let k = goalKey;
  while (prev.has(k)) {
    const rec = prev.get(k);
    legNodes.push(rec.nid);
    legEdges.push(rec.edgeId);
    k = rec.prevKey;
  }
  const startId = k.slice(0, k.indexOf(':'));
  legNodes.push(startId);
  legNodes.reverse();
  legEdges.reverse();
  return { nodeIds: legNodes, edgeIds: legEdges };
}

/**
 * Find all platform-adjacent main-line (or fallback main/any) OSM nodes within `radiusM` of a waypoint (x, z).
 */
function findStationNodeSet(graph, x, z, radiusM = 95) {
  const platMainSet = new Set();
  const platAnySet = new Set();
  const mainSet = new Set();
  const anySet = new Set();
  for (const nd of graph.nodes.values()) {
    if (nd.adj.length === 0) continue;
    const d = Math.hypot(nd.x - x, nd.z - z);
    if (d > radiusM) continue;
    anySet.add(nd.id);
    const isMain = nd.adj.some((a) => graph.edges[a.edgeId].svc === 'main');
    if (isMain) mainSet.add(nd.id);
    if (nd.nearPlatform) {
      platAnySet.add(nd.id);
      if (isMain) platMainSet.add(nd.id);
    }
  }
  if (platMainSet.size > 0) return platMainSet;
  if (platAnySet.size > 0) return platAnySet;
  if (mainSet.size > 0) return mainSet;
  if (anySet.size > 0) return anySet;
  // Widen search if waypoint is slightly off-track
  let bestId = null;
  let bestD = Infinity;
  for (const nd of graph.nodes.values()) {
    if (nd.adj.length === 0) continue;
    const d = Math.hypot(nd.x - x, nd.z - z);
    if (d < bestD) {
      bestD = d;
      bestId = nd.id;
    }
  }
  return bestId ? new Set([bestId]) : new Set();
}

/**
 * Trace a complete train-valid route through ordered waypoints directly on the unified OSM graph.
 * Each waypoint expands to all platform-adjacent tracks in that station so the train always stops
 * directly alongside a platform without artificial switchbacks or detours!
 * Returns { nodeIds, edgeIds, totalLenM }.
 */
export function traceRouteOnOsmGraph(graph, waypointsXZ) {
  const wpSets = waypointsXZ.map(([x, z], idx) => {
    const s = findStationNodeSet(graph, x, z, idx === 0 || idx === waypointsXZ.length - 1 ? 65 : 110);
    if (s.size === 0) throw new Error(`No OSM rail node near waypoint #${idx} (${x.toFixed(0)}, ${z.toFixed(0)})`);
    return s;
  });

  // First leg can start from any platform track at waypoint 0
  let curStart = [...wpSets[0]];
  const allNodes = [];
  const allEdges = [];
  let initDir = null;

  for (let i = 0; i < wpSets.length - 1; i++) {
    const goalSet = wpSets[i + 1];
    const [ax, az] = waypointsXZ[i];
    const [bx, bz] = waypointsXZ[i + 1];
    const airDist = Math.hypot(bx - ax, bz - az);

    let leg = findLegOnGraph(graph, curStart, goalSet, initDir);
    if (!leg) {
      leg = findLegOnGraph(graph, curStart, goalSet, null);
    }
    // If staying locked on one arrived station track forces a huge detour (> 2.5x air distance + 1.5 km),
    // allow routing from the parallel track at the same station that has the direct diverging turnout!
    if (leg) {
      let legLen = 0;
      for (const eid of leg.edgeIds) legLen += graph.edges[eid].len;
      if (legLen > airDist * 2.5 + 1500 && wpSets[i].size > 1) {
        const directLeg = findLegOnGraph(graph, [...wpSets[i]], goalSet, initDir) || findLegOnGraph(graph, [...wpSets[i]], goalSet, null);
        if (directLeg) {
          let dLen = 0;
          for (const eid of directLeg.edgeIds) dLen += graph.edges[eid].len;
          if (dLen < legLen * 0.6) leg = directLeg;
        }
      }
    }
    if (!leg) {
      throw new Error(`No train-valid OSM rail path between waypoint #${i} and #${i + 1}`);
    }
    if (allNodes.length === 0) {
      for (const nid of leg.nodeIds) allNodes.push(nid);
    } else {
      for (let k = 1; k < leg.nodeIds.length; k++) allNodes.push(leg.nodeIds[k]);
    }
    for (const eid of leg.edgeIds) allEdges.push(eid);

    curStart = [allNodes[allNodes.length - 1]];
    const nPrev = graph.nodes.get(allNodes[allNodes.length - 2]);
    const nLast = graph.nodes.get(allNodes[allNodes.length - 1]);
    const l = Math.hypot(nLast.x - nPrev.x, nLast.z - nPrev.z) || 1;
    initDir = [(nLast.x - nPrev.x) / l, (nLast.z - nPrev.z) / l];
  }

  let totalLenM = 0;
  for (const eid of allEdges) totalLenM += graph.edges[eid].len;

  return { nodeIds: allNodes, edgeIds: allEdges, totalLenM };
}

/**
 * Fit a smooth BVE-style cubic railway curve to a single chain between two locked endpoints
 * (switches/terminals):
 *  - Gently fairs interior OSM polygon vertices (removes chord kinks without shifting parallel
 *    tracks apart, because EVERY parallel track in the unified graph runs the identical fairing!)
 *  - Evaluates a C¹ cubic Catmull-Rom spline with curvature-adaptive sampling (4 m in curves,
 *    12 m on straights) while keeping endpoints locked at 0.000 m so all switches meet exactly.
 */
function smoothRailChain2D(rawPts, curveStepM = 4.0, straightStepM = 12.0) {
  if (rawPts.length < 2) return rawPts;
  if (rawPts.length === 2) {
    const [ax, az] = rawPts[0];
    const [bx, bz] = rawPts[1];
    const len = Math.hypot(bx - ax, bz - az);
    if (len <= straightStepM) return [rawPts[0], rawPts[1]];
    const sub = Math.ceil(len / straightStepM);
    const out = [rawPts[0]];
    for (let k = 1; k <= sub; k++) {
      const t = k / sub;
      out.push([ax + (bx - ax) * t, az + (bz - az) * t]);
    }
    return out;
  }

  // 1. Subdivide very long straight segments (> 22 m) before fairing so gentle curves stay faithful
  let pts = [[rawPts[0][0], rawPts[0][1]]];
  for (let i = 0; i < rawPts.length - 1; i++) {
    const [ax, az] = rawPts[i];
    const [bx, bz] = rawPts[i + 1];
    const len = Math.hypot(bx - ax, bz - az);
    if (len < 0.15) continue;
    const sub = len > 22 ? Math.ceil(len / 16) : 1;
    for (let k = 1; k <= sub; k++) {
      const t = k / sub;
      pts.push([ax + (bx - ax) * t, az + (bz - az) * t]);
    }
  }
  if (pts.length < 3) return pts;

  // 2. Mild curvature fairing (3 passes, locked endpoints) — smooths polygonal OSM chords into true arcs
  for (let iter = 0; iter < 3; iter++) {
    const next = pts.map((p) => [p[0], p[1]]);
    for (let i = 1; i < pts.length - 1; i++) {
      next[i][0] = pts[i - 1][0] * 0.2 + pts[i][0] * 0.6 + pts[i + 1][0] * 0.2;
      next[i][1] = pts[i - 1][1] * 0.2 + pts[i][1] * 0.6 + pts[i + 1][1] * 0.2;
    }
    pts = next;
  }

  // 3. Curvature-adaptive Catmull-Rom evaluation (4 m in curves, 12 m on straights)
  const out = [[pts[0][0], pts[0][1]]];
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[Math.max(0, i - 1)];
    const p1 = pts[i];
    const p2 = pts[i + 1];
    const p3 = pts[Math.min(pts.length - 1, i + 2)];
    const segLen = Math.hypot(p2[0] - p1[0], p2[1] - p1[1]);
    if (segLen < 0.15) continue;

    const v1x = p1[0] - p0[0], v1z = p1[1] - p0[1];
    const v2x = p2[0] - p1[0], v2z = p2[1] - p1[1];
    const v3x = p3[0] - p2[0], v3z = p3[1] - p2[1];
    const l1 = Math.hypot(v1x, v1z) || 1;
    const l2 = Math.hypot(v2x, v2z) || 1;
    const l3 = Math.hypot(v3x, v3z) || 1;
    const cosA = (v1x * v2x + v1z * v2z) / (l1 * l2);
    const cosB = (v2x * v3x + v2z * v3z) / (l2 * l3);
    const isCurved = cosA < 0.9992 || cosB < 0.9992;
    const step = isCurved ? curveStepM : straightStepM;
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
 * Convert an OSM node path into smooth BVE-style cubic curves split cleanly at every switch/structure
 * boundary (so switches stay locked at 0.000 m and parallel tracks curve in perfect harmony!).
 */
export function osmPathToExactTrackPoints(graph, nodeIds, edgeIds, maxStepM = 12) {
  const out = [];
  let s = 0;

  // Split path at switch nodes (deg >= 3) or structure transitions (bridge/tunnel) so each span fairs smoothly
  let spanStart = 0;
  for (let i = 1; i < nodeIds.length; i++) {
    const nd = graph.nodes.get(nodeIds[i]);
    const isLast = i === nodeIds.length - 1;
    const prevE = graph.edges[edgeIds[i - 1]];
    const nextE = i < edgeIds.length ? graph.edges[edgeIds[i]] : null;
    const structChange = nextE && prevE.brunnel !== nextE.brunnel;
    const isSwitch = nd.adj.length >= 3 || nd.isSwitch;

    if (isLast || structChange || isSwitch) {
      const segStructure = prevE.brunnel === 'tunnel' ? 'tunnel' : prevE.brunnel === 'bridge' ? 'bridge' : 'ground';
      const rawSpan = [];
      for (let k = spanStart; k <= i; k++) {
        const n = graph.nodes.get(nodeIds[k]);
        rawSpan.push([n.x, n.z]);
      }
      const smoothed = smoothRailChain2D(rawSpan, 4.0, maxStepM);
      for (let k = 0; k < smoothed.length; k++) {
        if (k === 0 && out.length > 0) continue;
        const [x, z] = smoothed[k];
        if (out.length > 0) {
          const prev = out[out.length - 1];
          const d = Math.hypot(x - prev.x, z - prev.z);
          if (d < 0.2) continue;
          s += d;
        }
        out.push({ x, z, s, structure: segStructure, maxSpeedKmh: 100 });
      }
      spanStart = i;
    }
  }
  return out;
}

function smoothstep(edge0, edge1, x) {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

/** Build fast spatial segment index for a reference driving route (trunk or branch). */
function buildRefRouteIndex(refPts, stations) {
  const segs = [];
  for (let i = 0; i < refPts.length - 1; i++) {
    const a = refPts[i];
    const b = refPts[i + 1];
    const vx = b.x - a.x;
    const vz = b.z - a.z;
    const l2 = vx * vx + vz * vz;
    if (l2 < 1e-4) continue;
    const len = Math.sqrt(l2);
    segs.push({ a, b, vx, vz, l2, len, tx: vx / len, tz: vz / len, rx: -vz / len, rz: vx / len });
  }

  const CELL = 80;
  const grid = new Map();
  const R = 180;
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

  const yardZones = [];
  for (const st of stations) {
    if (st.id === 'praha_hln') yardZones.push([0, 500, 130]);
    else if (st.tier === 'major') yardZones.push([st.s - 450, st.s + 450, 100]);
    else if (st.tier === 'station') yardZones.push([st.s - 280, st.s + 280, 58]);
  }

  function flatRadiusAt(s) {
    let r = 24;
    for (const [s0, s1, rad] of yardZones) {
      if (s >= s0 && s <= s1 && rad > r) r = rad;
    }
    return r;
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
        const st = t < 0.5 ? sg.a.st : sg.b.st;
        best = { dist: Math.sqrt(d2), s, y, st, tx: sg.tx, tz: sg.tz, flatR: flatRadiusAt(s) };
      }
    }
    return best;
  }

  return { query };
}

/**
 * Extract the ENTIRE corridor railway network from the single unified OSM graph:
 *   - Every non-route edge within CORRIDOR_DIST_M is included purely by topological edgeId
 *     (`!routeEdgeSet.has(e.id)`) — ZERO duplicate parallel tracks, ZERO chopped stubs!
 *   - Every switch sits on a real shared degree >= 3 OSM node where rendered tracks physically meet.
 *   - Real OSM `railway=platform` geometries near stations are converted into oriented 3D platforms.
 */
export function buildUnifiedGraphWorld({
  graph,
  routeEdgeSet,
  trunkPts,
  branchPts,
  trunkStations,
  branchStations,
  natural,
  nearTunnelPortal,
  makeTrackSample,
}) {
  const CORRIDOR_DIST_M = 145;
  const trunkIdx = buildRefRouteIndex(trunkPts, trunkStations);
  const branchIdx = buildRefRouteIndex(branchPts, branchStations);

  function queryNearest(x, z) {
    const t = trunkIdx.query(x, z);
    const b = branchIdx.query(x, z);
    if (!t) return b;
    if (!b) return t;
    return t.dist <= b.dist ? t : b;
  }

  function computeY(x, z, isBridge) {
    const q = queryNearest(x, z);
    const nat = natural(x, z);
    if (!q) return nat + 0.35;
    if (isBridge && q.dist < 60) return q.y;
    if (q.dist <= q.flatR) return q.y;
    const blend = smoothstep(q.flatR, q.flatR + 65, q.dist);
    return q.y * (1 - blend) + (nat + 0.35) * blend;
  }

  // 1. Select all active non-route, non-tunnel edges in the corridor purely by topological edgeId
  const activeEdgeIds = new Set();
  for (let i = 0; i < graph.edges.length; i++) {
    const e = graph.edges[i];
    if (routeEdgeSet.has(e.id)) continue;
    if (e.brunnel === 'tunnel') continue;
    const nu = graph.nodes.get(e.u);
    const nv = graph.nodes.get(e.v);
    const mx = (nu.x + nv.x) * 0.5;
    const mz = (nu.z + nv.z) * 0.5;
    const q = queryNearest(mx, mz);
    if (!q || q.dist > CORRIDOR_DIST_M) continue;
    // Skip surface tracks directly above underground tunnel portals
    if (q.st === 't' && q.dist < 24) continue;
    if (nearTunnelPortal(mx, mz, 18) && q.dist < 12) continue;
    activeEdgeIds.add(e.id);
  }

  // Build local adjacency restricted to active non-route edges, while knowing total rendered degree
  // (activeEdgeIds ∪ routeEdgeSet) so chains split cleanly at EVERY real switch!
  const activeAdj = new Map();
  const totalRenderedDeg = new Map();
  const addDeg = (nid) => totalRenderedDeg.set(nid, (totalRenderedDeg.get(nid) || 0) + 1);

  for (const eid of routeEdgeSet) {
    const e = graph.edges[eid];
    if (e.brunnel === 'tunnel') continue;
    addDeg(e.u);
    addDeg(e.v);
  }
  for (const eid of activeEdgeIds) {
    const e = graph.edges[eid];
    addDeg(e.u);
    addDeg(e.v);
    if (!activeAdj.has(e.u)) activeAdj.set(e.u, []);
    if (!activeAdj.has(e.v)) activeAdj.set(e.v, []);
    activeAdj.get(e.u).push({ to: e.v, edgeId: eid });
    activeAdj.get(e.v).push({ to: e.u, edgeId: eid });
  }

  // 2. Stitch active edges into maximal smooth topological chains between junction/endpoint nodes
  const used = new Set();
  const isBreakNode = (nid) => (totalRenderedDeg.get(nid) || 0) !== 2 || (activeAdj.get(nid)?.length || 0) !== 2;

  function traceChain(startNid, firstEdgeId) {
    used.add(firstEdgeId);
    const e0 = graph.edges[firstEdgeId];
    const nodeIds = [startNid];
    let curr = e0.u === startNid ? e0.v : e0.u;
    let prev = startNid;
    let bridgeCount = e0.brunnel === 'bridge' ? 1 : 0;
    let elecCount = e0.electrified ? 1 : 0;
    let totalCount = 1;
    nodeIds.push(curr);

    while (!isBreakNode(curr)) {
      const list = activeAdj.get(curr) || [];
      const next = list.find((a) => !used.has(a.edgeId));
      if (!next) break;
      const a = graph.nodes.get(prev);
      const b = graph.nodes.get(curr);
      const c = graph.nodes.get(next.to);
      const v1x = b.x - a.x, v1z = b.z - a.z;
      const v2x = c.x - b.x, v2z = c.z - b.z;
      const dot = (v1x * v2x + v1z * v2z) / ((Math.hypot(v1x, v1z) || 1) * (Math.hypot(v2x, v2z) || 1));
      if (dot < 0.5) break;
      used.add(next.edgeId);
      if (graph.edges[next.edgeId].brunnel === 'bridge') bridgeCount++;
      if (graph.edges[next.edgeId].electrified) elecCount++;
      totalCount++;
      prev = curr;
      curr = next.to;
      nodeIds.push(curr);
      if (nodeIds.length > 800) break;
    }

    return {
      nodeIds,
      bridge: bridgeCount * 2 >= totalCount,
      electrified: elecCount * 2 >= totalCount,
    };
  }

  const chains = [];
  for (const [nid, list] of activeAdj.entries()) {
    if (!isBreakNode(nid)) continue;
    for (const a of list) {
      if (used.has(a.edgeId)) continue;
      chains.push(traceChain(nid, a.edgeId));
    }
  }
  for (const eid of activeEdgeIds) {
    if (used.has(eid)) continue;
    chains.push(traceChain(graph.edges[eid].u, eid));
  }

  // 3. Emit smooth BVE-style cubic curves & corridor terrain grading constraints (identical fairing to driving routes!)
  const outTracks = [];
  const corridorConstraints = [];

  for (const ch of chains) {
    const rawPts = ch.nodeIds.map((nid) => {
      const nd = graph.nodes.get(nid);
      return [nd.x, nd.z];
    });
    let totalLen = 0;
    for (let i = 0; i < rawPts.length - 1; i++) {
      totalLen += Math.hypot(rawPts[i + 1][0] - rawPts[i][0], rawPts[i + 1][1] - rawPts[i][1]);
    }
    if (totalLen < 2.5) continue;

    // Identical smooth cubic curve fairing (4 m curves, 10 m straights) keeping endpoints locked at 0.000 m!
    const pts = smoothRailChain2D(rawPts, 4.0, 10.0);

    const ys = pts.map(([x, z]) => computeY(x, z, ch.bridge));
    for (let iter = 0; iter < 3; iter++) {
      const next = ys.slice();
      for (let i = 1; i < ys.length - 1; i++) {
        next[i] = ys[i - 1] * 0.25 + ys[i] * 0.5 + ys[i + 1] * 0.25;
      }
      for (let i = 1; i < ys.length - 1; i++) ys[i] = next[i];
    }

    const flatPts = [];
    const cSamples = [];
    for (let i = 0; i < pts.length; i++) {
      const [x, z] = pts[i];
      const y = ys[i];
      flatPts.push(Math.round(x * 20) / 20, Math.round(y * 20) / 20, Math.round(z * 20) / 20);

      if (!ch.bridge && i % 2 === 0) {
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
    if (ch.bridge) rec.b = 1;
    if (ch.electrified) rec.e = 1;
    outTracks.push(rec);
    if (cSamples.length >= 2) corridorConstraints.push(cSamples);
  }

  // 4. Emit 3D switches EXCLUSIVELY at real shared OSM nodes with >= 3 rendered incident edges!
  const outSwitches = [];
  for (const [nid, deg] of totalRenderedDeg.entries()) {
    if (deg < 3) continue;
    const nd = graph.nodes.get(nid);
    const q = queryNearest(nd.x, nd.z);
    if (!q || q.dist > CORRIDOR_DIST_M - 4 || q.st === 't') continue;
    if (nearTunnelPortal(nd.x, nd.z, 22)) continue;
    if (outSwitches.some((o) => (o.x - nd.x) ** 2 + (o.z - nd.z) ** 2 < 8.5 * 8.5)) continue;

    // Collect unit directions of all rendered incident edges at this exact OSM switch node
    const dirs = [];
    for (const a of nd.adj) {
      if (!activeEdgeIds.has(a.edgeId) && !routeEdgeSet.has(a.edgeId)) continue;
      const nb = graph.nodes.get(a.to);
      const dx = nb.x - nd.x;
      const dz = nb.z - nd.z;
      const l = Math.hypot(dx, dz) || 1;
      dirs.push({ dx: dx / l, dz: dz / l });
    }
    if (dirs.length < 3) continue;

    // Through-axis = most collinear pair; diverging edge = remaining edge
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
    let tx = dirs[pairA].dx;
    let tz = dirs[pairA].dz;
    const divDir = dirs.find((_, idx) => idx !== pairA && idx !== pairB) || dirs[0];
    if (divDir.dx * tx + divDir.dz * tz < 0) {
      tx = -tx;
      tz = -tz;
    }
    const rx = -tz, rz = tx;
    const side = divDir.dx * rx + divDir.dz * rz >= 0 ? 1 : -1;
    const y = computeY(nd.x, nd.z, false);

    outSwitches.push({
      x: Math.round(nd.x * 20) / 20,
      y: Math.round(y * 20) / 20,
      z: Math.round(nd.z * 20) / 20,
      tx: Math.round(tx * 1000) / 1000,
      tz: Math.round(tz * 1000) / 1000,
      s: side,
    });
  }

  // 5. Real OSM railway=platform polygons/lines near our stations!
  const allStations = [...trunkStations, ...branchStations];
  const outPlatforms = [];
  for (const pl of graph.platforms) {
    if (pl.pts.length < 2) continue;
    // Compute centroid & oriented bounding box of the real OSM platform
    let cx = 0, cz = 0;
    const count = pl.isArea ? pl.pts.length - 1 : pl.pts.length;
    for (let i = 0; i < count; i++) {
      cx += pl.pts[i][0];
      cz += pl.pts[i][1];
    }
    cx /= count;
    cz /= count;

    const q = queryNearest(cx, cz);
    if (!q || q.dist > 130 || q.st === 't') continue;

    // Match to nearest station within 320 m so the platform gets the real Czech station sign name
    let nearestSt = null;
    let bestStD = 320;
    for (const st of allStations) {
      if (st.x === undefined || st.z === undefined) continue;
      const d = Math.hypot(st.x - cx, st.z - cz);
      if (d < bestStD) {
        bestStD = d;
        nearestSt = st;
      }
    }
    if (!nearestSt) continue;

    // Principal axis of the platform via furthest pair of vertices
    let ax0 = pl.pts[0][0], az0 = pl.pts[0][1], ax1 = pl.pts[1][0], az1 = pl.pts[1][1];
    let maxD2 = 0;
    for (let i = 0; i < count; i++) {
      for (let j = i + 1; j < count; j++) {
        const d2 = (pl.pts[j][0] - pl.pts[i][0]) ** 2 + (pl.pts[j][1] - pl.pts[i][1]) ** 2;
        if (d2 > maxD2) {
          maxD2 = d2;
          ax0 = pl.pts[i][0]; az0 = pl.pts[i][1];
          ax1 = pl.pts[j][0]; az1 = pl.pts[j][1];
        }
      }
    }
    const lenRaw = Math.sqrt(maxD2);
    if (lenRaw < 25) continue;
    const ux = (ax1 - ax0) / lenRaw;
    const uz = (az1 - az0) / lenRaw;
    const vx = -uz, vz = ux;

    let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
    for (let i = 0; i < count; i++) {
      const dx = pl.pts[i][0] - cx;
      const dz = pl.pts[i][1] - cz;
      const u = dx * ux + dz * uz;
      const v = dx * vx + dz * vz;
      if (u < minU) minU = u;
      if (u > maxU) maxU = u;
      if (v < minV) minV = v;
      if (v > maxV) maxV = v;
    }
    const len = maxU - minU;
    if (len < 25 || len > 460) continue;

    // Trim lateral edges [minV, maxV] cleanly against any nearby rail nodes (route + non-route)
    // so curved or L-shaped OSM platform polygons (e.g. Praha hl.n. platform 1) NEVER overlap a rail!
    if (pl.isArea) {
      const CLEAR = 1.62;
      for (const nd of graph.nodes.values()) {
        if (nd.adj.length === 0) continue;
        const dx = nd.x - cx;
        const dz = nd.z - cz;
        const u = dx * ux + dz * uz;
        if (u < minU - 2 || u > maxU + 2) continue;
        const v = dx * vx + dz * vz;
        if (v < minV - CLEAR || v > maxV + CLEAR) continue;
        // Trim whichever edge is closer to this rail
        const dMin = Math.abs(v - minV);
        const dMax = Math.abs(maxV - v);
        if (dMin <= dMax) {
          minV = Math.max(minV, v + CLEAR);
        } else {
          maxV = Math.min(maxV, v - CLEAR);
        }
      }
    }

    const width = pl.isArea ? Math.min(9.5, maxV - minV) : 3.2;
    if (width < 2.2) continue;

    const midU = (minU + maxU) * 0.5;
    const midV = (minV + maxV) * 0.5;
    const px = cx + ux * midU + vx * midV;
    const pz = cz + uz * midU + vz * midV;
    const py = computeY(px, pz, false);
    const yaw = Math.atan2(ux, uz);

    // Deduplicate overlapping platform pieces within 2.5 m
    if (outPlatforms.some((o) => (o.x - px) ** 2 + (o.z - pz) ** 2 < 2.5 * 2.5)) continue;

    outPlatforms.push({
      name: nearestSt.name,
      x: Math.round(px * 20) / 20,
      y: Math.round(py * 20) / 20,
      z: Math.round(pz * 20) / 20,
      yaw: Math.round(yaw * 10000) / 10000,
      len: Math.round(len),
      w: Math.round(width * 20) / 20,
    });
  }

  return {
    tracks: outTracks,
    switches: outSwitches,
    platforms: outPlatforms,
    corridorConstraints,
  };
}

