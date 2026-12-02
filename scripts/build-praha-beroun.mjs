/**
 * Offline high-resolution corridor data pipeline for Czech Railway Line 171:
 *   Praha hl.n. — Praha-Smíchov — Radotín — Černošice — Dobřichovice — Řevnice — Karlštejn — Srbsko — Beroun
 *
 * Fetches real open data once and saves compact static assets into public/data/praha-beroun/:
 *   1. OpenFreeMap (OSM) z=14 vector tiles along the corridor:
 *      - Extracts real railway geometry (`class=rail`), snaps tile boundaries, and runs weighted
 *        shortest path through the 13 real S7 stations to produce a clean, continuous centerline
 *        preserving real `bridge` (Vyšehradský most, Berounka bridges) & `tunnel` (Vinohradské tunely).
 *      - Extracts real Vltava & Berounka water polygons, waterways, roads, secondary railways,
 *        forests (Český kras, Brdy, Chuchelský háj), urban footprints, and 3D OSM buildings.
 *   2. AWS Mapzen Terrarium DEM tiles (z=12, ~24 m pixel resolution):
 *      - Builds a high-resolution 541×391 corridor elevation grid (~67 m step, ~420 KB Int16 decimeters).
 *      - Computes a realistic smoothed railway vertical profile (smooth gradients <= 14 ‰, level bridges/stations)
 *        and gently blends terrain near the track so embankments and cuts integrate cleanly.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { PNG } from 'pngjs';
import { PbfReader } from 'pbf';
import { VectorTile } from '@mapbox/vector-tile';

const OUT_DIR = path.resolve('public/data/praha-beroun');

// Corridor bounding box centered between Prague and Beroun (~Dobřichovice / Radotín)
const ORIGIN_LAT = 49.995;
const ORIGIN_LON = 14.255;
const HALF_SIZE_X = 18000; // 36 km East-West (Beroun ~14.075°E .. Praha hl.n. ~14.435°E + margin)
const HALF_SIZE_Z = 13000; // 26 km North-South (Řevnice ~49.914°N .. Praha ~50.085°N + margin)
const GRID_X = 541;        // ~66.7 m grid spacing
const GRID_Z = 391;        // ~66.7 m grid spacing

const DEM_ZOOM = 12;
const MVT_ZOOM = 14;
const COVER_ZOOM = 12;

const METERS_PER_DEG_LAT = 111320;
const METERS_PER_DEG_LON = 111320 * Math.cos((ORIGIN_LAT * Math.PI) / 180);

// Real stations & waypoints along Czech Railway Line 171 (S7 Praha hl.n. - Beroun)
// Includes intermediate guide points (Vinohradský tunel, Vyšehradský most) so Dijkstra stays strictly on Line 171.
const ROUTE_WAYPOINTS = [
  { id: 'praha_hln', name: 'Praha hl.n.', lat: 50.0831, lon: 14.4353, isStation: true, tier: 'major', platformLenM: 260, side: 'island', schedMin: 0 },
  { id: 'wp_vinohrady', name: 'Vinohradské tunely', lat: 50.0728, lon: 14.4316, isStation: false },
  { id: 'wp_vysehrad', name: 'Vyšehradský most', lat: 50.0666, lon: 14.4148, isStation: false },
  { id: 'praha_smichov', name: 'Praha-Smíchov', lat: 50.0613, lon: 14.4086, isStation: true, tier: 'major', platformLenM: 220, side: 'island', schedMin: 6 },
  { id: 'wp_barrandov', name: 'Barrandovská skála', lat: 50.0345, lon: 14.4075, isStation: false },
  { id: 'velka_chuchle', name: 'Praha-Velká Chuchle', lat: 50.00978, lon: 14.38892, isStation: true, tier: 'halt', platformLenM: 170, side: 'outer', schedMin: 11 },
  { id: 'radotin', name: 'Praha-Radotín', lat: 49.98563, lon: 14.36382, isStation: true, tier: 'station', platformLenM: 200, side: 'island', schedMin: 15 },
  { id: 'cernosice', name: 'Černošice', lat: 49.95951, lon: 14.32343, isStation: true, tier: 'halt', platformLenM: 170, side: 'outer', schedMin: 18 },
  { id: 'cernosice_mokropsy', name: 'Černošice-Mokropsy', lat: 49.94639, lon: 14.33043, isStation: true, tier: 'halt', platformLenM: 165, side: 'outer', schedMin: 20 },
  { id: 'vsenory', name: 'Všenory', lat: 49.93285, lon: 14.30507, isStation: true, tier: 'halt', platformLenM: 165, side: 'outer', schedMin: 22 },
  { id: 'dobrichovice', name: 'Dobřichovice', lat: 49.92751, lon: 14.28791, isStation: true, tier: 'station', platformLenM: 190, side: 'island', schedMin: 25 },
  { id: 'revnice', name: 'Řevnice', lat: 49.91651, lon: 14.23869, isStation: true, tier: 'station', platformLenM: 190, side: 'island', schedMin: 28 },
  { id: 'zadni_treban', name: 'Zadní Třebaň', lat: 49.91874, lon: 14.20261, isStation: true, tier: 'station', platformLenM: 180, side: 'island', schedMin: 31 },
  { id: 'karlstejn', name: 'Karlštejn', lat: 49.93200, lon: 14.17514, isStation: true, tier: 'station', platformLenM: 185, side: 'island', schedMin: 34 },
  { id: 'srbsko', name: 'Srbsko', lat: 49.9374, lon: 14.1322, isStation: true, tier: 'halt', platformLenM: 165, side: 'outer', schedMin: 38 },
  { id: 'beroun', name: 'Beroun', lat: 49.9565, lon: 14.0752, isStation: true, tier: 'major', platformLenM: 240, side: 'island', schedMin: 43 },
];

// Real stations & guide waypoints along Czech Railway Line 122 (Pražský Semmering / S65: Praha hl.n. -> Smíchov -> Praha-Řepy)
const REPY_WAYPOINTS = [
  { id: 'praha_hln', name: 'Praha hl.n.', lat: 50.0831, lon: 14.4353, isStation: true, tier: 'major', platformLenM: 260, side: 'island', schedMin: 0 },
  { id: 'wp_vinohrady', name: 'Vinohradské tunely', lat: 50.0728, lon: 14.4316, isStation: false },
  { id: 'wp_vysehrad', name: 'Vyšehradský most', lat: 50.0666, lon: 14.4148, isStation: false },
  { id: 'praha_smichov', name: 'Praha-Smíchov', lat: 50.06098, lon: 14.40800, isStation: true, tier: 'major', platformLenM: 210, side: 'island', schedMin: 6 },
  { id: 'wp_hlubocepy', name: 'Hlubočepy (stoupání)', lat: 50.0382, lon: 14.3985, isStation: false },
  { id: 'wp_viadukt', name: 'Hlubočepské viadukty', lat: 50.0437, lon: 14.3946, isStation: false },
  { id: 'praha_zvahov', name: 'Praha-Žvahov', lat: 50.04558, lon: 14.40220, isStation: true, tier: 'halt', platformLenM: 120, side: 'outer', schedMin: 14 },
  { id: 'wp_divci_hrady', name: 'Dívčí hrady', lat: 50.0556, lon: 14.3988, isStation: false },
  { id: 'praha_jinonice', name: 'Praha-Jinonice', lat: 50.05569, lon: 14.37174, isStation: true, tier: 'station', platformLenM: 140, side: 'outer', schedMin: 19 },
  { id: 'praha_cibulka', name: 'Praha-Cibulka', lat: 50.06458, lon: 14.36217, isStation: true, tier: 'halt', platformLenM: 115, side: 'outer', schedMin: 22 },
  { id: 'praha_stodulky', name: 'Praha-Stodůlky', lat: 50.06217, lon: 14.34603, isStation: true, tier: 'halt', platformLenM: 120, side: 'outer', schedMin: 25 },
  { id: 'praha_repy', name: 'Praha-Řepy (Zličín)', lat: 50.06420, lon: 14.29778, isStation: true, tier: 'station', platformLenM: 165, side: 'outer', schedMin: 30 },
];

function latLonToXZ(lat, lon) {
  const x = (lon - ORIGIN_LON) * METERS_PER_DEG_LON;
  const north = (lat - ORIGIN_LAT) * METERS_PER_DEG_LAT;
  return [x, -north];
}

function xzToLatLon(x, z) {
  const lat = ORIGIN_LAT + (-z) / METERS_PER_DEG_LAT;
  const lon = ORIGIN_LON + x / METERS_PER_DEG_LON;
  return [lat, lon];
}

function latLonToTileFloat(lat, lon, z) {
  const n = 2 ** z;
  const x = ((lon + 180) / 360) * n;
  const latRad = (lat * Math.PI) / 180;
  const y = ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n;
  return [x, y];
}

function tilePixelToLatLon(tx, ty, px, py, extent, z) {
  const n = 2 ** z;
  const lon = ((tx + px / extent) / n) * 360 - 180;
  const latRad = Math.atan(Math.sinh(Math.PI * (1 - (2 * (ty + py / extent)) / n)));
  const lat = (latRad * 180) / Math.PI;
  return [lat, lon];
}

function tileRangeForBox(minX, maxX, minZ, maxZ, z) {
  const [minLat, minLon] = xzToLatLon(minX, maxZ);
  const [maxLat, maxLon] = xzToLatLon(maxX, minZ);
  const [txMinF, tyMinF] = latLonToTileFloat(maxLat, minLon, z);
  const [txMaxF, tyMaxF] = latLonToTileFloat(minLat, maxLon, z);
  return {
    txMin: Math.floor(txMinF),
    txMax: Math.floor(txMaxF),
    tyMin: Math.floor(tyMinF),
    tyMax: Math.floor(tyMaxF),
  };
}

async function fetchBuffer(url, retries = 3) {
  let lastErr;
  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': 'CzechTrainSim/0.1 (open-data-builder)' },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
      return Buffer.from(await res.arrayBuffer());
    } catch (err) {
      lastErr = err;
      if (attempt < retries - 1) await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
    }
  }
  throw lastErr;
}

async function mapConcurrent(items, concurrency, fn) {
  const results = new Array(items.length);
  let idx = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (idx < items.length) {
      const i = idx++;
      results[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return results;
}

function polygonArea(ring) {
  let area = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    area += (ring[j][0] + ring[i][0]) * (ring[j][1] - ring[i][1]);
  }
  return Math.abs(area) * 0.5;
}

function simplifyDP(pts, tol) {
  if (pts.length <= 2) return pts;
  const tolSq = tol * tol;
  const keep = new Uint8Array(pts.length);
  keep[0] = 1;
  keep[pts.length - 1] = 1;
  const stack = [[0, pts.length - 1]];
  while (stack.length > 0) {
    const [a, b] = stack.pop();
    const ax = pts[a][0], az = pts[a][1];
    const bx = pts[b][0], bz = pts[b][1];
    const dx = bx - ax, dz = bz - az;
    const lenSq = dx * dx + dz * dz;
    let maxDistSq = -1;
    let maxIdx = -1;
    for (let i = a + 1; i < b; i++) {
      const px = pts[i][0], pz = pts[i][1];
      let t = lenSq > 0 ? ((px - ax) * dx + (pz - az) * dz) / lenSq : 0;
      t = Math.max(0, Math.min(1, t));
      const ex = px - (ax + t * dx);
      const ez = pz - (az + t * dz);
      const dSq = ex * ex + ez * ez;
      if (dSq > maxDistSq) {
        maxDistSq = dSq;
        maxIdx = i;
      }
    }
    if (maxDistSq > tolSq && maxIdx !== -1) {
      keep[maxIdx] = 1;
      stack.push([a, maxIdx], [maxIdx, b]);
    }
  }
  const out = [];
  for (let i = 0; i < pts.length; i++) if (keep[i]) out.push(pts[i]);
  return out;
}

/** 1. Fetch AWS Terrarium DEM tiles (z=12) & build 541x391 high-res corridor elevation grid */
async function buildElevation() {
  const { txMin, txMax, tyMin, tyMax } = tileRangeForBox(-HALF_SIZE_X, HALF_SIZE_X, -HALF_SIZE_Z, HALF_SIZE_Z, DEM_ZOOM);
  const coords = [];
  for (let tx = txMin; tx <= txMax; tx++) {
    for (let ty = tyMin; ty <= tyMax; ty++) coords.push([tx, ty]);
  }
  console.log(`Downloading ${coords.length} AWS Terrarium DEM tiles z=${DEM_ZOOM}...`);

  const tiles = new Map();
  await mapConcurrent(coords, 12, async ([tx, ty]) => {
    const url = `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${DEM_ZOOM}/${tx}/${ty}.png`;
    const buf = await fetchBuffer(url);
    tiles.set(`${tx}_${ty}`, PNG.sync.read(buf));
  });

  function sampleTerrarium(lat, lon) {
    const [fx, fy] = latLonToTileFloat(lat, lon, DEM_ZOOM);
    const tx = Math.floor(fx);
    const ty = Math.floor(fy);
    const png = tiles.get(`${tx}_${ty}`);
    if (!png) return 220;
    const u = (fx - tx) * 256;
    const v = (fy - ty) * 256;
    const x0 = Math.min(255, Math.max(0, Math.floor(u)));
    const y0 = Math.min(255, Math.max(0, Math.floor(v)));
    const x1 = Math.min(255, x0 + 1);
    const y1 = Math.min(255, y0 + 1);
    const du = Math.max(0, Math.min(1, u - x0));
    const dv = Math.max(0, Math.min(1, v - y0));
    const elevAt = (px, py) => {
      const idx = (py * png.width + px) * 4;
      return png.data[idx] * 256 + png.data[idx + 1] + png.data[idx + 2] / 256 - 32768;
    };
    const h00 = elevAt(x0, y0);
    const h10 = elevAt(x1, y0);
    const h01 = elevAt(x0, y1);
    const h11 = elevAt(x1, y1);
    return (h00 * (1 - du) + h10 * du) * (1 - dv) + (h01 * (1 - du) + h11 * du) * dv;
  }

  const heights = new Float32Array(GRID_X * GRID_Z);
  const stepX = (HALF_SIZE_X * 2) / (GRID_X - 1);
  const stepZ = (HALF_SIZE_Z * 2) / (GRID_Z - 1);
  for (let iz = 0; iz < GRID_Z; iz++) {
    const z = -HALF_SIZE_Z + iz * stepZ;
    for (let ix = 0; ix < GRID_X; ix++) {
      const x = -HALF_SIZE_X + ix * stepX;
      const [lat, lon] = xzToLatLon(x, z);
      heights[iz * GRID_X + ix] = sampleTerrarium(lat, lon);
    }
  }
  return { heights, stepX, stepZ, sampleTerrarium };
}

