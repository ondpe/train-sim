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
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { PNG } from 'pngjs';
import { PbfReader } from 'pbf';
import { VectorTile } from '@mapbox/vector-tile';
import {
  SUB,
  makeTrackSample,
  rasterizePolygons,
  solveCorridor,
  makeUnifiedSampler,
} from './lib/conform.mjs';
import { buildDetailedYardNetwork } from './lib/yardBuilder.mjs';

const OUT_DIR = path.resolve('public/data/praha-beroun');
const CACHE_DIR = path.resolve('.cache/tiles');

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

let cacheDirReady = false;
async function fetchBuffer(url, retries = 3, useCache = true) {
  let cacheFile = null;
  if (useCache) {
    if (!cacheDirReady) {
      await fs.mkdir(CACHE_DIR, { recursive: true });
      cacheDirReady = true;
    }
    const hash = crypto.createHash('sha1').update(url).digest('hex');
    cacheFile = path.join(CACHE_DIR, hash);
    try {
      return await fs.readFile(cacheFile);
    } catch {
      // cache miss
    }
  }
  let lastErr;
  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': 'CzechTrainSim/0.1 (open-data-builder)' },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
      const buf = Buffer.from(await res.arrayBuffer());
      if (cacheFile) {
        fs.writeFile(cacheFile, buf).catch(() => {});
      }
      return buf;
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

// ============================================================================================
// Railway vertical profile (civil-engineering smoothing, NO destructive DEM grading)
// ============================================================================================
const smoothstep = (t) => {
  const c = Math.max(0, Math.min(1, t));
  return c * c * (3 - 2 * c);
};

/**
 * Smooth long-wavelength vertical profile with flat station plateaus and max grade.
 * `pin` = { y, grade, blendM } pins the start of a branch to the exact junction height & grade.
 */
function buildVerticalProfile(pts, natural, maxGrade, waypoints, pin = null) {
  let totalS = 0;
  for (let i = 0; i < pts.length; i++) {
    if (i > 0) totalS += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].z - pts[i - 1].z);
    pts[i].s = totalS;
    pts[i].rawY = natural(pts[i].x, pts[i].z);
  }

  const stationSpans = [];
  for (const wp of waypoints) {
    if (!wp.isStation) continue;
    const [wx, wz] = latLonToXZ(wp.lat, wp.lon);
    let bestIdx = 0, bestD = Infinity;
    for (let k = 0; k < pts.length; k++) {
      const d = Math.hypot(pts[k].x - wx, pts[k].z - wz);
      if (d < bestD) { bestD = d; bestIdx = k; }
    }
    if (bestD > 400) continue;
    const halfSpan = (wp.platformLenM || 180) * 0.5 + 35;
    stationSpans.push({ s0: pts[bestIdx].s - halfSpan, s1: pts[bestIdx].s + halfSpan, idx: bestIdx });
  }

  const y = pts.map((p) => p.rawY + 1.25);
  let i = 0;
  while (i < pts.length) {
    if (pts[i].structure === 'tunnel' || pts[i].structure === 'bridge') {
      const kind = pts[i].structure;
      const start = Math.max(0, i - 1);
      let end = i;
      while (end < pts.length - 1 && pts[end + 1].structure === kind) end++;
      const spanLen = pts[end].s - pts[start].s;
      const lift = kind === 'bridge' ? (spanLen >= 70 ? 5.2 : 1.0) : 0;
      const y0 = y[start] + lift;
      const y1 = y[Math.min(pts.length - 1, end + 1)] + lift;
      for (let k = start; k <= end; k++) {
        const t = end > start ? (k - start) / (end - start) : 0;
        y[k] = y0 + (y1 - y0) * t;
      }
      i = end + 1;
    } else i++;
  }

  const relax = (arr, passes, a = 0.25) => {
    let cur = arr;
    for (let it = 0; it < passes; it++) {
      const next = [...cur];
      for (let k = 1; k < cur.length - 1; k++) next[k] = cur[k - 1] * a + cur[k] * (1 - 2 * a) + cur[k + 1] * a;
      cur = next;
    }
    return cur;
  };

  // Scale smoothing passes by sample spacing so wavelength is ~850 m regardless of step
  const avgStep = totalS / Math.max(1, pts.length - 1);
  const passes = Math.round(180 * (20 / avgStep) ** 2);
  let smoothY = relax(y, Math.min(900, passes));

  for (let pass = 0; pass < 6; pass++) {
    for (const st of stationSpans) {
      const targetY = smoothY[st.idx];
      for (let k = 0; k < pts.length; k++) {
        if (pts[k].s >= st.s0 && pts[k].s <= st.s1) smoothY[k] = smoothY[k] * 0.25 + targetY * 0.75;
      }
    }
    smoothY = relax(smoothY, Math.round(12 * (20 / avgStep) ** 2));
  }

  const enforceGrade = () => {
    for (let pass = 0; pass < 12; pass++) {
      for (let k = 1; k < smoothY.length; k++) {
        const maxDy = Math.max(1, pts[k].s - pts[k - 1].s) * maxGrade;
        const dy = smoothY[k] - smoothY[k - 1];
        if (dy > maxDy) smoothY[k] = smoothY[k - 1] + maxDy;
        else if (dy < -maxDy) smoothY[k] = smoothY[k - 1] - maxDy;
      }
      for (let k = smoothY.length - 2; k >= 0; k--) {
        const maxDy = Math.max(1, pts[k + 1].s - pts[k].s) * maxGrade;
        const dy = smoothY[k] - smoothY[k + 1];
        if (dy > maxDy) smoothY[k] = smoothY[k + 1] + maxDy;
        else if (dy < -maxDy) smoothY[k] = smoothY[k + 1] - maxDy;
      }
      smoothY = relax(smoothY, 1, 0.22);
    }
  };
  enforceGrade();

  if (pin) {
    for (let k = 0; k < pts.length; k++) {
      const s = pts[k].s;
      if (s >= pin.blendM) break;
      const b = smoothstep(s / pin.blendM);
      const yPin = pin.y + pin.grade * s;
      smoothY[k] = yPin * (1 - b) + smoothY[k] * b;
    }
  }

  for (let k = 0; k < pts.length; k++) pts[k].y = smoothY[k];

  // Promote deep valley crossings (rail > natural + 12.5 m) to viaducts
  let vi = 0;
  const inSt = (s, m) => stationSpans.some((st) => s >= st.s0 - m && s <= st.s1 + m);
  while (vi < pts.length) {
    if (!inSt(pts[vi].s, 80) && pts[vi].structure !== 'tunnel' && pts[vi].y - pts[vi].rawY > 12.5) {
      let ve = vi;
      while (
        ve < pts.length - 1 &&
        pts[ve + 1].structure !== 'tunnel' &&
        pts[ve + 1].y - pts[ve + 1].rawY > 10.0 &&
        !inSt(pts[ve + 1].s, 60)
      ) ve++;
      if (pts[ve].s - pts[vi].s >= 40) for (let k = vi; k <= ve; k++) pts[k].structure = 'bridge';
      vi = ve + 1;
    } else vi++;
  }

  for (const p of pts) {
    if (p.structure === 'ground' && p.y - p.rawY > 1.8) p.structure = 'embankment';
  }
  return totalS;
}

// ============================================================================================
// Shared network: trunk (Praha hl.n. – Smíchov – Beroun) + branch (Odbočka → Řepy)
// ============================================================================================
const TRACK_HALF = 2.1;
const LANE_BLEND_M = 200;

function makePolySampler(pts) {
  return (s) => {
    let lo = 0, hi = pts.length - 2;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (pts[mid].s <= s) lo = mid;
      else hi = mid - 1;
    }
    const a = pts[lo], b = pts[Math.min(pts.length - 1, lo + 1)];
    const t = b.s > a.s ? Math.max(0, Math.min(1, (s - a.s) / (b.s - a.s))) : 0;
    const tx = b.x - a.x, tz = b.z - a.z;
    const l = Math.hypot(tx, tz) || 1;
    return {
      x: a.x + tx * t,
      y: (a.y ?? 0) + ((b.y ?? 0) - (a.y ?? 0)) * t,
      z: a.z + tz * t,
      tx: tx / l,
      tz: tz / l,
      rx: -tz / l,
      rz: tx / l,
      grade: b.s > a.s ? ((b.y ?? 0) - (a.y ?? 0)) / (b.s - a.s) : 0,
      structure: t < 0.5 ? a.structure : b.structure,
      v: t < 0.5 ? a.maxSpeedKmh : b.maxSpeedKmh,
    };
  };
}