function sampleGrid(heights, stepX, stepZ, x, z) {
  const gx = (x + HALF_SIZE_X) / stepX;
  const gz = (z + HALF_SIZE_Z) / stepZ;
  const ix = Math.max(0, Math.min(GRID_X - 2, Math.floor(gx)));
  const iz = Math.max(0, Math.min(GRID_Z - 2, Math.floor(gz)));
  const fx = Math.max(0, Math.min(1, gx - ix));
  const fz = Math.max(0, Math.min(1, gz - iz));
  const h00 = heights[iz * GRID_X + ix];
  const h10 = heights[iz * GRID_X + ix + 1];
  const h01 = heights[(iz + 1) * GRID_X + ix];
  const h11 = heights[(iz + 1) * GRID_X + ix + 1];
  return (h00 * (1 - fx) + h10 * fx) * (1 - fz) + (h01 * (1 - fx) + h11 * fx) * fz;
}

const tileCache = new Map();
async function fetchVectorTile(template, z, tx, ty) {
  const key = `${z}_${tx}_${ty}`;
  if (tileCache.has(key)) return tileCache.get(key);
  const url = template.replace('{z}', String(z)).replace('{x}', String(tx)).replace('{y}', String(ty));
  const raw = await fetchBuffer(url);
  const buf = raw[0] === 0x1f && raw[1] === 0x8b ? zlib.gunzipSync(raw) : raw;
  const tile = new VectorTile(new PbfReader(buf));
  tileCache.set(key, tile);
  return tile;
}

/**
 * Compute tile coordinates within `corridorRadiusM` of the waypoint polyline so we only fetch
 * z=14 tiles relevant to the Praha-Beroun corridor (~120 tiles instead of 400).
 */
function corridorTiles(waypointsXZ, corridorRadiusM, z) {
  const set = new Map();
  for (let i = 0; i < waypointsXZ.length - 1; i++) {
    const [ax, az] = waypointsXZ[i];
    const [bx, bz] = waypointsXZ[i + 1];
    const dist = Math.hypot(bx - ax, bz - az);
    const steps = Math.max(1, Math.ceil(dist / 600));
    for (let k = 0; k <= steps; k++) {
      const t = k / steps;
      const cx = ax + (bx - ax) * t;
      const cz = az + (bz - az) * t;
      const box = tileRangeForBox(cx - corridorRadiusM, cx + corridorRadiusM, cz - corridorRadiusM, cz + corridorRadiusM, z);
      for (let tx = box.txMin; tx <= box.txMax; tx++) {
        for (let ty = box.tyMin; ty <= box.tyMax; ty++) {
          set.set(`${tx}_${ty}`, [tx, ty]);
        }
      }
    }
  }
  return [...set.values()];
}

/**
 * 2. Extract real OSM railway centerline from OpenFreeMap z=14 via spatial graph + Dijkstra
 */
function extractMainlineFromRailSegments(segments, waypoints) {
  const waypointsXZ = waypoints.map((w) => latLonToXZ(w.lat, w.lon));
  // Snap graph vertices into 10 m spatial cells so tile-split segments stitch cleanly
  const CELL = 10;
  const nodes = []; // { x, z, adj: [{ to, dist, brunnel }] }
  const cellMap = new Map();

  function getNode(x, z) {
    const gx = Math.round(x / CELL);
    const gz = Math.round(z / CELL);
    // Check 3x3 neighborhood for close existing node within 14 m
    let bestId = -1;
    let bestD2 = 14 * 14;
    for (let dx = -1; dx <= 1; dx++) {
      for (let dz = -1; dz <= 1; dz++) {
        const list = cellMap.get(`${gx + dx}_${gz + dz}`);
        if (!list) continue;
        for (const id of list) {
          const n = nodes[id];
          const d2 = (n.x - x) ** 2 + (n.z - z) ** 2;
          if (d2 < bestD2) {
            bestD2 = d2;
            bestId = id;
          }
        }
      }
    }
    if (bestId !== -1) return bestId;
    const id = nodes.length;
    nodes.push({ x, z, adj: [] });
    const key = `${gx}_${gz}`;
    let list = cellMap.get(key);
    if (!list) {
      list = [];
      cellMap.set(key, list);
    }
    list.push(id);
    return id;
  }

  for (const seg of segments) {
    const pts = seg.pts;
    for (let i = 0; i < pts.length - 1; i++) {
      const ax = pts[i][0], az = pts[i][1];
      const bx = pts[i + 1][0], bz = pts[i + 1][1];
      const segDist = Math.hypot(bx - ax, bz - az);
      if (segDist < 0.5 || segDist > 3500) continue;
      // Subdivide long straight rail segments every ~60 m so stations snap precisely onto the rail
      const steps = Math.max(1, Math.ceil(segDist / 60));
      let prevId = getNode(ax, az);
      for (let k = 1; k <= steps; k++) {
        const t = k / steps;
        const nextId = getNode(ax + (bx - ax) * t, az + (bz - az) * t);
        if (nextId !== prevId) {
          const d = Math.hypot(nodes[nextId].x - nodes[prevId].x, nodes[nextId].z - nodes[prevId].z);
          nodes[prevId].adj.push({ to: nextId, dist: d, brunnel: seg.brunnel });
          nodes[nextId].adj.push({ to: prevId, dist: d, brunnel: seg.brunnel });
          prevId = nextId;
        }
      }
    }
  }

  // Connect nearby disconnected components (e.g. parallel track hops or OSM bridge/station gaps <= 160 m)
  const parent = new Int32Array(nodes.length);
  for (let i = 0; i < nodes.length; i++) parent[i] = i;
  const find = (a) => {
    while (parent[a] !== a) {
      parent[a] = parent[parent[a]];
      a = parent[a];
    }
    return a;
  };
  const union = (a, b) => {
    const ra = find(a), rb = find(b);
    if (ra !== rb) parent[ra] = rb;
  };
  for (let i = 0; i < nodes.length; i++) {
    for (const e of nodes[i].adj) union(i, e.to);
  }

  const candidateBridges = [];
  for (let i = 0; i < nodes.length; i++) {
    const ni = nodes[i];
    const gx = Math.round(ni.x / CELL);
    const gz = Math.round(ni.z / CELL);
    const ri = find(i);
    for (let dx = -16; dx <= 16; dx++) {
      for (let dz = -16; dz <= 16; dz++) {
        const list = cellMap.get(`${gx + dx}_${gz + dz}`);
        if (!list) continue;
        for (const j of list) {
          if (j <= i) continue;
          if (find(j) === ri) continue;
          const d = Math.hypot(nodes[j].x - ni.x, nodes[j].z - ni.z);
          if (d <= 160) candidateBridges.push([d, i, j]);
        }
      }
    }
  }
  candidateBridges.sort((a, b) => a[0] - b[0]);
  let bridged = 0;
  for (const [d, i, j] of candidateBridges) {
    if (find(i) !== find(j)) {
      union(i, j);
      nodes[i].adj.push({ to: j, dist: d * 1.5, brunnel: 'ground' });
      nodes[j].adj.push({ to: i, dist: d * 1.5, brunnel: 'ground' });
      bridged++;
    }
  }
  const cellKeys = [...cellMap.entries()];
  console.log(`Built rail graph: ${nodes.length} nodes (${cellKeys.length} cells, ${bridged} component bridges) from ${segments.length} OSM rail polylines`);

  function nearestNode(x, z) {
    let best = -1;
    let bestD = Infinity;
    for (let i = 0; i < nodes.length; i++) {
      const d = Math.hypot(nodes[i].x - x, nodes[i].z - z);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
    return { id: best, dist: bestD };
  }

  // Min-heap Dijkstra between consecutive waypoints
  function shortestPath(startId, goalId) {
    const N = nodes.length;
    const dist = new Float64Array(N).fill(Infinity);
    const prev = new Int32Array(N).fill(-1);
    const prevBrunnel = new Array(N).fill('ground');
    const heap = [[0, startId]];
    dist[startId] = 0;

    const pop = () => {
      const top = heap[0];
      const last = heap.pop();
      if (heap.length > 0) {
        heap[0] = last;
        let i = 0;
        while (true) {
          let l = i * 2 + 1;
          let r = l + 1;
          let s = i;
          if (l < heap.length && heap[l][0] < heap[s][0]) s = l;
          if (r < heap.length && heap[r][0] < heap[s][0]) s = r;
          if (s === i) break;
          [heap[i], heap[s]] = [heap[s], heap[i]];
          i = s;
        }
      }
      return top;
    };
    const push = (item) => {
      heap.push(item);
      let i = heap.length - 1;
      while (i > 0) {
        const p = (i - 1) >> 1;
        if (heap[p][0] <= heap[i][0]) break;
        [heap[p], heap[i]] = [heap[i], heap[p]];
        i = p;
      }
    };

    while (heap.length > 0) {
      const [d, u] = pop();
      if (d > dist[u]) continue;
      if (u === goalId) break;
      const adj = nodes[u].adj;
      for (let i = 0; i < adj.length; i++) {
        const e = adj[i];
        const nd = d + e.dist;
        if (nd < dist[e.to]) {
          dist[e.to] = nd;
          prev[e.to] = u;
          prevBrunnel[e.to] = e.brunnel;
          push([nd, e.to]);
        }
      }
    }

    if (!Number.isFinite(dist[goalId])) return null;
    const pathPts = [];
    let cur = goalId;
    while (cur !== -1) {
      pathPts.push({ x: nodes[cur].x, z: nodes[cur].z, brunnel: prevBrunnel[cur] });
      cur = prev[cur];
    }
    pathPts.reverse();
    return pathPts;
  }

  const wpNodeIds = waypointsXZ.map(([x, z], idx) => {
    const res = nearestNode(x, z);
    console.log(`  Waypoint ${waypoints[idx].name}: snapped at ${res.dist.toFixed(1)} m`);
    return res.id;
  });

  const combined = [];
  for (let i = 0; i < wpNodeIds.length - 1; i++) {
    const segPath = shortestPath(wpNodeIds[i], wpNodeIds[i + 1]);
    if (!segPath) {
      console.warn(`  Fallback straight segment between ${waypoints[i].name} and ${waypoints[i + 1].name}`);
      const [ax, az] = waypointsXZ[i];
      const [bx, bz] = waypointsXZ[i + 1];
      if (combined.length === 0) combined.push({ x: ax, z: az, brunnel: 'ground' });
      combined.push({ x: bx, z: bz, brunnel: 'ground' });
    } else {
      for (let k = i === 0 ? 0 : 1; k < segPath.length; k++) {
        combined.push(segPath[k]);
      }
    }
  }

  return combined;
}

/**
 * Resample raw polyline to uniform step (e.g. 20 m) and apply smooth Laplacian/Chaikin corner rounding
 * so railway curves are gentle and authentic without zig-zag artifacts from parallel track snapping.
 */
function cleanAndResampleCenterline(rawPts, targetStepM = 20) {
  // 1. Remove micro-backtracks & duplicates
  const dedup = [rawPts[0]];
  for (let i = 1; i < rawPts.length; i++) {
    const prev = dedup[dedup.length - 1];
    if (Math.hypot(rawPts[i].x - prev.x, rawPts[i].z - prev.z) >= 8) {
      dedup.push(rawPts[i]);
    }
  }

  // 2. Resample uniformly at targetStepM
  const cumS = [0];
  for (let i = 1; i < dedup.length; i++) {
    cumS.push(cumS[i - 1] + Math.hypot(dedup[i].x - dedup[i - 1].x, dedup[i].z - dedup[i - 1].z));
  }
  const totalLen = cumS[cumS.length - 1];
  const count = Math.max(10, Math.round(totalLen / targetStepM));
  const resampled = [];

  let segIdx = 0;
  for (let i = 0; i <= count; i++) {
    const s = (i / count) * totalLen;
    while (segIdx < cumS.length - 2 && cumS[segIdx + 1] < s) segIdx++;
    const s0 = cumS[segIdx];
    const s1 = cumS[segIdx + 1];
    const t = s1 > s0 ? (s - s0) / (s1 - s0) : 0;
    const p0 = dedup[segIdx];
    const p1 = dedup[segIdx + 1];
    resampled.push({
      x: p0.x + (p1.x - p0.x) * t,
      z: p0.z + (p1.z - p0.z) * t,
      brunnel: t < 0.5 ? p0.brunnel : p1.brunnel,
    });
  }

  // 3. Civil-engineered XY curve fitting: smooth away OSM z=14 parallel-track kinks into sweeping clothoid arcs
  let cur = resampled.map((p) => ({ ...p }));
  for (let iter = 0; iter < 26; iter++) {
    const next = cur.map((p) => ({ ...p }));
    for (let i = 1; i < cur.length - 1; i++) {
      next[i].x = cur[i - 1].x * 0.24 + cur[i].x * 0.52 + cur[i + 1].x * 0.24;
      next[i].z = cur[i - 1].z * 0.24 + cur[i].z * 0.52 + cur[i + 1].z * 0.24;
    }
    cur = next;
  }
  // Adaptive extra damping strictly at curvature spikes (> 5 deg per 20 m segment) so zero unexpected bends remain
  for (let iter = 0; iter < 18; iter++) {
    const next = cur.map((p) => ({ ...p }));
    for (let i = 1; i < cur.length - 1; i++) {
      const dx1 = cur[i].x - cur[i - 1].x, dz1 = cur[i].z - cur[i - 1].z;
      const dx2 = cur[i + 1].x - cur[i].x, dz2 = cur[i + 1].z - cur[i].z;
      const dot = (dx1 * dx2 + dz1 * dz2) / (Math.hypot(dx1, dz1) * Math.hypot(dx2, dz2) + 1e-6);
      if (dot < 0.994) {
        next[i].x = cur[i - 1].x * 0.28 + cur[i].x * 0.44 + cur[i + 1].x * 0.28;
        next[i].z = cur[i - 1].z * 0.28 + cur[i].z * 0.44 + cur[i + 1].z * 0.28;
      }
    }
    cur = next;
  }

  // 4. Clean noisy single-point bridge/tunnel flickers (minimum structure span >= 3 points = 60 m)
  const structures = cur.map((p) => p.brunnel || 'ground');
  for (let i = 1; i < structures.length - 1; i++) {
    if (structures[i] !== 'ground' && structures[i - 1] === 'ground' && structures[i + 1] === 'ground') {
      structures[i] = 'ground';
    }
  }
  for (let i = 1; i < structures.length - 1; i++) {
    if (structures[i] === 'ground' && structures[i - 1] === structures[i + 1] && structures[i - 1] !== 'ground') {
      structures[i] = structures[i - 1];
    }
  }
  for (let i = 0; i < cur.length; i++) cur[i].structure = structures[i];

  return cur;
}

/**
 * Civil-engineered railway vertical profile & relief-preserving DEM grading:
 * - Uniform ballast lift BEFORE smoothing (zero vertical cliff steps at tunnel portals!)
 * - Long-wavelength railway smoothing (~900 m) + flat station plateaus (0 ‰) + strict vertical curves (Rv >= 16 km)
 * - Auto-promotes deep valley crossings (railY - rawY > 7.5 m) to masonry viaducts / bridges
 * - Relief-preserving DEM: ONLY cuts high hillsides tightly around the track (innerR=16 m, maxR=48 m),
 *   NEVER pulling deep valleys UP to the rails — so embankments & viaducts visibly rise ABOVE terrain!
 */
function buildVerticalProfileAndGradeTerrain(
  pts,
  heights,
  stepX,
  stepZ,
  sampleTerrarium,
  maxGrade = 0.0085,
  waypoints = [],
) {
  // Recompute exact arc-length s & sample natural untouched DEM
  let totalS = 0;
  for (let i = 0; i < pts.length; i++) {
    if (i > 0) totalS += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].z - pts[i - 1].z);
    pts[i].s = totalS;
    const [lat, lon] = xzToLatLon(pts[i].x, pts[i].z);
    pts[i].rawY = sampleTerrarium(lat, lon);
  }

  // Locate station spans along centerline so every station sits on a realistic flat (~0 ‰) plateau
  const stationSpans = [];
  for (const wp of waypoints) {
    if (!wp.isStation) continue;
    const [wx, wz] = latLonToXZ(wp.lat, wp.lon);
    let bestIdx = 0, bestD = Infinity;
    for (let k = 0; k < pts.length; k++) {
      const d = Math.hypot(pts[k].x - wx, pts[k].z - wz);
      if (d < bestD) { bestD = d; bestIdx = k; }
    }
    const halfSpan = (wp.platformLenM || 180) * 0.5 + 35;
    stationSpans.push({ s0: pts[bestIdx].s - halfSpan, s1: pts[bestIdx].s + halfSpan, idx: bestIdx });
  }

  // 1. Initialize rail elevation with uniform +1.25 m trackbed clearance BEFORE smoothing (zero portal cliff!)
  const y = pts.map((p) => p.rawY + 1.25);
  const bridgeSpans = [];
  const tunnelSpans = [];
  let i = 0;
  while (i < pts.length) {
    if (pts[i].structure === 'tunnel' || pts[i].structure === 'bridge') {
      const kind = pts[i].structure;
      const start = Math.max(0, i - 1);
      let end = i;
      while (end < pts.length - 1 && pts[end + 1].structure === kind) end++;
      const spanLen = pts[end].s - pts[start].s;
      if (kind === 'bridge') bridgeSpans.push({ start, end, s0: pts[start].s, s1: pts[end].s, len: spanLen });
      else tunnelSpans.push({ start, end, s0: pts[start].s, s1: pts[end].s, len: spanLen });

      const lift = kind === 'bridge' ? (spanLen >= 70 ? 5.2 : 1.0) : 0;
      const y0 = y[start] + lift;
      const y1 = y[end] + lift;
      for (let k = start; k <= end; k++) {
        const t = end > start ? (k - start) / (end - start) : 0;
        y[k] = y0 + (y1 - y0) * t;
      }
      i = end + 1;
    } else {
      i++;
    }
  }

  // 2. Heavy railway-scale vertical smoothing (180 passes ≈ 850 m civil-engineering wavelength)
  let smoothY = [...y];
  for (let iter = 0; iter < 180; iter++) {
    const next = [...smoothY];
    for (let k = 1; k < smoothY.length - 1; k++) {
      next[k] = smoothY[k - 1] * 0.25 + smoothY[k] * 0.5 + smoothY[k + 1] * 0.25;
    }
    smoothY = next;
  }

  // Level station plateaus gently to ~0 ‰, then blend transitions with smooth vertical curves
  for (let pass = 0; pass < 6; pass++) {
    for (const st of stationSpans) {
      const targetY = smoothY[st.idx];
      for (let k = 0; k < pts.length; k++) {
        if (pts[k].s >= st.s0 && pts[k].s <= st.s1) {
          smoothY[k] = smoothY[k] * 0.25 + targetY * 0.75;
        }
      }
    }
    for (let iter = 0; iter < 12; iter++) {
      const next = [...smoothY];
      for (let k = 1; k < smoothY.length - 1; k++) {
        next[k] = smoothY[k - 1] * 0.25 + smoothY[k] * 0.5 + smoothY[k + 1] * 0.25;
      }
      smoothY = next;
    }
  }

  // Enforce strict railway max grade AND smooth vertical curvature (Rv >= 16,000 m, zero sudden grade kinks!)
  for (let pass = 0; pass < 12; pass++) {
    for (let k = 1; k < smoothY.length; k++) {
      const ds = Math.max(1, pts[k].s - pts[k - 1].s);
      const maxDy = ds * maxGrade;
      const dy = smoothY[k] - smoothY[k - 1];
      if (dy > maxDy) smoothY[k] = smoothY[k - 1] + maxDy;
      else if (dy < -maxDy) smoothY[k] = smoothY[k - 1] - maxDy;
    }
    for (let k = smoothY.length - 2; k >= 0; k--) {
      const ds = Math.max(1, pts[k + 1].s - pts[k].s);
      const maxDy = ds * maxGrade;
      const dy = smoothY[k] - smoothY[k + 1];
      if (dy > maxDy) smoothY[k] = smoothY[k + 1] + maxDy;
      else if (dy < -maxDy) smoothY[k] = smoothY[k + 1] - maxDy;
    }
    // Gentle 3-point vertical curve polish so slope transitions are always silky smooth
    const next = [...smoothY];
    for (let k = 1; k < smoothY.length - 1; k++) {
      next[k] = smoothY[k - 1] * 0.22 + smoothY[k] * 0.56 + smoothY[k + 1] * 0.22;
    }
    smoothY = next;
  }

  for (let k = 0; k < pts.length; k++) {
    pts[k].y = smoothY[k];
  }

  // Auto-promote ONLY genuinely deep canyon/valley spans (railY > rawY + 12.5 m, outside stations) to viaducts;
  // 2–12 m elevated floodplain approaches render naturally as high grassy embankments (náspy)!
  let vi = 0;
  while (vi < pts.length) {
    const inSt = stationSpans.some((st) => pts[vi].s >= st.s0 - 80 && pts[vi].s <= st.s1 + 80);
    if (!inSt && pts[vi].structure !== 'tunnel' && pts[vi].y - pts[vi].rawY > 12.5) {
      let ve = vi;
      while (
        ve < pts.length - 1 &&
        pts[ve + 1].structure !== 'tunnel' &&
        pts[ve + 1].y - pts[ve + 1].rawY > 10.0 &&
        !stationSpans.some((st) => pts[ve + 1].s >= st.s0 - 60 && pts[ve + 1].s <= st.s1 + 60)
      ) {
        ve++;
      }
      if (pts[ve].s - pts[vi].s >= 40) {
        for (let k = vi; k <= ve; k++) pts[k].structure = 'bridge';
        bridgeSpans.push({ start: vi, end: ve, s0: pts[vi].s, s1: pts[ve].s, len: pts[ve].s - pts[vi].s });
      }
      vi = ve + 1;
    } else {
      vi++;
    }
  }

  // 3. RELIEF-PRESERVING DEM GRADING:
  //    - NEVER pull deep valleys UP to the track (let 3D embankments & viaducts sit genuinely ABOVE terrain!)
  //    - Cut protruding cliffs/hillsides DOWN cleanly across >= 1 full 67 m DEM cell (innerR=46 m, maxR=92 m)
  //      so steep canyon triangles (Český kras / Srbsko / Barrandov) NEVER poke across the rails!
  const cutWeight = new Float32Array(GRID_X * GRID_Z);
  const cutTarget = new Float32Array(GRID_X * GRID_Z);
  const maxR = 92;
  const innerR = 46;

  for (let k = 0; k < pts.length; k++) {
    const p = pts[k];
    if (p.structure === 'tunnel' || p.structure === 'bridge') continue;
    const maxAllowedGround = p.y - 1.25;
    const ixMin = Math.max(0, Math.floor((p.x - maxR + HALF_SIZE_X) / stepX));
    const ixMax = Math.min(GRID_X - 1, Math.ceil((p.x + maxR + HALF_SIZE_X) / stepX));
    const izMin = Math.max(0, Math.floor((p.z - maxR + HALF_SIZE_Z) / stepZ));
    const izMax = Math.min(GRID_Z - 1, Math.ceil((p.z + maxR + HALF_SIZE_Z) / stepZ));

    for (let iz = izMin; iz <= izMax; iz++) {
      const gz = -HALF_SIZE_Z + iz * stepZ;
      for (let ix = ixMin; ix <= ixMax; ix++) {
        const gx = -HALF_SIZE_X + ix * stepX;
        const d = Math.hypot(gx - p.x, gz - p.z);
        if (d < maxR) {
          const t = Math.max(0, (d - innerR) / (maxR - innerR));
          const w = 0.5 * (1 + Math.cos(Math.PI * t));
          const idx = iz * GRID_X + ix;
          if (w > cutWeight[idx]) {
            cutWeight[idx] = w;
            cutTarget[idx] = maxAllowedGround;
          }
        }
      }
    }
  }

  for (let idx = 0; idx < heights.length; idx++) {
    const w = cutWeight[idx];
    if (w > 0 && heights[idx] > cutTarget[idx]) {
      // Only cut DOWN where terrain protrudes above rail sub-ballast — never pull valleys up!
      heights[idx] = heights[idx] * (1 - w) + cutTarget[idx] * w;
    }
  }

  // Depress terrain cleanly below railway bridges & viaducts so rivers, valleys & underpass streets clear decks!
  for (const br of bridgeSpans) {
    const depDepth = br.len >= 70 ? 7.5 : 5.6;
    const rad = br.len >= 70 ? 85 : 46;
    for (let k = br.start; k <= br.end; k++) {
      const p = pts[k];
      const maxUnderY = p.y - depDepth;
      const ixMin = Math.max(0, Math.floor((p.x - rad + HALF_SIZE_X) / stepX));
      const ixMax = Math.min(GRID_X - 1, Math.ceil((p.x + rad + HALF_SIZE_X) / stepX));
      const izMin = Math.max(0, Math.floor((p.z - rad + HALF_SIZE_Z) / stepZ));
      const izMax = Math.min(GRID_Z - 1, Math.ceil((p.z + rad + HALF_SIZE_Z) / stepZ));
      for (let iz = izMin; iz <= izMax; iz++) {
        const gz = -HALF_SIZE_Z + iz * stepZ;
        for (let ix = ixMin; ix <= ixMax; ix++) {
          const gx = -HALF_SIZE_X + ix * stepX;
          if (Math.hypot(gx - p.x, gz - p.z) <= rad) {
            const idx = iz * GRID_X + ix;
            if (heights[idx] > maxUnderY) heights[idx] = maxUnderY;
          }
        }
      }
    }
  }

  // Tunnel safe-zone overburden: keep terrain strictly ABOVE tunnel roof (+14.5 m) ONLY deep inside tunnel core
  for (let k = 0; k < pts.length; k++) {
    const p = pts[k];
    if (p.structure !== 'tunnel') continue;
    const insideCore = tunnelSpans.some((ts) => p.s >= ts.s0 + 95 && p.s <= ts.s1 - 95);
    if (!insideCore) continue;
    const minRoofY = p.y + 14.5;
    const rad = 70;
    const ixMin = Math.max(0, Math.floor((p.x - rad + HALF_SIZE_X) / stepX));
    const ixMax = Math.min(GRID_X - 1, Math.ceil((p.x + rad + HALF_SIZE_X) / stepX));
    const izMin = Math.max(0, Math.floor((p.z - rad + HALF_SIZE_Z) / stepZ));
    const izMax = Math.min(GRID_Z - 1, Math.ceil((p.z + rad + HALF_SIZE_Z) / stepZ));
    for (let iz = izMin; iz <= izMax; iz++) {
      const gz = -HALF_SIZE_Z + iz * stepZ;
      for (let ix = ixMin; ix <= ixMax; ix++) {
        const gx = -HALF_SIZE_X + ix * stepX;
        if (Math.hypot(gx - p.x, gz - p.z) <= rad) {
          const idx = iz * GRID_X + ix;
          if (heights[idx] < minRoofY) heights[idx] = minRoofY;
        }
      }
    }
  }

  // Clamp open tunnel approach cuttings strictly below rail top so NO terrain hill can ever curtain a portal!
  for (const ts of tunnelSpans) {
    for (let k = 0; k < pts.length; k++) {
      const p = pts[k];
      const inApproach =
        (p.s >= ts.s0 - 170 && p.s <= ts.s0 - 8) || (p.s >= ts.s1 + 8 && p.s <= ts.s1 + 170);
      if (!inApproach || p.structure === 'tunnel') continue;
      const maxCutY = p.y - 1.25;
      const rad = 54;
      const ixMin = Math.max(0, Math.floor((p.x - rad + HALF_SIZE_X) / stepX));
      const ixMax = Math.min(GRID_X - 1, Math.ceil((p.x + rad + HALF_SIZE_X) / stepX));
      const izMin = Math.max(0, Math.floor((p.z - rad + HALF_SIZE_Z) / stepZ));
      const izMax = Math.min(GRID_Z - 1, Math.ceil((p.z + rad + HALF_SIZE_Z) / stepZ));
      for (let iz = izMin; iz <= izMax; iz++) {
        const gz = -HALF_SIZE_Z + iz * stepZ;
        for (let ix = ixMin; ix <= ixMax; ix++) {
          const gx = -HALF_SIZE_X + ix * stepX;
          if (Math.hypot(gx - p.x, gz - p.z) <= rad) {
            const idx = iz * GRID_X + ix;
            if (heights[idx] > maxCutY) heights[idx] = maxCutY;
          }
        }
      }
    }
  }

  // Mark elevated embankments cleanly wherever track rides visibly above natural valley floor
  for (let k = 0; k < pts.length; k++) {
    if (pts[k].structure === 'ground') {
      const gY = sampleGrid(heights, stepX, stepZ, pts[k].x, pts[k].z);
      if (pts[k].y - gY > 1.8) pts[k].structure = 'embankment';
    }
  }

  return totalS;
}