function projectOnPolyline(pts, x, z) {
  let best = { d: Infinity, s: 0, lat: 0 };
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i], b = pts[i + 1];
    const vx = b.x - a.x, vz = b.z - a.z;
    const l2 = vx * vx + vz * vz;
    if (l2 < 1e-6) continue;
    let t = ((x - a.x) * vx + (z - a.z) * vz) / l2;
    t = Math.max(0, Math.min(1, t));
    const qx = a.x + vx * t, qz = a.z + vz * t;
    const d = Math.hypot(x - qx, z - qz);
    if (d < best.d) {
      const l = Math.sqrt(l2);
      best = { d, s: a.s + (b.s - a.s) * t, lat: ((x - qx) * -vz + (z - qz) * vx) / l };
    }
  }
  return best;
}

/**
 * Build the branch geometry so it physically leaves track A of the double-track trunk with
 * C1 tangent continuity (real switch), then blends smoothly onto the real OSM Semmering line.
 */
function buildBranchFromTrunk(trunk, repy, minJunctionS) {
  const proj = repy.map((p) => projectOnPolyline(trunk, p.x, p.z));
  let kStart = 0;
  for (let k = 0; k < repy.length; k++) if (proj[k].s >= minJunctionS - 400) { kStart = k; break; }
  let iDiv = -1;
  for (let k = kStart; k < repy.length - 6; k++) {
    let ok = true;
    for (let m = 0; m < 5; m++) if (proj[k + m].d < 9) ok = false;
    if (ok && proj[k].s > minJunctionS - 200) { iDiv = k; break; }
  }
  if (iDiv === -1) throw new Error('Branch divergence not found');
  const sDiv = proj[iDiv].s;
  const side = proj[Math.min(repy.length - 1, iDiv + 4)].lat >= 0 ? 1 : -1;
  const sJ = Math.max(minJunctionS, sDiv - 160);
  console.log(`  Branch divergence at trunk s=${sDiv.toFixed(0)} m (side ${side > 0 ? 'right' : 'left'}), junction switch at s=${sJ.toFixed(0)} m`);

  let kJ = kStart;
  for (let k = kStart; k < repy.length; k++) if (proj[k].s >= sJ) { kJ = k; break; }
  const bPts = [];
  let acc = 0;
  for (let k = kJ; k < repy.length; k++) {
    if (k > kJ) acc += Math.hypot(repy[k].x - repy[k - 1].x, repy[k].z - repy[k - 1].z);
    bPts.push({ x: repy[k].x, z: repy[k].z, s: acc, structure: repy[k].structure || 'ground' });
  }
  const B = makePolySampler(bPts);
  const T = makePolySampler(trunk);
  const U = acc;
  const Lb = Math.max(280, sDiv - sJ + 220);

  const out = [];
  for (let u = 0; u <= U + 1e-6; u += 10) {
    const b = B(Math.min(U, u));
    let x = b.x, z = b.z;
    if (u < Lb) {
      const t = T(sJ + u);
      const ax = t.x + t.rx * side * TRACK_HALF;
      const az = t.z + t.rz * side * TRACK_HALF;
      const w = smoothstep(u / Lb);
      x = ax * (1 - w) + b.x * w;
      z = az * (1 - w) + b.z * w;
    }
    out.push({ x, z, structure: b.structure });
  }
  // Light curve polishing beyond the switch (start stays pinned to the trunk tangent)
  for (let it = 0; it < 8; it++) {
    const nx = out.map((p) => p.x), nz = out.map((p) => p.z);
    for (let k = 1; k < out.length - 1; k++) {
      if (k * 10 < 90) continue;
      nx[k] = out[k - 1].x * 0.25 + out[k].x * 0.5 + out[k + 1].x * 0.25;
      nz[k] = out[k - 1].z * 0.25 + out[k].z * 0.5 + out[k + 1].z * 0.25;
    }
    out.forEach((p, k) => { p.x = nx[k]; p.z = nz[k]; });
  }
  return { sJ, side, pts: out };
}

function densifyTrack(pts, step, halfSp) {
  const out = [];
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i], b = pts[i + 1];
    const len = Math.hypot(b.x - a.x, b.z - a.z);
    const n = Math.max(1, Math.ceil(len / step));
    for (let k = 0; k < n; k++) {
      const t = k / n;
      let st;
      if (a.structure === b.structure) {
        st = a.structure;
      } else if (a.structure === 'tunnel' || b.structure === 'tunnel') {
        st = k === 0 && a.structure === 'tunnel' ? 'tunnel' : 'ground';
      } else {
        st = t < 0.5 ? a.structure : b.structure;
      }
      out.push(
        makeTrackSample(
          a.x + (b.x - a.x) * t,
          a.y + (b.y - a.y) * t,
          a.z + (b.z - a.z) * t,
          stCode(st),
          halfSp,
          { s: a.s + (b.s - a.s) * t },
        ),
      );
    }
  }
  const l = pts[pts.length - 1];
  out.push(makeTrackSample(l.x, l.y, l.z, stCode(l.structure), halfSp, { s: l.s }));
  return out;
}

function stCode(structure) {
  return structure === 'bridge' ? 'b' : structure === 'tunnel' ? 't' : structure === 'embankment' ? 'e' : 'g';
}

const segIntersect = (ax, az, bx, bz, cx, cz, dx, dz) => {
  const rX = bx - ax, rZ = bz - az;
  const sX = dx - cx, sZ = dz - cz;
  const denom = rX * sZ - rZ * sX;
  if (Math.abs(denom) < 1e-6) return null;
  const u = ((cx - ax) * rZ - (cz - az) * rX) / denom;
  const t = ((cx - ax) * sZ - (cz - az) * sX) / denom;
  if (t >= 0 && t <= 1 && u >= 0 && u <= 1) {
    return { t, roadAngle: Math.atan2(sZ, sX), ix: ax + t * rX, iz: az + t * rZ, sX, sZ };
  }
  return null;
};

const ROAD_HALF_W = { m: 10.5, t: 7.5, p: 5.2, s: 3.6, u: 2.6 };

/**
 * Deterministic grade-separation classifier for every road × rail intersection:
 *  - road on bridge / layer>0, motorway/trunk/primary, or rail in a cutting → OVERPASS (nadjezd)
 *  - rail ≥ 3.4 m above the natural ground (embankment) or Prague viaduct zones → UNDERPASS (podjezd):
 *    a short railway bridge is marked and a road trench with 10 % ramps is carved under it
 *  - rail at grade, local/secondary rural road, away from stations/structures → LEVEL CROSSING (přejezd)
 */