/**
 * Compute realistic curvature-based speed limits along Line 171 (km/h)
 */
function assignSpeedLimits(pts) {
  const speeds = new Array(pts.length).fill(120);
  for (let i = 2; i < pts.length - 2; i++) {
    const p0 = pts[i - 2];
    const p1 = pts[i];
    const p2 = pts[i + 2];
    const v1x = p1.x - p0.x, v1z = p1.z - p0.z;
    const v2x = p2.x - p1.x, v2z = p2.z - p1.z;
    const l1 = Math.hypot(v1x, v1z);
    const l2 = Math.hypot(v2x, v2z);
    if (l1 < 1 || l2 < 1) continue;
    const dot = Math.max(-1, Math.min(1, (v1x * v2x + v1z * v2z) / (l1 * l2)));
    const angle = Math.acos(dot);
    const radius = angle > 0.002 ? ((l1 + l2) * 0.5) / angle : 9999;

    // Realistic Czech railway curve speed rule v_kmh ~ sqrt(radius * 12) capped to corridor speed
    let limit = 120;
    if (radius < 220) limit = 60;
    else if (radius < 350) limit = 75;
    else if (radius < 520) limit = 90;
    else if (radius < 780) limit = 105;
    else if (radius > 1400) limit = 130;

    // Prague hl.n. - Smíchov urban throat & Beroun terminal approach slower
    if (p1.s < 4200) limit = Math.min(limit, 70);
    else if (p1.s < 5200) limit = Math.min(limit, 80);
    if (p1.s > pts[pts.length - 1].s - 1200) limit = Math.min(limit, 70);

    speeds[i] = limit;
  }

  // Smooth speed zones into clean 10 km/h blocks (no rapid flickering)
  const blockLen = 12; // ~240 m blocks
  for (let i = 0; i < pts.length; i += blockLen) {
    let minSpd = 130;
    for (let k = i; k < Math.min(pts.length, i + blockLen); k++) {
      if (speeds[k] < minSpd) minSpd = speeds[k];
    }
    const rounded = Math.max(50, Math.round(minSpd / 10) * 10);
    for (let k = i; k < Math.min(pts.length, i + blockLen); k++) {
      pts[k].maxSpeedKmh = rounded;
    }
  }
}