function classifyRoadCrossings(trackPts, roads, natural, opts) {
  const { totalLenM, halfSp, urbanUntilS, viaductZones = [], stationsS = [], allUrban = false } = opts;
  const crossings = [];
  const overpasses = [];
  const underpasses = [];
  const nearStation = (s) => stationsS.some((ss) => Math.abs(ss - s) < 220);
  const nearStructure = (s, kinds, m) => trackPts.some((p) => kinds.includes(p.structure) && Math.abs(p.s - s) < m);

  for (const rd of roads) {
    if (rd.c === 'r') continue;
    const isElevatedRoad = Boolean(rd.b) || (rd.l || 0) > 0;
    if (rd.c === 'u' && !isElevatedRoad) continue;
    const isMajor = rd.c === 'm' || rd.c === 't' || rd.c === 'p';
    const p = rd.p;
    for (let j = 0; j < p.length - 2; j += 2) {
      const cx = p[j], cz = p[j + 1], dx = p[j + 2], dz = p[j + 3];
      for (let i = 0; i < trackPts.length - 1; i++) {
        const A = trackPts[i], Bp = trackPts[i + 1];
        if (A.structure === 'tunnel' || Bp.structure === 'tunnel') continue;
        const hit = segIntersect(A.x, A.z, Bp.x, Bp.z, cx, cz, dx, dz);
        if (!hit) continue;
        const s = A.s + hit.t * (Bp.s - A.s);
        if (s < 60 || s > totalLenM - 60) continue;
        const railY = A.y + hit.t * (Bp.y - A.y);
        const nat = natural(hit.ix, hit.iz);
        const h = railY - nat;
        const rl = Math.hypot(hit.sX, hit.sZ) || 1;
        const rdx = hit.sX / rl, rdz = hit.sZ / rl;
        const tl = Math.hypot(Bp.x - A.x, Bp.z - A.z) || 1;
        const sinA = Math.abs(((Bp.x - A.x) / tl) * rdz - ((Bp.z - A.z) / tl) * rdx);
        const halfW = ROAD_HALF_W[rd.c] ?? 3.6;
        const onBridge = A.structure === 'bridge' || Bp.structure === 'bridge';
        const inViaductZone = viaductZones.some(([a, b]) => s > a && s < b);

        // A) Road passes UNDER the railway
        if (!isElevatedRoad && (onBridge || inViaductZone || h >= 3.4)) {
          if (underpasses.some((u) => Math.hypot(u.x - hit.ix, u.z - hit.iz) < 25)) continue;
          const spanHalf = Math.min(28, Math.max(10, (halfW + 3.5) / Math.max(0.35, sinA)));
          if (!onBridge) {
            for (const tp of trackPts) {
              if (Math.abs(tp.s - s) <= spanHalf && tp.structure !== 'tunnel') tp.structure = 'bridge';
            }
          }
          underpasses.push({
            s,
            x: hit.ix,
            z: hit.iz,
            dx: rdx,
            dz: rdz,
            halfW,
            flatHalf: (halfSp + 7) / Math.max(0.35, sinA),
            floorY: railY - 6.3,
          });
          continue;
        }

        // B) Road passes OVER the railway (nadjezd)
        const urban = allUrban || s < urbanUntilS;
        if (isElevatedRoad || isMajor || urban || h < -3.0) {
          if (onBridge || nearStructure(s, ['bridge', 'tunnel'], 60)) continue;
          if (overpasses.some((ov) => Math.abs(ov.s - s) < 110)) continue;
          const deckDy = Math.max(7.45, nat - railY + 0.6);
          overpasses.push({
            s: Math.round(s),
            roadAngleRad: Math.round(hit.roadAngle * 1000) / 1000,
            widthM: rd.c === 'm' ? 18 : rd.c === 't' ? 14 : rd.c === 'p' ? 11 : 9,
            roadClass: rd.c === 'u' ? 's' : rd.c,
            deckDy: Math.round(deckDy * 100) / 100,
            ramps: deckDy - (nat - railY) > 3.0,
            x: hit.ix,
            z: hit.iz,
          });
          continue;
        }

        // C) Level crossing (přejezd) — rural at-grade only
        if (
          Math.abs(h) < 2.5 &&
          !nearStation(s) &&
          !nearStructure(s, ['bridge', 'tunnel'], 110) &&
          s < totalLenM - 500 &&
          !crossings.some((cr) => Math.abs(cr.s - s) < 380)
        ) {
          crossings.push({ s: Math.round(s), roadAngleRad: Math.round(hit.roadAngle * 1000) / 1000, x: hit.ix, z: hit.iz });
        }
      }
    }
  }
  overpasses.sort((a, b) => a.s - b.s);
  crossings.sort((a, b) => a.s - b.s);
  return { crossings, overpasses, underpasses };
}

function snapStations(waypoints, trackPts, totalLenM, filter = () => true) {
  const out = [];
  const stationWps = waypoints.filter((w) => w.isStation);
  const lastId = stationWps[stationWps.length - 1]?.id;
  for (const wp of stationWps) {
    if (!filter(wp)) continue;
    const [wx, wz] = latLonToXZ(wp.lat, wp.lon);
    let bestIdx = 0, bestD = Infinity;
    for (let i = 0; i < trackPts.length; i++) {
      const d = Math.hypot(trackPts[i].x - wx, trackPts[i].z - wz);
      if (d < bestD) { bestD = d; bestIdx = i; }
    }
    const p = trackPts[bestIdx];
    let s = p.s;
    if (wp.id === 'praha_hln') s = Math.max(150, s);
    if (wp.id === lastId) s = Math.min(totalLenM - 150, s);
    out.push({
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
  out.sort((a, b) => a.s - b.s);
  return out;
}

function buildSignals(stations, totalLenM) {
  const signals = [];
  let sigIdx = 1;
  for (const dir of [1, -1]) {
    const ordered = dir === 1 ? stations : [...stations].reverse();
    const trackIndex = dir === 1 ? 0 : 1;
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
          signals.push({ id: `S${sigIdx++}`, kind: 'distant', stationId: st.id, s: Math.round(st.s - dir * Math.min(720, gap * 0.42)), dir, trackIndex });
        }
        if (gap > 3200) {
          signals.push({ id: `S${sigIdx++}`, kind: 'block', stationId: st.id, s: Math.round((st.s + prevSt.s) * 0.5), dir, trackIndex });
        }
      }
    }
  }
  return signals;
}

/** Retaining walls where the solved terrain rises steeply right beside the ditch */
function buildRetainingWalls(trackPts, H, halfSp, stationsS, crossings, stoneFromS) {
  const walls = [];
  for (const side of [-1, 1]) {
    let spanStart = null, maxDiff = 0;
    const flush = (sEnd) => {
      if (spanStart !== null && sEnd - spanStart >= 40) {
        walls.push({
          s0: Math.round(spanStart),
          s1: Math.round(sEnd),
          side,
          heightM: Math.round(Math.min(5.5, Math.max(2.2, maxDiff - 0.3)) * 10) / 10,
          kind: spanStart >= stoneFromS ? 'stone' : 'concrete',
        });
      }
      spanStart = null;
      maxDiff = 0;
    };
    for (let i = 1; i < trackPts.length - 1; i++) {
      const p = trackPts[i], prev = trackPts[i - 1], next = trackPts[i + 1];
      const tx = next.x - prev.x, tz = next.z - prev.z;
      const len = Math.hypot(tx, tz) || 1;
      const rx = -tz / len, rz = tx / len;
      const lat = side * (halfSp + 7.5);
      const diff = H(p.x + rx * lat, p.z + rz * lat) - p.y;
      const valid =
        p.structure !== 'tunnel' &&
        p.structure !== 'bridge' &&
        !stationsS.some((ss) => Math.abs(ss - p.s) < 180) &&
        !crossings.some((cr) => Math.abs(cr.s - p.s) < 35) &&
        diff > 2.6;
      if (valid) {
        if (spanStart === null) spanStart = p.s;
        maxDiff = Math.max(maxDiff, diff);
      } else flush(p.s);
    }
    flush(trackPts[trackPts.length - 1].s);
  }
  return walls;
}

function serializePoints(trackPts) {
  return trackPts.map((p) => ({
    s: Math.round(p.s * 10) / 10,
    x: Math.round(p.x * 100) / 100,
    y: Math.round(p.y * 100) / 100,
    z: Math.round(p.z * 100) / 100,
    st: stCode(p.structure),
    v: p.maxSpeedKmh,
  }));
}