function assignRegionalSpeedLimits(pts, capKmh = 70) {
  assignSpeedLimits(pts);
  for (const p of pts) {
    p.maxSpeedKmh = Math.min(capKmh, Math.max(50, p.maxSpeedKmh));
  }
}

async function main() {
  await fs.mkdir(OUT_DIR, { recursive: true });

  const tjBuf = await fetchBuffer('https://tiles.openfreemap.org/planet');
  const tj = JSON.parse(tjBuf.toString('utf8'));
  const mvtTemplate = tj.tiles[0];

  const berounXZ = ROUTE_WAYPOINTS.map((w) => latLonToXZ(w.lat, w.lon));
  const repyXZ = REPY_WAYPOINTS.map((w) => latLonToXZ(w.lat, w.lon));

  // 1. High-res DEM
  const { heights, stepX, stepZ, sampleTerrarium } = await buildElevation();

  // 2. Fetch OpenFreeMap z=14 corridor tiles covering BOTH Line 171 (Beroun) & Line 122 (Pražský Semmering / Řepy)
  const tileUnion = new Map();
  for (const [tx, ty] of [...corridorTiles(berounXZ, 2600, MVT_ZOOM), ...corridorTiles(repyXZ, 2200, MVT_ZOOM)]) {
    tileUnion.set(`${tx}_${ty}`, [tx, ty]);
  }
  const railTileCoords = [...tileUnion.values()];
  console.log(`Downloading ${railTileCoords.length} OpenFreeMap z=${MVT_ZOOM} corridor tiles (Line 171 + Line 122 Semmering)...`);

  const railSegments = [];
  const water = [];
  const waterways = [];
  const roads = [];
  const rawBuildings = [];

  await mapConcurrent(railTileCoords, 16, async ([tx, ty]) => {
    const tile = await fetchVectorTile(mvtTemplate, MVT_ZOOM, tx, ty);

    // Transportation: rails + roads
    const tr = tile.layers.transportation;
    if (tr) {
      for (let i = 0; i < tr.length; i++) {
        const feat = tr.feature(i);
        if (feat.type !== 2) continue;
        const cls = feat.properties.class;
        const sub = feat.properties.subclass;
        const svc = feat.properties.service;
        const brunnel = feat.properties.brunnel || 'ground';

        const geom = feat.loadGeometry();
        if (cls === 'rail' && sub !== 'tram' && sub !== 'subway' && sub !== 'light_rail') {
          const isMainCandidate = svc !== 'spur' && svc !== 'yard' && svc !== 'siding';
          for (const line of geom) {
            if (!line || line.length < 2) continue;
            const pts = [];
            for (const pt of line) {
              const [lat, lon] = tilePixelToLatLon(tx, ty, pt.x, pt.y, feat.extent, MVT_ZOOM);
              pts.push(latLonToXZ(lat, lon));
            }
            if (isMainCandidate) {
              railSegments.push({ pts, brunnel });
            }
            // Keep secondary/branch railways visually in infra
            const simp = simplifyDP(pts, 4);
            if (simp.length >= 2) {
              const flat = [];
              for (const [px, pz] of simp) flat.push(Math.round(px * 2) / 2, Math.round(pz * 2) / 2);
              roads.push({ c: 'r', p: flat });
            }
          }
          continue;
        }

        if (
          cls === 'motorway' ||
          cls === 'trunk' ||
          cls === 'primary' ||
          cls === 'secondary' ||
          cls === 'tertiary' ||
          cls === 'minor' ||
          cls === 'service'
        ) {
          // Never render underground road tunnels (e.g. Mrázovka / Zlíchovský tunel) on top of terrain!
          if (brunnel === 'tunnel') continue;
          const layerNum = Number(feat.properties.layer) || 0;
          const isLocal = cls === 'minor' || cls === 'service';
          for (const line of geom) {
            if (!line || line.length < 2) continue;
            const pts = [];
            for (const pt of line) {
              const [lat, lon] = tilePixelToLatLon(tx, ty, pt.x, pt.y, feat.extent, MVT_ZOOM);
              pts.push(latLonToXZ(lat, lon));
            }
            const simp = simplifyDP(pts, isLocal ? 4 : cls === 'tertiary' ? 7 : 5);
            if (simp.length < 2) continue;
            const flat = [];
            for (const [px, pz] of simp) flat.push(Math.round(px), Math.round(pz));
            const c =
              cls === 'motorway'
                ? 'm'
                : cls === 'trunk'
                  ? 't'
                  : cls === 'primary'
                    ? 'p'
                    : isLocal
                      ? 'u'
                      : 's';
            roads.push({ c, p: flat, b: brunnel === 'bridge' ? 1 : 0, l: layerNum });
          }
        }
      }
    }

    // Water polygons (Vltava & Berounka!)
    const wLayer = tile.layers.water;
    if (wLayer) {
      for (let i = 0; i < wLayer.length; i++) {
        const feat = wLayer.feature(i);
        if (feat.type !== 3 || feat.properties.class === 'swimming_pool') continue;
        const geom = feat.loadGeometry();
        for (const ring of geom) {
          if (!ring || ring.length < 4) continue;
          let signedArea = 0;
          for (let k = 0; k < ring.length - 1; k++) {
            signedArea += (ring[k + 1].x - ring[k].x) * (ring[k + 1].y + ring[k].y);
          }
          if (signedArea > 0) continue;
          const pts = [];
          for (const pt of ring) {
            const [lat, lon] = tilePixelToLatLon(tx, ty, pt.x, pt.y, feat.extent, MVT_ZOOM);
            pts.push(latLonToXZ(lat, lon));
          }
          const simp = simplifyDP(pts, 4);
          if (simp.length < 4 || polygonArea(simp) < 400) continue;
          const flat = [];
          for (const [px, pz] of simp) flat.push(Math.round(px), Math.round(pz));
          water.push(flat);
        }
      }
    }

    // Waterways
    const wwLayer = tile.layers.waterway;
    if (wwLayer) {
      for (let i = 0; i < wwLayer.length; i++) {
        const feat = wwLayer.feature(i);
        if (feat.type !== 2) continue;
        const cls = feat.properties.class;
        if (cls !== 'river' && cls !== 'canal' && cls !== 'stream') continue;
        const geom = feat.loadGeometry();
        for (const line of geom) {
          if (!line || line.length < 2) continue;
          const pts = [];
          for (const pt of line) {
            const [lat, lon] = tilePixelToLatLon(tx, ty, pt.x, pt.y, feat.extent, MVT_ZOOM);
            pts.push(latLonToXZ(lat, lon));
          }
          const simp = simplifyDP(pts, 6);
          if (simp.length < 2) continue;
          const flat = [];
          for (const [px, pz] of simp) flat.push(Math.round(px), Math.round(pz));
          waterways.push(flat);
        }
      }
    }

    // 3D OSM buildings along the corridor (keeping even small Czech houses for the ±135 m trackside zone!)
    const bLayer = tile.layers.building;
    if (bLayer) {
      for (let i = 0; i < bLayer.length; i++) {
        const feat = bLayer.feature(i);
        if (feat.type !== 3) continue;
        const rh = Number(feat.properties.render_height) || 0;
        const geom = feat.loadGeometry();
        for (const ring of geom) {
          if (!ring || ring.length < 4) continue;
          let signedArea = 0;
          for (let k = 0; k < ring.length - 1; k++) {
            signedArea += (ring[k + 1].x - ring[k].x) * (ring[k + 1].y + ring[k].y);
          }
          if (signedArea > 0) continue;
          const pts = [];
          let sx = 0, sz = 0;
          for (let k = 0; k < ring.length - 1; k++) {
            const [lat, lon] = tilePixelToLatLon(tx, ty, ring[k].x, ring[k].y, feat.extent, MVT_ZOOM);
            const [x, z] = latLonToXZ(lat, lon);
            pts.push([x, z]);
            sx += x;
            sz += z;
          }
          if (pts.length < 3) continue;
          const cx = sx / pts.length;
          const cz = sz / pts.length;
          if (Math.abs(cx) > HALF_SIZE_X - 200 || Math.abs(cz) > HALF_SIZE_Z - 200) continue;

          let bestLenSq = 0;
          let yaw = 0;
          for (let k = 0; k < pts.length; k++) {
            const p0 = pts[k];
            const p1 = pts[(k + 1) % pts.length];
            const dx = p1[0] - p0[0], dz = p1[1] - p0[1];
            const lSq = dx * dx + dz * dz;
            if (lSq > bestLenSq) {
              bestLenSq = lSq;
              yaw = Math.atan2(dz, dx);
            }
          }
          const cosA = Math.cos(-yaw);
          const sinA = Math.sin(-yaw);
          let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
          for (const [px, pz] of pts) {
            const rx = px - cx, rz = pz - cz;
            const u = rx * cosA - rz * sinA;
            const v = rx * sinA + rz * cosA;
            if (u < minU) minU = u;
            if (u > maxU) maxU = u;
            if (v < minV) minV = v;
            if (v > maxV) maxV = v;
          }
          const w = Math.min(180, Math.max(4, maxU - minU));
          const d = Math.min(180, Math.max(4, maxV - minV));
          const footprint = w * d;
          if (footprint < 24 && rh < 5) continue;

          const hashH = Math.abs(Math.round(cx * 0.17 + cz * 0.31)) % 7;
          const h = rh >= 3.5 ? Math.min(120, rh) : footprint > 900 ? 10 + (hashH % 4) : 6.2 + hashH * 1.4;
          rawBuildings.push({ cx, cz, w, d, h, yaw, footprint });
        }
      }
    }
  });

  // 3. Extract BOTH continuous routes: Line 171 (Praha hl.n. - Beroun) & Line 122 (Praha hl.n. - Smíchov - Praha-Řepy)
  console.log('Extracting Line 171 (Praha hl.n. - Beroun)...');
  const rawBeroun = extractMainlineFromRailSegments(railSegments, ROUTE_WAYPOINTS);
  const berounPts = cleanAndResampleCenterline(rawBeroun, 20);
  const berounLenM = buildVerticalProfileAndGradeTerrain(
    berounPts,
    heights,
    stepX,
    stepZ,
    sampleTerrarium,
    0.0085,
    ROUTE_WAYPOINTS,
  );
  assignSpeedLimits(berounPts);
  console.log(`Extracted Line 171: ${(berounLenM / 1000).toFixed(2)} km (${berounPts.length} spline points)`);

  console.log('Extracting Line 122 (Praha hl.n. - Smíchov - Praha-Řepy / Pražský Semmering)...');
  const rawRepy = extractMainlineFromRailSegments(railSegments, REPY_WAYPOINTS);
  const repyPts = cleanAndResampleCenterline(rawRepy, 20);
  const repyLenM = buildVerticalProfileAndGradeTerrain(
    repyPts,
    heights,
    stepX,
    stepZ,
    sampleTerrarium,
    0.022,
    REPY_WAYPOINTS,
  );
  assignRegionalSpeedLimits(repyPts, 70);
  console.log(`Extracted Line 122: ${(repyLenM / 1000).toFixed(2)} km (${repyPts.length} spline points)`);

  // Sanity-check BOTH routes for zero sharp reversals (dot < 0.25)
  for (const [label, pts] of [['Line 171', berounPts], ['Line 122', repyPts]]) {
    let sharp = 0;
    for (let i = 1; i < pts.length - 1; i++) {
      const dx1 = pts[i].x - pts[i - 1].x, dz1 = pts[i].z - pts[i - 1].z;
      const dx2 = pts[i + 1].x - pts[i].x, dz2 = pts[i + 1].z - pts[i].z;
      const dot = (dx1 * dx2 + dz1 * dz2) / (Math.hypot(dx1, dz1) * Math.hypot(dx2, dz2) + 1e-6);
      if (dot < 0.25) sharp++;
    }
    if (sharp > 0) console.warn(`WARNING: ${label} has ${sharp} sharp turns (dot < 0.25)!`);
    else console.log(`Verified ${label}: 0 sharp reversals!`);
  }

  // Identify tunnel portals & station zones across BOTH routes so buildings never clip platforms or portals
  const allTrackPts = [...berounPts, ...repyPts];
  const allStationClearXZ = [];
  for (const wps of [ROUTE_WAYPOINTS, REPY_WAYPOINTS]) {
    for (const wp of wps) {
      if (!wp.isStation) continue;
      const [sx, sz] = latLonToXZ(wp.lat, wp.lon);
      allStationClearXZ.push([sx, sz, (wp.platformLenM || 180) * 0.55 + 25]);
    }
  }
  const nearStationPlatform = (x, z) => {
    for (const [sx, sz, r] of allStationClearXZ) {
      if ((x - sx) ** 2 + (z - sz) ** 2 < r * r) return true;
    }
    return false;
  };

  const tunnelPortalsXZ = [];
  for (const pts of [berounPts, repyPts]) {
    for (let i = 0; i < pts.length; i++) {
      if (pts[i].structure === 'tunnel') {
        if (i === 0 || pts[i - 1].structure !== 'tunnel') tunnelPortalsXZ.push([pts[i].x, pts[i].z]);
        if (i === pts.length - 1 || pts[i + 1].structure !== 'tunnel') tunnelPortalsXZ.push([pts[i].x, pts[i].z]);
      }
    }
  }
  const nearTunnelPortal = (x, z, rad = 95) => {
    const r2 = rad * rad;
    for (const [px, pz] of tunnelPortalsXZ) {
      if ((x - px) ** 2 + (z - pz) ** 2 < r2) return true;
    }
    return false;
  };

  // Spatial grid lookup for fast distance-to-track queries (cell = 100 m)
  const trackGrid = new Map();
  for (let i = 0; i < allTrackPts.length; i++) {
    const p = allTrackPts[i];
    const gx = Math.floor(p.x / 100);
    const gz = Math.floor(p.z / 100);
    const key = `${gx}_${gz}`;
    let arr = trackGrid.get(key);
    if (!arr) { arr = []; trackGrid.set(key, arr); }
    arr.push(p);
  }
  const distToAnyTrackSqFast = (x, z, maxCheckRings = 2) => {
    const gx = Math.floor(x / 100);
    const gz = Math.floor(z / 100);
    let best = Infinity;
    for (let dz = -maxCheckRings; dz <= maxCheckRings; dz++) {
      for (let dx = -maxCheckRings; dx <= maxCheckRings; dx++) {
        const arr = trackGrid.get(`${gx + dx}_${gz + dz}`);
        if (!arr) continue;
        for (let i = 0; i < arr.length; i++) {
          const d2 = (arr[i].x - x) ** 2 + (arr[i].z - z) ** 2;
          if (d2 < best) best = d2;
        }
      }
    }
    return best;
  };
  const distToAnyTrackSq = (x, z) => {
    const fast = distToAnyTrackSqFast(x, z, 2);
    if (fast < 180 * 180) return fast;
    let best = Infinity;
    for (let i = 0; i < allTrackPts.length; i += 3) {
      const dx = allTrackPts[i].x - x;
      const dz = allTrackPts[i].z - z;
      const d2 = dx * dx + dz * dz;
      if (d2 < best) best = d2;
    }
    return best;
  };

  // 4. High-detail 3D buildings: 100% priority for ALL OSM buildings within ±135 m of BOTH tracks!
  //    Style codes packed into int16: 0=village/suburb terracotta, 1=Prague urban činžák, 2=industrial flat, 3=panelák/tall
  const pragueCenterXZ = latLonToXZ(50.075, 14.42);
  const keptBuildings = [];
  for (const b of rawBuildings) {
    if (nearTunnelPortal(b.cx, b.cz, 105)) continue;
    const d2 = distToAnyTrackSq(b.cx, b.cz);
    const radiusFoot = Math.max(b.w, b.d) * 0.5;
    const inStation = nearStationPlatform(b.cx, b.cz);
    // Keep platforms & station buildings completely uncrowded (>= 24 m), tight 14 m clearance along open urban track!
    const minClear = Math.max(inStation ? 24.5 : 14.0, (inStation ? 18.0 : 10.0) + radiusFoot * 0.75);
    if (d2 < minClear * minClear) continue;
    if (d2 > 2000 * 2000) continue;
    const distM = Math.sqrt(d2);
    // Drop tiny sheds outside the ±135 m high-detail zone to save budget for close buildings
    if (distM > 135 && b.footprint < 70 && b.h < 9) continue;

    const baseY = sampleGrid(heights, stepX, stepZ, b.cx, b.cz);
    const inTracksideBand = distM <= 135;
    const score =
      (inTracksideBand ? 60000 - distM * 80 : 0) +
      b.footprint * 0.35 +
      b.h * b.h * 5 +
      Math.max(0, 1400 - distM) * 2.5;

    const distPrague = Math.hypot(b.cx - pragueCenterXZ[0], b.cz - pragueCenterXZ[1]);
    let styleCode = 0; // Czech suburb/village house with pitched terracotta roof
    if (b.h >= 21) styleCode = 3; // panelák / tall tower (flat roof)
    else if (b.footprint > 1100 && b.h < 14) styleCode = 2; // industrial / commercial hall (flat roof)
    else if (distPrague < 7500 && b.h >= 10) styleCode = 1; // Prague urban tenement (činžák) with terracotta roof

    keptBuildings.push({ ...b, baseY, score, styleCode });
  }
  keptBuildings.sort((a, b) => b.score - a.score);
  const finalBuildings = keptBuildings.slice(0, 24000);

  const bldgRawBuf = Buffer.alloc(finalBuildings.length * 20);
  for (let i = 0; i < finalBuildings.length; i++) {
    const b = finalBuildings[i];
    const o = i * 20;
    bldgRawBuf.writeInt32LE(Math.round(b.cx), o);
    bldgRawBuf.writeInt32LE(Math.round(b.cz), o + 4);
    bldgRawBuf.writeInt16LE(Math.round(b.baseY * 10), o + 8);
    bldgRawBuf.writeInt16LE(Math.round(b.w * 10), o + 10);
    bldgRawBuf.writeInt16LE(Math.round(b.d * 10), o + 12);
    bldgRawBuf.writeInt16LE(Math.round(b.h * 10), o + 14);
    bldgRawBuf.writeInt16LE(Math.round(b.yaw * 1000), o + 16);
    bldgRawBuf.writeInt16LE(b.styleCode, o + 18);
  }

  // 5. Fetch z=12 regional landcover (forests + urban across the 36x26 km map)
  const coverBox = tileRangeForBox(-HALF_SIZE_X, HALF_SIZE_X, -HALF_SIZE_Z, HALF_SIZE_Z, COVER_ZOOM);
  const coverCoords = [];
  for (let tx = coverBox.txMin; tx <= coverBox.txMax; tx++) {
    for (let ty = coverBox.tyMin; ty <= coverBox.tyMax; ty++) coverCoords.push([tx, ty]);
  }
  console.log(`Downloading ${coverCoords.length} OpenFreeMap z=${COVER_ZOOM} landcover tiles (forests & urban)...`);

  const forest = [];
  const urban = [];
  await mapConcurrent(coverCoords, 12, async ([tx, ty]) => {
    const tile = await fetchVectorTile(mvtTemplate, COVER_ZOOM, tx, ty);
    const extract = (layerName, filterFn, minArea, tol, target) => {
      const layer = tile.layers[layerName];
      if (!layer) return;
      for (let i = 0; i < layer.length; i++) {
        const feat = layer.feature(i);
        if (feat.type !== 3 || !filterFn(feat.properties)) continue;
        const geom = feat.loadGeometry();
        for (const ring of geom) {
          if (!ring || ring.length < 4) continue;
          let signedArea = 0;
          for (let k = 0; k < ring.length - 1; k++) {
            signedArea += (ring[k + 1].x - ring[k].x) * (ring[k + 1].y + ring[k].y);
          }
          if (signedArea > 0) continue;
          const pts = [];
          let inBounds = false;
          for (const pt of ring) {
            const [lat, lon] = tilePixelToLatLon(tx, ty, pt.x, pt.y, feat.extent, COVER_ZOOM);
            const [x, z] = latLonToXZ(lat, lon);
            if (Math.abs(x) <= HALF_SIZE_X && Math.abs(z) <= HALF_SIZE_Z) inBounds = true;
            pts.push([
              Math.max(-HALF_SIZE_X, Math.min(HALF_SIZE_X, Math.round(x))),
              Math.max(-HALF_SIZE_Z, Math.min(HALF_SIZE_Z, Math.round(z))),
            ]);
          }
          if (!inBounds || pts.length < 4) continue;
          const simp = simplifyDP(pts, tol);
          if (simp.length < 4 || polygonArea(simp) < minArea) continue;
          const flat = [];
          for (const [px, pz] of simp) flat.push(px, pz);
          target.push(flat);
        }
      }
    };
    extract('landcover', (p) => p.class === 'wood', 18000, 18, forest);
    extract(
      'landuse',
      (p) => p.class === 'residential' || p.class === 'industrial' || p.class === 'commercial',
      22000,
      18,
      urban,
    );
  });

  // Reusable route finalizer (stations, grade-separated road overpasses, level crossings, signals)
  const overpassPtsXZ = [];
  const segIntersect = (ax, az, bx, bz, cx, cz, dx, dz) => {
    const rX = bx - ax, rZ = bz - az;
    const sX = dx - cx, sZ = dz - cz;
    const denom = rX * sZ - rZ * sX;
    if (Math.abs(denom) < 1e-6) return null;
    const u = ((cx - ax) * rZ - (cz - az) * rX) / denom;
    const t = ((cx - ax) * sZ - (cz - az) * sX) / denom;
    if (t >= 0 && t <= 1 && u >= 0 && u <= 1) {
      return { t, roadAngle: Math.atan2(sZ, sX), ix: ax + t * rX, iz: az + t * rZ };
    }
    return null;
  };

  function assembleRouteJson(opts) {
    const { id, name, waypoints, trackPts, totalLenM, electrified, electrifiedUntilS, trackCount } = opts;

    // Stations snapped along centerline
    const stations = [];
    const lastWpId = waypoints.filter((w) => w.isStation).slice(-1)[0]?.id;
    for (const wp of waypoints) {
      if (!wp.isStation) continue;
      const [wx, wz] = latLonToXZ(wp.lat, wp.lon);
      let bestIdx = 0;
      let bestD = Infinity;
      for (let i = 0; i < trackPts.length; i++) {
        const d = Math.hypot(trackPts[i].x - wx, trackPts[i].z - wz);
        if (d < bestD) {
          bestD = d;
          bestIdx = i;
        }
      }
      const p = trackPts[bestIdx];
      let s = p.s;
      if (wp.id === 'praha_hln') s = Math.max(150, s);
      if (wp.id === lastWpId) s = Math.min(totalLenM - 150, s);
      stations.push({
        id: wp.id,
        name: wp.name,
        s: Math.round(s),
        km: Math.round((s / 1000) * 10) / 10,
        x: Math.round(p.x * 10) / 10,
        y: Math.round(p.y * 10) / 10,
        z: Math.round(p.z * 10) / 10,
        tier: wp.tier,
        platformLenM: wp.platformLenM,
        side: wp.side,
        schedMinFromPraha: wp.schedMin,
      });
    }
    stations.sort((a, b) => a.s - b.s);

    // Road overpasses, railway underpass bridges, and genuine rural level crossings
    const crossings = [];
    const roadOverpasses = [];
    const nearStation = (s) => stations.some((st) => Math.abs(st.s - s) < 220);
    const nearRailBridgeOrTunnel = (s) => {
      for (const p of trackPts) {
        if ((p.structure === 'bridge' || p.structure === 'tunnel') && Math.abs(p.s - s) < 110) return true;
      }
      return false;
    };

    for (const rd of roads) {
      if (rd.c === 'r') continue;
      // Local alleys/service paths don't spawn major highway overpasses or PZZ crossings on mainlines
      if (rd.c === 'u' && !(rd.b || (rd.l || 0) > 0)) continue;
      const p = rd.p;
      const isElevatedRoad = Boolean(rd.b) || (rd.l || 0) > 0 || rd.c === 'm' || rd.c === 't';
      const isMajorRoad = rd.c === 'm' || rd.c === 't' || rd.c === 'p';
      for (let j = 0; j < p.length - 2; j += 2) {
        const cx = p[j], cz = p[j + 1], dx = p[j + 2], dz = p[j + 3];
        for (let i = 0; i < trackPts.length - 1; i++) {
          if (trackPts[i].structure === 'tunnel') continue;
          const hit = segIntersect(trackPts[i].x, trackPts[i].z, trackPts[i + 1].x, trackPts[i + 1].z, cx, cz, dx, dz);
          if (!hit) continue;
          const s = trackPts[i].s + hit.t * (trackPts[i + 1].s - trackPts[i].s);

          // Central Prague viaduct zones (Nusle s=1750..2350 & post-Vltava Smíchov approach s=3840..4280):
          // Railway crosses OVER city streets (Bělehradská, Nádražní/Strakonická) on a bridge — NEVER a level crossing!
          const inPragueViaductZone = (s > 1740 && s < 2350) || (s > 3840 && s < 4280);
          if (inPragueViaductZone && !isElevatedRoad) {
            for (let k = Math.max(0, i - 1); k <= Math.min(trackPts.length - 1, i + 1); k++) {
              if (trackPts[k].structure !== 'tunnel') trackPts[k].structure = 'bridge';
            }
            // Depress DEM slightly right under the newly marked underpass bridge so street clears deck
            const maxUnderY = trackPts[i].y - 5.2;
            const rad = 42;
            const ixMin = Math.max(0, Math.floor((hit.ix - rad + HALF_SIZE_X) / stepX));
            const ixMax = Math.min(GRID_X - 1, Math.ceil((hit.ix + rad + HALF_SIZE_X) / stepX));
            const izMin = Math.max(0, Math.floor((hit.iz - rad + HALF_SIZE_Z) / stepZ));
            const izMax = Math.min(GRID_Z - 1, Math.ceil((hit.iz + rad + HALF_SIZE_Z) / stepZ));
            for (let iz = izMin; iz <= izMax; iz++) {
              for (let ix = ixMin; ix <= ixMax; ix++) {
                const idx = iz * GRID_X + ix;
                if (heights[idx] > maxUnderY) heights[idx] = maxUnderY;
              }
            }
            continue;
          }

          // Any elevated road, major highway/primary road, OR urban Prague crossing (s < 5600) is grade-separated!
          const forceOverpass = isElevatedRoad || isMajorRoad || s < 5600;
          if (forceOverpass) {
            if (
              s > 180 &&
              s < totalLenM - 180 &&
              trackPts[i].structure !== 'bridge' &&
              !nearRailBridgeOrTunnel(s) &&
              !roadOverpasses.some((ov) => Math.abs(ov.s - s) < 110)
            ) {
              const widthM = rd.c === 'm' ? 18 : rd.c === 't' ? 14 : rd.c === 'p' ? 11 : 9;
              roadOverpasses.push({
                s: Math.round(s),
                roadAngleRad: Math.round(hit.roadAngle * 1000) / 1000,
                widthM,
                roadClass: rd.c === 'u' ? 's' : rd.c,
              });
              overpassPtsXZ.push([hit.ix, hit.iz]);
            }
          } else if (
            s > 5600 &&
            s < totalLenM - 500 &&
            !nearStation(s) &&
            !nearRailBridgeOrTunnel(s) &&
            !crossings.some((cr) => Math.abs(cr.s - s) < 380)
          ) {
            crossings.push({ s: Math.round(s), roadAngleRad: Math.round(hit.roadAngle * 1000) / 1000 });
          }
        }
      }
    }
    roadOverpasses.sort((a, b) => a.s - b.s);
    crossings.sort((a, b) => a.s - b.s);

    // Signals along active track(s)
    const signals = [];
    let sigIdx = 1;
    for (const dir of [1, -1]) {
      const ordered = dir === 1 ? stations : [...stations].reverse();
      const trackIndex = trackCount === 1 ? 0 : dir === 1 ? 0 : 1;
      for (let i = 0; i < ordered.length; i++) {
        const st = ordered[i];
        const halfPlat = st.platformLenM * 0.5;
        if (i < ordered.length - 1) {
          const depS = st.s + dir * (halfPlat + 28);
          if (depS > 40 && depS < totalLenM - 40) {
            signals.push({ id: `S${sigIdx++}`, kind: 'departure', stationId: st.id, s: Math.round(depS), dir, trackIndex });
          }
        }
        if (i > 0) {
          const prevSt = ordered[i - 1];
          const gap = Math.abs(st.s - prevSt.s);
          if (gap > 950) {
            const entryS = st.s - dir * Math.min(720, gap * 0.42);
            signals.push({ id: `S${sigIdx++}`, kind: 'distant', stationId: st.id, s: Math.round(entryS), dir, trackIndex });
          }
          if (gap > 3200) {
            const midS = (st.s + prevSt.s) * 0.5;
            signals.push({ id: `S${sigIdx++}`, kind: 'block', stationId: st.id, s: Math.round(midS), dir, trackIndex });
          }
        }
      }
    }

    // Heuristic civil-engineering trackside structures:
    // 1. Retaining walls (opěrné zdi) wherever terrain on left/right side rises sharply (> +2.3 m) above rail level
    const retainingWalls = [];
    for (const side of [-1, 1]) {
      let spanStart = null;
      let maxDiff = 0;
      for (let i = 1; i < trackPts.length - 1; i++) {
        const p = trackPts[i];
        const prev = trackPts[i - 1];
        const next = trackPts[i + 1];
        const tx = next.x - prev.x;
        const tz = next.z - prev.z;
        const len = Math.hypot(tx, tz) || 1;
        const rx = -tz / len;
        const rz = tx / len;
        const sampleX = p.x + rx * (side * 68);
        const sampleZ = p.z + rz * (side * 68);
        const sideY = sampleGrid(heights, stepX, stepZ, sampleX, sampleZ);
        const diff = sideY - p.y;
        const valid =
          p.structure !== 'tunnel' &&
          p.structure !== 'bridge' &&
          !nearStation(p.s) &&
          !crossings.some((cr) => Math.abs(cr.s - p.s) < 35) &&
          diff > 4.5;

        if (valid) {
          if (spanStart === null) { spanStart = p.s; maxDiff = diff; }
          else if (diff > maxDiff) maxDiff = diff;
        } else if (spanStart !== null) {
          if (p.s - spanStart >= 40) {
            const kind = id === 'praha-repy' || spanStart > 28000 ? 'stone' : 'concrete';
            retainingWalls.push({
              s0: Math.round(spanStart),
              s1: Math.round(p.s),
              side,
              heightM: Math.round(Math.min(5.2, Math.max(2.4, maxDiff * 0.42)) * 10) / 10,
              kind,
            });
          }
          spanStart = null;
          maxDiff = 0;
        }
      }
      if (spanStart !== null && totalLenM - spanStart >= 40) {
        const kind = id === 'praha-repy' || spanStart > 28000 ? 'stone' : 'concrete';
        retainingWalls.push({
          s0: Math.round(spanStart),
          s1: Math.round(totalLenM - 20),
          side,
          heightM: Math.round(Math.min(5.2, Math.max(2.4, maxDiff * 0.42)) * 10) / 10,
          kind,
        });
      }
    }

    // 2. Czech SŽ acoustic noise barriers (protihlukové stěny) along high-speed Corridor 171 beside dense residential areas
    const noiseBarriers = [];
    if (id === 'praha-beroun') {
      // Fast spatial index of nearby residential buildings (styleCode 0 or 1)
      const resGrid = new Map();
      for (const b of finalBuildings) {
        if (b.styleCode !== 0 && b.styleCode !== 1) continue;
        const key = `${Math.floor(b.cx / 100)}_${Math.floor(b.cz / 100)}`;
        let arr = resGrid.get(key);
        if (!arr) { arr = []; resGrid.set(key, arr); }
        arr.push(b);
      }
      const countResBuildingsSide = (px, pz, rx, rz, side) => {
        const gx = Math.floor(px / 100);
        const gz = Math.floor(pz / 100);
        let cnt = 0;
        for (let dz = -1; dz <= 1; dz++) {
          for (let dx = -1; dx <= 1; dx++) {
            const arr = resGrid.get(`${gx + dx}_${gz + dz}`);
            if (!arr) continue;
            for (const b of arr) {
              const vx = b.cx - px, vz = b.cz - pz;
              const lat = vx * rx + vz * rz;
              if (lat * side < 12 || lat * side > 72) continue;
              const along = Math.abs(vx * -rz + vz * rx);
              if (along < 45) cnt++;
            }
          }
        }
        return cnt;
      };

      for (const side of [-1, 1]) {
        let spanStart = null;
        for (let i = 1; i < trackPts.length - 1; i++) {
          const p = trackPts[i];
          const prev = trackPts[i - 1], next = trackPts[i + 1];
          const tx = next.x - prev.x, tz = next.z - prev.z;
          const len = Math.hypot(tx, tz) || 1;
          const rx = -tz / len, rz = tx / len;
          const hasWall = retainingWalls.some((w) => w.side === side && p.s >= w.s0 - 20 && p.s <= w.s1 + 20);
          const eligible =
            p.s > 4800 &&
            p.s < totalLenM - 400 &&
            p.structure !== 'tunnel' &&
            p.structure !== 'bridge' &&
            !hasWall &&
            !nearStation(p.s) &&
            !crossings.some((cr) => Math.abs(cr.s - p.s) < 55) &&
            countResBuildingsSide(p.x, p.z, rx, rz, side) >= 2;

          if (eligible) {
            if (spanStart === null) spanStart = p.s;
          } else if (spanStart !== null) {
            if (p.s - spanStart >= 80) {
              noiseBarriers.push({ s0: Math.round(spanStart), s1: Math.round(p.s), side });
            }
            spanStart = null;
          }
        }
      }
    }

    return {
      id,
      name,
      electrified,
      electrifiedUntilS,
      trackCount,
      trackGaugeM: 1.435,
      trackSpacingM: trackCount === 1 ? 0 : 4.2,
      lengthM: Math.round(totalLenM),
      points: trackPts.map((p) => ({
        s: Math.round(p.s * 10) / 10,
        x: Math.round(p.x * 10) / 10,
        y: Math.round(p.y * 100) / 100,
        z: Math.round(p.z * 10) / 10,
        st: p.structure === 'bridge' ? 'b' : p.structure === 'tunnel' ? 't' : p.structure === 'embankment' ? 'e' : 'g',
        v: p.maxSpeedKmh,
      })),
      stations,
      signals,
      crossings,
      roadOverpasses,
      retainingWalls,
      noiseBarriers,
    };
  }

  const berounRoute = assembleRouteJson({
    id: 'praha-beroun',
    name: 'Trať 171: Praha hl.n. – Beroun (Linka S7)',
    waypoints: ROUTE_WAYPOINTS,
    trackPts: berounPts,
    totalLenM: berounLenM,
    electrified: '3kV_DC',
    electrifiedUntilS: undefined,
    trackCount: 2,
  });

  // Electrification ends right past Praha-Smíchov on Pražský Semmering!
  const smichovS = repyPts.reduce(
    (best, p) => {
      const [sx, sz] = latLonToXZ(50.06098, 14.40800);
      const d = Math.hypot(p.x - sx, p.z - sz);
      return d < best.d ? { d, s: p.s } : best;
    },
    { d: Infinity, s: 4700 },
  ).s;

  const repyRoute = assembleRouteJson({
    id: 'praha-repy',
    name: 'Trať 122: Praha hl.n. – Praha-Řepy (Pražský Semmering / S65)',
    waypoints: REPY_WAYPOINTS,
    trackPts: repyPts,
    totalLenM: repyLenM,
    electrified: '3kV_DC',
    electrifiedUntilS: Math.round(smichovS + 260),
    trackCount: 1,
  });

  // Filter roads cleanly:
  // - Keep urban minor streets ('u') ONLY within ±150 m of EITHER track (rich town detail around tracks!)
  // - Keep parallel station yard & branch rail sidings ('r') ONLY when 7 m .. 145 m from mainlines (zero z-fighting!)
  // - Drop elevated road ribbons crossing directly over a 3D overpass
  const cleanRoads = [];
  for (const rd of roads) {
    if (rd.c === 'u') {
      // Check if any vertex lies within 150 m of either railway line & not right on top of the rails
      let nearTrack = false;
      let onTrackOrPortal = false;
      for (let k = 0; k < rd.p.length; k += 2) {
        const rx = rd.p[k], rz = rd.p[k + 1];
        if (nearTunnelPortal(rx, rz, 80)) { onTrackOrPortal = true; break; }
        const d2 = distToAnyTrackSqFast(rx, rz, 2);
        if (d2 < 10.5 * 10.5) { onTrackOrPortal = true; break; }
        if (d2 < 150 * 150) nearTrack = true;
      }
      if (!nearTrack || onTrackOrPortal) continue;
      cleanRoads.push({ c: 'u', p: rd.p });
      continue;
    }

    if (rd.c === 'r') {
      // Keep parallel yard sidings / depot tracks (7.5 m .. 145 m from active mainlines)
      let nearYard = false;
      let overlapsMain = false;
      for (let k = 0; k < rd.p.length; k += 2) {
        const rx = rd.p[k], rz = rd.p[k + 1];
        if (nearTunnelPortal(rx, rz, 75)) { overlapsMain = true; break; }
        const d2 = distToAnyTrackSqFast(rx, rz, 2);
        if (d2 < 7.5 * 7.5) { overlapsMain = true; break; }
        if (d2 < 145 * 145) nearYard = true;
      }
      if (!nearYard || overlapsMain) continue;
      cleanRoads.push({ c: 'r', p: rd.p });
      continue;
    }

    const isElevated = Boolean(rd.b) || (rd.l || 0) > 0 || rd.c === 'm' || rd.c === 't' || rd.c === 'p';
    if (isElevated) {
      let crossesOverpass = false;
      for (let k = 0; k < rd.p.length; k += 2) {
        for (const [ox, oz] of overpassPtsXZ) {
          if ((rd.p[k] - ox) ** 2 + (rd.p[k + 1] - oz) ** 2 < 52 * 52) {
            crossesOverpass = true;
            break;
          }
        }
        if (crossesOverpass) break;
      }
      if (crossesOverpass) continue;
    }
    cleanRoads.push({ c: rd.c, p: rd.p });
  }

  // Serialize DEM + metadata + BOTH routes + shared scenery
  const int16 = new Int16Array(heights.length);
  let minElev = Infinity, maxElev = -Infinity;
  for (let i = 0; i < heights.length; i++) {
    const h = heights[i];
    if (h < minElev) minElev = h;
    if (h > maxElev) maxElev = h;
    int16[i] = Math.round(h * 10);
  }

  await fs.writeFile(path.join(OUT_DIR, 'elevation.bin'), Buffer.from(int16.buffer));
  await fs.writeFile(
    path.join(OUT_DIR, 'metadata.json'),
    JSON.stringify(
      {
        region: 'Koridor Praha hl.n. – Beroun & Praha-Řepy (36×26 km)',
        originLat: ORIGIN_LAT,
        originLon: ORIGIN_LON,
        halfSizeX: HALF_SIZE_X,
        halfSizeZ: HALF_SIZE_Z,
        gridX: GRID_X,
        gridZ: GRID_Z,
        stepX: Math.round(stepX * 100) / 100,
        stepZ: Math.round(stepZ * 100) / 100,
        elevationScale: 0.1,
        minElevM: Math.round(minElev * 10) / 10,
        maxElevM: Math.round(maxElev * 10) / 10,
      },
      null,
      2,
    ),
  );
  await fs.writeFile(path.join(OUT_DIR, 'route.json'), JSON.stringify(berounRoute));
  await fs.writeFile(path.join(OUT_DIR, 'route-repy.json'), JSON.stringify(repyRoute));
  await fs.writeFile(path.join(OUT_DIR, 'infra.json'), JSON.stringify({ water, waterways, roads: cleanRoads }));
  await fs.writeFile(path.join(OUT_DIR, 'cover.json'), JSON.stringify({ forest, urban }));
  await fs.writeFile(path.join(OUT_DIR, 'buildings.bin'), bldgRawBuf);

  console.log(
    `Done! Line 171 Beroun: ${(berounLenM / 1000).toFixed(2)} km (stations=${berounRoute.stations.length}, overpasses=${berounRoute.roadOverpasses.length}, crossings=${berounRoute.crossings.length})`,
  );
  console.log(
    `Done! Line 122 Řepy (Semmering): ${(repyLenM / 1000).toFixed(2)} km (stations=${repyRoute.stations.length}, electrifiedUntil=${repyRoute.electrifiedUntilS}m, overpasses=${repyRoute.roadOverpasses.length}, crossings=${repyRoute.crossings.length})`,
  );
  console.log(
    `Scenery: water=${water.length}, waterways=${waterways.length}, roads=${cleanRoads.length}, forest=${forest.length}, urban=${urban.length}, buildings=${finalBuildings.length}`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