// ============================================================================================
// Main
// ============================================================================================
async function main() {
  await fs.mkdir(OUT_DIR, { recursive: true });

  const tjBuf = await fetchBuffer('https://tiles.openfreemap.org/planet', 3, false);
  const tj = JSON.parse(tjBuf.toString('utf8'));
  const mvtTemplate = tj.tiles[0];

  const berounXZ = ROUTE_WAYPOINTS.map((w) => latLonToXZ(w.lat, w.lon));
  const repyXZ = REPY_WAYPOINTS.map((w) => latLonToXZ(w.lat, w.lon));

  // 1. Regional coarse DEM (natural, never bulldozed)
  const { heights, stepX, stepZ, sampleTerrarium } = await buildElevation();
  const gridInfo = { heights, gridX: GRID_X, gridZ: GRID_Z, stepX, stepZ, halfX: HALF_SIZE_X, halfZ: HALF_SIZE_Z };

  // 2. OpenFreeMap z=14 corridor tiles
  const tileUnion = new Map();
  for (const [tx, ty] of [...corridorTiles(berounXZ, 2600, MVT_ZOOM), ...corridorTiles(repyXZ, 2200, MVT_ZOOM)]) {
    tileUnion.set(`${tx}_${ty}`, [tx, ty]);
  }
  const railTileCoords = [...tileUnion.values()];
  console.log(`Downloading ${railTileCoords.length} OpenFreeMap z=${MVT_ZOOM} corridor tiles...`);

  const railSegments = [];
  const allRawRails = [];
  const osmSwitches = [];
  const water = [];
  const waterways = [];
  const roads = [];
  const rawBuildings = [];

  // 2a. Direct unquantized OSM railway vectors from repo-stored Czech railway PBF (data/osm/cz-railways.osm.pbf)
  const CZ_RAIL_PBF = path.resolve('data/osm/cz-railways.osm.pbf');
  const CORRIDOR_RAIL_GEOJSON = path.resolve('.cache/osm/praha-beroun-rail.geojson');
  let usedDirectOsmRails = false;
  try {
    let geojsonReady = false;
    try {
      await fs.access(CORRIDOR_RAIL_GEOJSON);
      geojsonReady = true;
    } catch {
      try {
        await fs.access(CZ_RAIL_PBF);
        await fs.mkdir(path.dirname(CORRIDOR_RAIL_GEOJSON), { recursive: true });
        const tmpPbf = path.resolve('.cache/osm/praha-beroun-rail.osm.pbf');
        execFileSync('osmium', ['extract', '-b', '14.04,49.90,14.50,50.11', CZ_RAIL_PBF, '-o', tmpPbf, '--overwrite']);
        execFileSync('osmium', ['export', tmpPbf, '-o', CORRIDOR_RAIL_GEOJSON, '--overwrite']);
        geojsonReady = true;
      } catch {
        // Fallback to MVT tiles if osmium / PBF not present
      }
    }
    if (geojsonReady) {
      const gj = JSON.parse(await fs.readFile(CORRIDOR_RAIL_GEOJSON, 'utf8'));
      for (const feat of gj.features) {
        const props = feat.properties || {};
        if (feat.geometry?.type === 'Point' && props.railway === 'switch') {
          const [lon, lat] = feat.geometry.coordinates;
          const [x, z] = latLonToXZ(lat, lon);
          osmSwitches.push({ x, z });
          continue;
        }
        if (feat.geometry?.type === 'LineString' && props.railway === 'rail') {
          const coords = feat.geometry.coordinates;
          if (!coords || coords.length < 2) continue;
          const pts = coords.map(([lon, lat]) => latLonToXZ(lat, lon));
          const isTunnel = props.tunnel === 'yes' || props.tunnel === 'building_passage';
          const isBridge = props.bridge === 'yes' || props.bridge === 'viaduct' || props.bridge === 'trestle';
          const brunnel = isTunnel ? 'tunnel' : isBridge ? 'bridge' : 'ground';
          const svc = props.service || 'main';
          if (!isTunnel) {
            allRawRails.push({ pts, brunnel, svc });
            const simp = simplifyDP(pts, 4);
            if (simp.length >= 2) {
              const flat = [];
              for (const [px, pz] of simp) flat.push(Math.round(px * 2) / 2, Math.round(pz * 2) / 2);
              roads.push({ c: 'r', p: flat });
            }
          }
        }
      }
      usedDirectOsmRails = allRawRails.length > 100;
      console.log(
        `Loaded direct OSM vectors (cz-railways.osm.pbf): ${allRawRails.length} rail ways, ${osmSwitches.length} real switches`,
      );
    }
  } catch (err) {
    console.warn('Direct OSM railway load failed, falling back to MVT tiles:', err);
  }

  await mapConcurrent(railTileCoords, 16, async ([tx, ty]) => {
    const tile = await fetchVectorTile(mvtTemplate, MVT_ZOOM, tx, ty);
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
            const pts = line.map((pt) => latLonToXZ(...tilePixelToLatLon(tx, ty, pt.x, pt.y, feat.extent, MVT_ZOOM)));
            if (isMainCandidate) railSegments.push({ pts, brunnel });
            if (!usedDirectOsmRails && brunnel !== 'tunnel') {
              const fine = simplifyDP(pts, 0.45);
              if (fine.length >= 2) allRawRails.push({ pts: fine, brunnel, svc: svc || 'main' });
              const simp = simplifyDP(pts, 4);
              if (simp.length >= 2) {
                const flat = [];
                for (const [px, pz] of simp) flat.push(Math.round(px * 2) / 2, Math.round(pz * 2) / 2);
                roads.push({ c: 'r', p: flat });
              }
            }
          }
          continue;
        }
        if (['motorway', 'trunk', 'primary', 'secondary', 'tertiary', 'minor', 'service'].includes(cls)) {
          if (brunnel === 'tunnel') continue;
          const layerNum = Number(feat.properties.layer) || 0;
          const isLocal = cls === 'minor' || cls === 'service';
          for (const line of geom) {
            if (!line || line.length < 2) continue;
            const pts = line.map((pt) => latLonToXZ(...tilePixelToLatLon(tx, ty, pt.x, pt.y, feat.extent, MVT_ZOOM)));
            const simp = simplifyDP(pts, isLocal ? 4 : cls === 'tertiary' ? 7 : 5);
            if (simp.length < 2) continue;
            const flat = [];
            for (const [px, pz] of simp) flat.push(Math.round(px), Math.round(pz));
            const c = cls === 'motorway' ? 'm' : cls === 'trunk' ? 't' : cls === 'primary' ? 'p' : isLocal ? 'u' : 's';
            roads.push({ c, p: flat, b: brunnel === 'bridge' ? 1 : 0, l: layerNum });
          }
        }
      }
    }

    const wLayer = tile.layers.water;
    if (wLayer) {
      for (let i = 0; i < wLayer.length; i++) {
        const feat = wLayer.feature(i);
        if (feat.type !== 3 || feat.properties.class === 'swimming_pool') continue;
        for (const ring of feat.loadGeometry()) {
          if (!ring || ring.length < 4) continue;
          let signedArea = 0;
          for (let k = 0; k < ring.length - 1; k++) signedArea += (ring[k + 1].x - ring[k].x) * (ring[k + 1].y + ring[k].y);
          if (signedArea > 0) continue;
          const pts = ring.map((pt) => latLonToXZ(...tilePixelToLatLon(tx, ty, pt.x, pt.y, feat.extent, MVT_ZOOM)));
          const simp = simplifyDP(pts, 4);
          if (simp.length < 4 || polygonArea(simp) < 400) continue;
          const flat = [];
          for (const [px, pz] of simp) flat.push(Math.round(px), Math.round(pz));
          water.push(flat);
        }
      }
    }

    const wwLayer = tile.layers.waterway;
    if (wwLayer) {
      for (let i = 0; i < wwLayer.length; i++) {
        const feat = wwLayer.feature(i);
        if (feat.type !== 2) continue;
        const cls = feat.properties.class;
        if (cls !== 'river' && cls !== 'canal' && cls !== 'stream') continue;
        if ((feat.properties.brunnel || '') === 'tunnel') continue;
        for (const line of feat.loadGeometry()) {
          if (!line || line.length < 2) continue;
          const pts = line.map((pt) => latLonToXZ(...tilePixelToLatLon(tx, ty, pt.x, pt.y, feat.extent, MVT_ZOOM)));
          const simp = simplifyDP(pts, 6);
          if (simp.length < 2) continue;
          const flat = [];
          for (const [px, pz] of simp) flat.push(Math.round(px), Math.round(pz));
          waterways.push(flat);
        }
      }
    }

    const bLayer = tile.layers.building;
    if (bLayer) {
      for (let i = 0; i < bLayer.length; i++) {
        const feat = bLayer.feature(i);
        if (feat.type !== 3) continue;
        const rh = Number(feat.properties.render_height) || 0;
        for (const ring of feat.loadGeometry()) {
          if (!ring || ring.length < 4) continue;
          let signedArea = 0;
          for (let k = 0; k < ring.length - 1; k++) signedArea += (ring[k + 1].x - ring[k].x) * (ring[k + 1].y + ring[k].y);
          if (signedArea > 0) continue;
          const pts = [];
          let sx = 0, sz = 0;
          for (let k = 0; k < ring.length - 1; k++) {
            const [x, z] = latLonToXZ(...tilePixelToLatLon(tx, ty, ring[k].x, ring[k].y, feat.extent, MVT_ZOOM));
            pts.push([x, z]);
            sx += x;
            sz += z;
          }
          if (pts.length < 3) continue;
          const cx = sx / pts.length, cz = sz / pts.length;
          if (Math.abs(cx) > HALF_SIZE_X - 200 || Math.abs(cz) > HALF_SIZE_Z - 200) continue;
          let bestLenSq = 0, yaw = 0;
          for (let k = 0; k < pts.length; k++) {
            const p0 = pts[k], p1 = pts[(k + 1) % pts.length];
            const lSq = (p1[0] - p0[0]) ** 2 + (p1[1] - p0[1]) ** 2;
            if (lSq > bestLenSq) { bestLenSq = lSq; yaw = Math.atan2(p1[1] - p0[1], p1[0] - p0[0]); }
          }
          const cosA = Math.cos(-yaw), sinA = Math.sin(-yaw);
          let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
          for (const [px, pz] of pts) {
            const rx = px - cx, rz = pz - cz;
            const u = rx * cosA - rz * sinA, v = rx * sinA + rz * cosA;
            minU = Math.min(minU, u); maxU = Math.max(maxU, u);
            minV = Math.min(minV, v); maxV = Math.max(maxV, v);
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

  // 3. High-resolution natural DEM (Terrarium z=14, ~6 m px) along BOTH lines
  const natural = await buildHiResNatural([...berounXZ, ...repyXZ], railSegments, heights, stepX, stepZ, sampleTerrarium);

  // 4. SHARED NETWORK — trunk (double-track, electrified) Praha hl.n. – Smíchov – Beroun
  console.log('Extracting trunk Line 171 (Praha hl.n. - Smíchov - Beroun)...');
  const trunkPts = cleanAndResampleCenterline(extractMainlineFromRailSegments(railSegments, ROUTE_WAYPOINTS), 20);
  const trunkLenM = buildVerticalProfile(trunkPts, natural, 0.0085, ROUTE_WAYPOINTS);
  assignSpeedLimits(trunkPts);
  console.log(`  Trunk: ${(trunkLenM / 1000).toFixed(2)} km`);

  const trunkStations = snapStations(ROUTE_WAYPOINTS, trunkPts, trunkLenM);
  const smichov = trunkStations.find((st) => st.id === 'praha_smichov');

  // Branch: Odbočka Smíchov-jih → Hlubočepy → viadukty → Řepy (single-track, non-electrified)
  console.log('Extracting branch Line 122 (Pražský Semmering) and attaching it to the trunk...');
  const repyRaw = cleanAndResampleCenterline(extractMainlineFromRailSegments(railSegments, REPY_WAYPOINTS), 20);
  const minJ = smichov.s + smichov.platformLenM * 0.5 + 175;
  const branch = buildBranchFromTrunk(trunkPts, repyRaw, minJ);
  const sJ = branch.sJ;
  const T = makePolySampler(trunkPts);
  const tJ = T(sJ);
  const branchPts = branch.pts;
  const branchLenM = buildVerticalProfile(branchPts, natural, 0.02, REPY_WAYPOINTS.filter((w) => w.schedMin > 6), {
    y: tJ.y,
    grade: tJ.grade,
    blendM: 520,
  });
  assignRegionalSpeedLimits(branchPts, 70);
  for (const p of branchPts) if (p.s < 140) p.maxSpeedKmh = 40; // diverging switch speed
  console.log(`  Branch: ${(branchLenM / 1000).toFixed(2)} km from junction s=${sJ.toFixed(0)} m`);

  const branchStations = snapStations(REPY_WAYPOINTS, branchPts, branchLenM, (w) => w.schedMin > 6);

  // 5. Road × rail grade separation (marks underpass bridges BEFORE the terrain is solved)
  const tr1 = classifyRoadCrossings(trunkPts, roads, natural, {
    totalLenM: trunkLenM,
    halfSp: TRACK_HALF,
    urbanUntilS: 5600,
    viaductZones: [[1740, 2350], [3840, 4280]],
    stationsS: trunkStations.map((s) => s.s),
  });
  const tr2 = classifyRoadCrossings(branchPts, roads, natural, {
    totalLenM: branchLenM,
    halfSp: 0,
    urbanUntilS: 0,
    allUrban: true,
    stationsS: branchStations.map((s) => s.s),
  });
  console.log(`  Trunk: ${tr1.overpasses.length} overpasses, ${tr1.underpasses.length} underpasses, ${tr1.crossings.length} level crossings`);
  console.log(`  Branch: ${tr2.overpasses.length} overpasses, ${tr2.underpasses.length} underpasses, ${tr2.crossings.length} level crossings`);

  // 6. Constraint tracks for the corridor solver (shared world: trunk + branch)
  const decorate = (samples, stations, halfSp) => {
    const tunnelEnds = [];
    for (let i = 0; i < samples.length; i++) {
      if (samples[i].st === 't' && (i === 0 || samples[i - 1].st !== 't')) tunnelEnds.push(samples[i].s);
      if (samples[i].st === 't' && (i === samples.length - 1 || samples[i + 1].st !== 't')) tunnelEnds.push(samples[i].s);
    }
    const bridgeSpans = [];
    for (let i = 0; i < samples.length; i++) {
      if (samples[i].st === 'b' && (i === 0 || samples[i - 1].st !== 'b')) {
        let e = i;
        while (e < samples.length - 1 && samples[e + 1].st === 'b') e++;
        bridgeSpans.push([samples[i].s, samples[e].s]);
      }
    }
    for (const p of samples) {
      if (p.st === 'b') {
        const sp = bridgeSpans.find(([a, b]) => p.s >= a && p.s <= b);
        p.clr = sp && sp[1] - sp[0] >= 70 ? 4.2 : 6.2;
        continue;
      }
      if (p.st === 't') continue;
      if (tunnelEnds.some((te) => Math.abs(te - p.s) < 70)) {
        p.wCL = p.wCR = halfSp + 7.6;
        p.kC = 3.5;
        p.ditch = 0.15;
      }
      for (const st of stations) {
        if (st.id === 'praha_hln' && p.s <= 435) {
          const t = p.s <= 295 ? 0 : (p.s - 295) / 140;
          const u = t * t * (3 - 2 * t);
          const halfYard = 23.0 * (1 - u) + (halfSp + 7.2) * u;
          p.wFL = p.wCL = Math.max(p.wFL, halfYard);
          p.wFR = p.wCR = Math.max(p.wFR, p.s <= 260 ? 33.0 : halfYard);
          p.ditch = 0;
        } else if (Math.abs(p.s - st.s) < st.platformLenM * 0.5 + 25) {
          p.wFL = p.wFR = p.wCL = p.wCR = halfSp + 7.2;
          p.ditch = 0;
          if (st.tier !== 'halt' && Math.abs(p.s - st.s) < (st.tier === 'major' ? 34 : 22)) p.wFR = p.wCR = halfSp + 21;
        }
      }
    }
    return samples;
  };
  const trunkSamples = decorate(densifyTrack(trunkPts, 10, TRACK_HALF), trunkStations, TRACK_HALF);
  const branchSamples = decorate(densifyTrack(branchPts, 10, 0), branchStations, 0);

  // 7. Landcover (z=12) → rasterized into terrain vertex classes (no floating overlay polygons!)
  const coverBox = tileRangeForBox(-HALF_SIZE_X, HALF_SIZE_X, -HALF_SIZE_Z, HALF_SIZE_Z, COVER_ZOOM);
  const coverCoords = [];
  for (let tx = coverBox.txMin; tx <= coverBox.txMax; tx++) for (let ty = coverBox.tyMin; ty <= coverBox.tyMax; ty++) coverCoords.push([tx, ty]);
  console.log(`Downloading ${coverCoords.length} OpenFreeMap z=${COVER_ZOOM} landcover tiles...`);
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
        for (const ring of feat.loadGeometry()) {
          if (!ring || ring.length < 4) continue;
          let signedArea = 0;
          for (let k = 0; k < ring.length - 1; k++) signedArea += (ring[k + 1].x - ring[k].x) * (ring[k + 1].y + ring[k].y);
          if (signedArea > 0) continue;
          const pts = [];
          let inBounds = false;
          for (const pt of ring) {
            const [x, z] = latLonToXZ(...tilePixelToLatLon(tx, ty, pt.x, pt.y, feat.extent, COVER_ZOOM));
            if (Math.abs(x) <= HALF_SIZE_X && Math.abs(z) <= HALF_SIZE_Z) inBounds = true;
            pts.push([Math.max(-HALF_SIZE_X, Math.min(HALF_SIZE_X, Math.round(x))), Math.max(-HALF_SIZE_Z, Math.min(HALF_SIZE_Z, Math.round(z)))]);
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
    extract('landuse', (p) => p.class === 'residential' || p.class === 'industrial' || p.class === 'commercial', 22000, 18, urban);
  });

  const FX = (GRID_X - 1) * SUB + 1;
  const FZ = (GRID_Z - 1) * SUB + 1;
  const fstep = stepX / SUB;
  const landFine = new Uint8Array(FX * FZ);
  rasterizePolygons(landFine, FX, FZ, -HALF_SIZE_X, -HALF_SIZE_Z, fstep, forest, 1);
  rasterizePolygons(landFine, FX, FZ, -HALF_SIZE_X, -HALF_SIZE_Z, fstep, urban, 2);
  rasterizePolygons(landFine, FX, FZ, -HALF_SIZE_X, -HALF_SIZE_Z, fstep, water, 3);
  const landCoarse = new Uint8Array(GRID_X * GRID_Z);
  for (let iz = 0; iz < GRID_Z; iz++) for (let ix = 0; ix < GRID_X; ix++) landCoarse[iz * GRID_X + ix] = landFine[iz * SUB * FX + ix * SUB];

  // 7b. Extract detailed real-OSM yard tracks, parallel station tracks, branches & turnouts
  const prePortals = [];
  for (const pts of [trunkPts, branchPts]) {
    for (let i = 0; i < pts.length; i++) {
      if (pts[i].st === 't' && (i === 0 || pts[i - 1].st !== 't')) prePortals.push([pts[i].x, pts[i].z]);
      if (pts[i].st === 't' && (i === pts.length - 1 || pts[i + 1].st !== 't')) prePortals.push([pts[i].x, pts[i].z]);
    }
  }
  const nearPortalPre = (x, z, rad = 22) => prePortals.some(([px, pz]) => (x - px) ** 2 + (z - pz) ** 2 < rad * rad);

  console.log(`Extracting real-OSM detailed yard tracks & switches from ${allRawRails.length} raw rail segments...`);
  const yardNet = buildDetailedYardNetwork({
    rawRails: allRawRails,
    osmSwitches,
    trunkPts,
    branchPts,
    trunkStations,
    branchStations,
    natural,
    nearTunnelPortal: nearPortalPre,
  });
  console.log(
    `  Detailed OSM yards: ${yardNet.tracks.length} continuous tracks, ${yardNet.switches.length} real switches, ${yardNet.corridorConstraints.length} grading constraints`,
  );

  // 8. Solve the conforming corridor terrain for the WHOLE shared network + real OSM station yards
  console.log('Solving conforming corridor terrain (shared trunk + branch + real OSM yards)...');
  const t0 = Date.now();
  const solved = solveCorridor({
    tracks: [trunkSamples, branchSamples, ...yardNet.corridorConstraints],
    underpasses: [...tr1.underpasses, ...tr2.underpasses],
    grid: gridInfo,
    natural,
    landFine,
  });
  const H = makeUnifiedSampler(gridInfo, solved);
  console.log(
    `  ${solved.cellList.length} corridor cells (${(solved.cellList.length * SUB * SUB * 2 / 1e6).toFixed(2)} M fine triangles) in ${((Date.now() - t0) / 1000).toFixed(1)} s — fill=${solved.stats.fill}, cut=${solved.stats.cut}, formation=${solved.stats.formation}`,
  );

  // 9. Automated geometric QA of the solved world
  {
    let pokes = 0, worst = 0, worstS = 0;
    for (const [label, samples] of [['trunk', trunkSamples], ['branch', branchSamples]]) {
      for (let i = 1; i < samples.length - 1; i++) {
        const p = samples[i];
        if (p.st === 't' || p.st === 'b') continue;
        const a = samples[i - 1], b = samples[i + 1];
        const tl = Math.hypot(b.x - a.x, b.z - a.z) || 1;
        const rx = -(b.z - a.z) / tl, rz = (b.x - a.x) / tl;
        for (const lat of [-p.halfSp - 1.4, -p.halfSp, 0, p.halfSp, p.halfSp + 1.4]) {
          const h = H(p.x + rx * lat, p.z + rz * lat);
          const over = h - (p.y - 0.2);
          if (over > 0) {
            pokes++;
            if (over > worst) { worst = over; worstS = `${label}@${p.s.toFixed(0)}`; }
          }
        }
      }
    }
    console.log(`  QA: terrain above sleeper level at ${pokes} probe points (worst +${worst.toFixed(2)} m at ${worstS})`);
    let sharp = 0;
    for (const pts of [trunkPts, branchPts]) {
      for (let i = 1; i < pts.length - 1; i++) {
        const dx1 = pts[i].x - pts[i - 1].x, dz1 = pts[i].z - pts[i - 1].z;
        const dx2 = pts[i + 1].x - pts[i].x, dz2 = pts[i + 1].z - pts[i].z;
        const dot = (dx1 * dx2 + dz1 * dz2) / (Math.hypot(dx1, dz1) * Math.hypot(dx2, dz2) + 1e-6);
        if (dot < 0.97) sharp++;
      }
    }
    const b1 = branchPts[1];
    const headJ = Math.atan2(b1.z - branchPts[0].z, b1.x - branchPts[0].x);
    const headT = Math.atan2(tJ.tz, tJ.tx);
    const startA = { x: tJ.x + tJ.rx * branch.side * TRACK_HALF, z: tJ.z + tJ.rz * branch.side * TRACK_HALF };
    console.log(
      `  QA: kinks>14° = ${sharp}, junction Δpos = ${Math.hypot(branchPts[0].x - startA.x, branchPts[0].z - startA.z).toFixed(3)} m, Δheading = ${((Math.abs(headJ - headT) * 180) / Math.PI).toFixed(2)}°, Δy = ${Math.abs(branchPts[0].y - tJ.y).toFixed(3)} m`,
    );
  }

  // 10. Buildings — base height from the unified conformed terrain
  const allTrackPts = [...trunkPts, ...branchPts];
  const tunnelPortalsXZ = [];
  for (const pts of [trunkPts, branchPts]) {
    for (let i = 0; i < pts.length; i++) {
      if (pts[i].structure !== 'tunnel') continue;
      if (i === 0 || pts[i - 1].structure !== 'tunnel') tunnelPortalsXZ.push([pts[i].x, pts[i].z]);
      if (i === pts.length - 1 || pts[i + 1].structure !== 'tunnel') tunnelPortalsXZ.push([pts[i].x, pts[i].z]);
    }
  }
  const nearTunnelPortal = (x, z, rad = 95) => tunnelPortalsXZ.some(([px, pz]) => (x - px) ** 2 + (z - pz) ** 2 < rad * rad);
  const allStationClearXZ = [...trunkStations, ...branchStations].map((st) => [st.x, st.z, st.platformLenM * 0.55 + 25]);
  const nearStationPlatform = (x, z) => allStationClearXZ.some(([sx, sz, r]) => (x - sx) ** 2 + (z - sz) ** 2 < r * r);

  const trackGrid = new Map();
  for (const p of [...trunkSamples, ...branchSamples]) {
    const key = `${Math.floor(p.x / 100)}_${Math.floor(p.z / 100)}`;
    let arr = trackGrid.get(key);
    if (!arr) { arr = []; trackGrid.set(key, arr); }
    arr.push(p);
  }
  const distToAnyTrackSqFast = (x, z, rings = 2) => {
    const gx = Math.floor(x / 100), gz = Math.floor(z / 100);
    let best = Infinity;
    for (let dz = -rings; dz <= rings; dz++) for (let dx = -rings; dx <= rings; dx++) {
      const arr = trackGrid.get(`${gx + dx}_${gz + dz}`);
      if (!arr) continue;
      for (const p of arr) best = Math.min(best, (p.x - x) ** 2 + (p.z - z) ** 2);
    }
    return best;
  };
  const distToAnyTrackSq = (x, z) => {
    const fast = distToAnyTrackSqFast(x, z, 2);
    if (fast < 180 * 180) return fast;
    let best = Infinity;
    for (let i = 0; i < allTrackPts.length; i += 3) best = Math.min(best, (allTrackPts[i].x - x) ** 2 + (allTrackPts[i].z - z) ** 2);
    return best;
  };

  const pragueCenterXZ = latLonToXZ(50.075, 14.42);
  const keptBuildings = [];
  for (const b of rawBuildings) {
    if (nearTunnelPortal(b.cx, b.cz, 105)) continue;
    const d2 = distToAnyTrackSq(b.cx, b.cz);
    const radiusFoot = Math.max(b.w, b.d) * 0.5;
    const inStation = nearStationPlatform(b.cx, b.cz);
    const minClear = Math.max(inStation ? 24.5 : 14.0, (inStation ? 18.0 : 10.0) + radiusFoot * 0.75);
    if (d2 < minClear * minClear || d2 > 2000 * 2000) continue;
    const distM = Math.sqrt(d2);
    if (distM > 135 && b.footprint < 70 && b.h < 9) continue;
    // Seat the house on the LOWEST corner of its footprint so it never floats on a slope
    const c = Math.cos(b.yaw), s = Math.sin(b.yaw);
    let baseY = H(b.cx, b.cz);
    for (const [u, v] of [[-0.5, -0.5], [0.5, -0.5], [0.5, 0.5], [-0.5, 0.5]]) {
      const ox = u * b.w, oz = v * b.d;
      baseY = Math.min(baseY, H(b.cx + ox * c - oz * s, b.cz + ox * s + oz * c));
    }
    const inBand = distM <= 135;
    const score = (inBand ? 60000 - distM * 80 : 0) + b.footprint * 0.35 + b.h * b.h * 5 + Math.max(0, 1400 - distM) * 2.5;
    const distPrague = Math.hypot(b.cx - pragueCenterXZ[0], b.cz - pragueCenterXZ[1]);
    let styleCode = 0;
    if (b.h >= 21) styleCode = 3;
    else if (b.footprint > 1100 && b.h < 14) styleCode = 2;
    else if (distPrague < 7500 && b.h >= 10) styleCode = 1;
    keptBuildings.push({ ...b, baseY, score, styleCode });
  }
  keptBuildings.sort((a, b) => b.score - a.score);
  const finalBuildings = keptBuildings.slice(0, 24000);
  const bldgRawBuf = Buffer.alloc(finalBuildings.length * 20);
  finalBuildings.forEach((b, i) => {
    const o = i * 20;
    bldgRawBuf.writeInt32LE(Math.round(b.cx), o);
    bldgRawBuf.writeInt32LE(Math.round(b.cz), o + 4);
    bldgRawBuf.writeInt16LE(Math.round(b.baseY * 10), o + 8);
    bldgRawBuf.writeInt16LE(Math.round(b.w * 10), o + 10);
    bldgRawBuf.writeInt16LE(Math.round(b.d * 10), o + 12);
    bldgRawBuf.writeInt16LE(Math.round(b.h * 10), o + 14);
    bldgRawBuf.writeInt16LE(Math.round(b.yaw * 1000), o + 16);
    bldgRawBuf.writeInt16LE(b.styleCode, o + 18);
  });

  // 11. Noise barriers along the trunk beside dense residential areas
  const resGrid = new Map();
  for (const b of finalBuildings) {
    if (b.styleCode !== 0 && b.styleCode !== 1) continue;
    const key = `${Math.floor(b.cx / 100)}_${Math.floor(b.cz / 100)}`;
    let arr = resGrid.get(key);
    if (!arr) { arr = []; resGrid.set(key, arr); }
    arr.push(b);
  }
  const countRes = (px, pz, rx, rz, side) => {
    let cnt = 0;
    const gx = Math.floor(px / 100), gz = Math.floor(pz / 100);
    for (let dz = -1; dz <= 1; dz++) for (let dx = -1; dx <= 1; dx++) {
      for (const b of resGrid.get(`${gx + dx}_${gz + dz}`) || []) {
        const vx = b.cx - px, vz = b.cz - pz;
        const lat = (vx * rx + vz * rz) * side;
        if (lat < 12 || lat > 72) continue;
        if (Math.abs(vx * -rz + vz * rx) < 45) cnt++;
      }
    }
    return cnt;
  };
  const trunkWalls = buildRetainingWalls(trunkPts, H, TRACK_HALF, trunkStations.map((s) => s.s), tr1.crossings, 28000);
  const branchWalls = buildRetainingWalls(branchPts, H, 0, branchStations.map((s) => s.s), tr2.crossings, 0);
  const yardPtsFlat = [];
  for (const yt of yardNet.tracks) {
    for (let k = 0; k < yt.p.length; k += 6) yardPtsFlat.push(yt.p[k], yt.p[k + 2]);
  }
  const hasYardOnSide = (px, pz, rx, rz, side) => {
    const cx = px + rx * side * 11;
    const cz = pz + rz * side * 11;
    for (let k = 0; k < yardPtsFlat.length; k += 2) {
      const dx = yardPtsFlat[k] - cx;
      const dz = yardPtsFlat[k + 1] - cz;
      if (dx * dx + dz * dz < 16 * 16) return true;
    }
    return false;
  };
  const noiseBarriers = [];
  for (const side of [-1, 1]) {
    let spanStart = null;
    for (let i = 1; i < trunkPts.length - 1; i++) {
      const p = trunkPts[i], prev = trunkPts[i - 1], next = trunkPts[i + 1];
      const tl = Math.hypot(next.x - prev.x, next.z - prev.z) || 1;
      const rx = -(next.z - prev.z) / tl, rz = (next.x - prev.x) / tl;
      const eligible =
        p.s > 4800 && p.s < trunkLenM - 400 &&
        p.structure !== 'tunnel' && p.structure !== 'bridge' &&
        !trunkWalls.some((w) => w.side === side && p.s >= w.s0 - 20 && p.s <= w.s1 + 20) &&
        !trunkStations.some((st) => Math.abs(st.s - p.s) < 220) &&
        !tr1.crossings.some((cr) => Math.abs(cr.s - p.s) < 55) &&
        Math.abs(p.s - sJ) > 250 &&
        !hasYardOnSide(p.x, p.z, rx, rz, side) &&
        countRes(p.x, p.z, rx, rz, side) >= 2;
      if (eligible) { if (spanStart === null) spanStart = p.s; }
      else if (spanStart !== null) {
        if (p.s - spanStart >= 80) noiseBarriers.push({ s0: Math.round(spanStart), s1: Math.round(p.s), side });
        spanStart = null;
      }
    }
  }

  // 12. Assemble routes
  const stripXZ = (arr) => arr.map(({ x, z, ...rest }) => rest);
  const berounRoute = {
    id: 'praha-beroun',
    name: 'Trať 171: Praha hl.n. – Beroun (Linka S7)',
    electrified: '3kV_DC',
    trackCount: 2,
    trackGaugeM: 1.435,
    trackSpacingM: 4.2,
    lengthM: Math.round(trunkLenM),
    points: serializePoints(trunkPts),
    stations: trunkStations,
    signals: buildSignals(trunkStations, trunkLenM),
    crossings: stripXZ(tr1.crossings),
    roadOverpasses: stripXZ(tr1.overpasses),
    retainingWalls: trunkWalls,
    noiseBarriers,
  };

  // Branch render geometry (physical single track, local s from the junction switch)
  const branchRender = {
    id: 'praha-repy-branch',
    name: 'Trať 122: odbočka Smíchov-jih – Praha-Řepy',
    electrified: 'none',
    trackCount: 1,
    trackGaugeM: 1.435,
    trackSpacingM: 0,
    lengthM: Math.round(branchLenM),
    points: serializePoints(branchPts),
    stations: branchStations,
    signals: [],
    crossings: stripXZ(tr2.crossings),
    roadOverpasses: stripXZ(tr2.overpasses),
    retainingWalls: branchWalls,
    noiseBarriers: [],
  };

  // Logical Line 122 route for physics/timetable: shared trunk s ≤ sJ (identical knots!) + branch.
  // For s > sJ the reference line is offset back towards the trunk centreline by side·2.1·w(s),
  // matched exactly by lane offsets, so track A runs exactly on the physical branch.
  const side = branch.side;
  const repyPts = [];
  for (const p of trunkPts) if (p.s < sJ - 0.5) repyPts.push({ ...p, maxSpeedKmh: Math.min(p.maxSpeedKmh, p.s > sJ - 170 ? 40 : 90) });
  repyPts.push({ x: tJ.x, y: tJ.y, z: tJ.z, s: sJ, structure: tJ.structure, maxSpeedKmh: 40 });
  for (let k = 1; k < branchPts.length; k++) {
    const p = branchPts[k];
    const a = branchPts[Math.max(0, k - 1)], b = branchPts[Math.min(branchPts.length - 1, k + 1)];
    const tl = Math.hypot(b.x - a.x, b.z - a.z) || 1;
    const rx = -(b.z - a.z) / tl, rz = (b.x - a.x) / tl;
    const w = 1 - smoothstep(p.s / LANE_BLEND_M);
    repyPts.push({
      x: p.x - rx * side * TRACK_HALF * w,
      y: p.y,
      z: p.z - rz * side * TRACK_HALF * w,
      s: sJ + p.s,
      structure: p.structure,
      maxSpeedKmh: p.maxSpeedKmh,
    });
  }
  const repyLenM = sJ + branchLenM;
  const repyStations = [
    ...trunkStations.filter((st) => st.id === 'praha_hln' || st.id === 'praha_smichov'),
    ...branchStations.map((st) => ({ ...st, s: Math.round(st.s + sJ), km: Math.round(((st.s + sJ) / 1000) * 10) / 10 })),
  ];
  const sideVal = side * TRACK_HALF;
  const repyRoute = {
    id: 'praha-repy',
    name: 'Trať 122: Praha hl.n. – Praha-Řepy (Pražský Semmering / S65)',
    electrified: '3kV_DC',
    electrifiedUntilS: Math.round(sJ),
    trackCount: 2,
    trackGaugeM: 1.435,
    trackSpacingM: 4.2,
    lengthM: Math.round(repyLenM),
    points: serializePoints(repyPts),
    stations: repyStations,
    signals: buildSignals(repyStations, repyLenM),
    crossings: [],
    roadOverpasses: [],
    lanes: [
      { s: 0, o: [9.5, 9.5] },
      { s: 285, o: [9.5, 9.5] },
      { s: 435, o: [TRACK_HALF, -TRACK_HALF] },
      { s: Math.round(sJ - 150), o: [TRACK_HALF, -TRACK_HALF] },
      { s: Math.round(sJ - 40), o: [sideVal, sideVal] },
      { s: Math.round(sJ), o: [sideVal, sideVal] },
      { s: Math.round(sJ + LANE_BLEND_M), o: [0, 0] },
    ],
    junction: { trunkRouteId: 'praha-beroun', sJunction: Math.round(sJ * 10) / 10, side, branchRouteId: 'praha-repy-branch' },
  };

  // 13. Roads cleanup (keep urban streets near tracks, yard sidings, drop ribbons on overpasses)
  const overpassPtsXZ = [...tr1.overpasses, ...tr2.overpasses].map((o) => [o.x, o.z]);
  const cleanRoads = [];
  for (const rd of roads) {
    if (rd.c === 'u' || rd.c === 'r') {
      const minD = rd.c === 'u' ? 10.5 : 7.5;
      const maxD = rd.c === 'u' ? 150 : 145;
      let near = false, onTrack = false;
      for (let k = 0; k < rd.p.length; k += 2) {
        if (nearTunnelPortal(rd.p[k], rd.p[k + 1], rd.c === 'u' ? 80 : 75)) { onTrack = true; break; }
        const d2 = distToAnyTrackSqFast(rd.p[k], rd.p[k + 1], 2);
        if (d2 < minD * minD) { onTrack = true; break; }
        if (d2 < maxD * maxD) near = true;
      }
      if (near && !onTrack) cleanRoads.push({ c: rd.c, p: rd.p });
      continue;
    }
    const isElevated = Boolean(rd.b) || (rd.l || 0) > 0 || rd.c === 'm' || rd.c === 't' || rd.c === 'p';
    if (isElevated) {
      let crosses = false;
      for (let k = 0; k < rd.p.length && !crosses; k += 2) {
        for (const [ox, oz] of overpassPtsXZ) if ((rd.p[k] - ox) ** 2 + (rd.p[k + 1] - oz) ** 2 < 52 * 52) { crosses = true; break; }
      }
      if (crosses) continue;
    }
    cleanRoads.push({ c: rd.c, p: rd.p });
  }

  // 14. Serialize
  const int16 = new Int16Array(heights.length);
  let minElev = Infinity, maxElev = -Infinity;
  for (let i = 0; i < heights.length; i++) {
    minElev = Math.min(minElev, heights[i]);
    maxElev = Math.max(maxElev, heights[i]);
    int16[i] = Math.round(heights[i] * 10);
  }
  const nCells = solved.cellList.length;
  const V = (SUB + 1) * (SUB + 1);
  const corrBuf = Buffer.alloc(8 + nCells * 4 + nCells * V * 2 + nCells * V);
  corrBuf.writeUInt32LE(nCells, 0);
  corrBuf.writeUInt32LE(SUB, 4);
  solved.cellList.forEach(([ix, iz], k) => {
    corrBuf.writeUInt16LE(ix, 8 + k * 4);
    corrBuf.writeUInt16LE(iz, 8 + k * 4 + 2);
  });
  const hOff = 8 + nCells * 4;
  for (let i = 0; i < nCells * V; i++) {
    corrBuf.writeUInt16LE(Math.max(0, Math.min(65535, Math.round(solved.heights[i] * 100))), hOff + i * 2);
  }
  const kOff = hOff + nCells * V * 2;
  for (let i = 0; i < nCells * V; i++) corrBuf[kOff + i] = solved.kinds[i];

  await fs.writeFile(path.join(OUT_DIR, 'elevation.bin'), Buffer.from(int16.buffer));
  await fs.writeFile(path.join(OUT_DIR, 'corridor.bin'), corrBuf);
  await fs.writeFile(path.join(OUT_DIR, 'landclass.bin'), Buffer.from(landCoarse.buffer));
  await fs.writeFile(
    path.join(OUT_DIR, 'metadata.json'),
    JSON.stringify(
      {
        region: 'Sdílená síť Praha hl.n. – Smíchov – Beroun & Smíchov – Praha-Řepy (36×26 km)',
        originLat: ORIGIN_LAT,
        originLon: ORIGIN_LON,
        halfSizeX: HALF_SIZE_X,
        halfSizeZ: HALF_SIZE_Z,
        gridX: GRID_X,
        gridZ: GRID_Z,
        stepX: Math.round(stepX * 1000) / 1000,
        stepZ: Math.round(stepZ * 1000) / 1000,
        elevationScale: 0.1,
        minElevM: Math.round(minElev * 10) / 10,
        maxElevM: Math.round(maxElev * 10) / 10,
        corridor: { sub: SUB, cells: nCells },
      },
      null,
      2,
    ),
  );
  await fs.writeFile(path.join(OUT_DIR, 'route.json'), JSON.stringify(berounRoute));
  await fs.writeFile(path.join(OUT_DIR, 'route-repy.json'), JSON.stringify({ ...repyRoute, branch: branchRender }));
  await fs.writeFile(
    path.join(OUT_DIR, 'yard-tracks.json'),
    JSON.stringify({ tracks: yardNet.tracks, switches: yardNet.switches, platforms: yardNet.platforms }),
  );
  await fs.writeFile(path.join(OUT_DIR, 'infra.json'), JSON.stringify({ water, waterways, roads: cleanRoads }));
  await fs.writeFile(path.join(OUT_DIR, 'cover.json'), JSON.stringify({ forest, urban }));
  await fs.writeFile(path.join(OUT_DIR, 'buildings.bin'), bldgRawBuf);

  console.log(`Done! Trunk ${(trunkLenM / 1000).toFixed(2)} km, Line 122 ${(repyLenM / 1000).toFixed(2)} km (junction at ${sJ.toFixed(0)} m)`);
  console.log(`Scenery: water=${water.length}, roads=${cleanRoads.length}, forest=${forest.length}, urban=${urban.length}, buildings=${finalBuildings.length}, walls=${trunkWalls.length + branchWalls.length}, barriers=${noiseBarriers.length}`);
}

// ============================================================================================
// High-resolution natural DEM along the rails (Terrarium z=14)
// ============================================================================================
async function buildHiResNatural(waypointsXZ, railSegments, heights, stepX, stepZ, sampleZ12) {
  const Z = 14;
  const keys = new Map();
  const addBox = (x, z, r) => {
    const box = tileRangeForBox(x - r, x + r, z - r, z + r, Z);
    for (let tx = box.txMin; tx <= box.txMax; tx++) for (let ty = box.tyMin; ty <= box.tyMax; ty++) keys.set(`${tx}_${ty}`, [tx, ty]);
  };
  for (let i = 0; i < waypointsXZ.length - 1; i++) {
    const [ax, az] = waypointsXZ[i], [bx, bz] = waypointsXZ[i + 1];
    const n = Math.max(1, Math.ceil(Math.hypot(bx - ax, bz - az) / 300));
    for (let k = 0; k <= n; k++) addBox(ax + ((bx - ax) * k) / n, az + ((bz - az) * k) / n, 1500);
  }
  const coords = [...keys.values()];
  console.log(`Downloading ${coords.length} AWS Terrarium z=${Z} hi-res tiles along the rails...`);
  const tiles = new Map();
  await mapConcurrent(coords, 12, async ([tx, ty]) => {
    try {
      const buf = await fetchBuffer(`https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${Z}/${tx}/${ty}.png`);
      tiles.set(`${tx}_${ty}`, PNG.sync.read(buf));
    } catch {
      /* fall back to z12 */
    }
  });
  return (x, z) => {
    const [lat, lon] = xzToLatLon(x, z);
    const [fx, fy] = latLonToTileFloat(lat, lon, Z);
    const tx = Math.floor(fx), ty = Math.floor(fy);
    const png = tiles.get(`${tx}_${ty}`);
    if (!png) return sampleZ12(lat, lon);
    const u = (fx - tx) * 256 - 0.5;
    const v = (fy - ty) * 256 - 0.5;
    const x0 = Math.max(0, Math.min(255, Math.floor(u)));
    const y0 = Math.max(0, Math.min(255, Math.floor(v)));
    const x1 = Math.min(255, x0 + 1), y1 = Math.min(255, y0 + 1);
    const du = Math.max(0, Math.min(1, u - x0)), dv = Math.max(0, Math.min(1, v - y0));
    const e = (px, py) => {
      const idx = (py * png.width + px) * 4;
      return png.data[idx] * 256 + png.data[idx + 1] + png.data[idx + 2] / 256 - 32768;
    };
    return (e(x0, y0) * (1 - du) + e(x1, y0) * du) * (1 - dv) + (e(x0, y1) * (1 - du) + e(x1, y1) * du) * dv;
  };
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
