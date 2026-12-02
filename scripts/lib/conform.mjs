/**
 * Conforming corridor terrain ("stitched railway corridor").
 *
 * The coarse regional DEM (≈67 m grid) is kept 100 % natural. Every coarse cell that lies within
 * CORRIDOR_RADIUS_M of ANY track (shared by all routes) is replaced by a fine lattice
 * (SUB × SUB quads, ≈6.7 m) whose heights are solved from the railway civil-engineering rules:
 *
 *   - formation band  : ground exactly at formation level (rail top − 0.7 m)
 *   - embankment (fill): lower bound cone  H ≥ f − kE·(d − wF)          (1 : 1.5 grassy slope)
 *   - cutting   (cut) : upper bound cone  H ≤ f − ditch + kC·(d − wC)   (1 : 1.1 soil, 1 : 0.55 rock)
 *   - bridge/viaduct  : upper bound       H ≤ y − clearance + 1.0·(d − wB)  (valley stays natural)
 *   - tunnel          : lower bound       H ≥ y + 9.8 − 0.9·(d − 7.5)   (sealed hill mantle)
 *   - road underpass  : road trench under the rail bridge with 10 % ramps
 *
 * Conflicting bounds (two tracks at different levels, structure transitions, portals) are resolved by
 * "nearest source wins", which yields clean abutments, portal faces and retaining steps.
 * Vertices on the outer boundary of the corridor take the exact coarse DEM value (linear along the
 * coarse edge), so the fine mesh and the coarse mesh are crack-free (no T-junction gaps).
 */

export const SUB = 10;
export const CORRIDOR_RADIUS_M = 92;

const KIND_NATURAL = 0;
const KIND_FILL = 1;
const KIND_CUT = 2;
const KIND_FORMATION = 3;

/** Per-sample civil parameters for a densified track sample */
export function makeTrackSample(x, y, z, st, halfSp, extra = {}) {
  return {
    x,
    y,
    z,
    st, // 'g' | 'e' | 'b' | 't'
    halfSp,
    wFL: halfSp + 3.2,
    wFR: halfSp + 3.2,
    wCL: halfSp + 5.4,
    wCR: halfSp + 5.4,
    ditch: 0.45,
    kC: null, // null = auto (soil/rock by depth)
    clr: 6.2,
    ...extra,
  };
}

/**
 * Build segment list + spatial hash from a set of densified tracks (arrays of samples).
 */
function buildSegmentIndex(tracks, cell = 50) {
  const segs = [];
  for (const tr of tracks) {
    for (let i = 0; i < tr.length - 1; i++) {
      const a = tr[i];
      const b = tr[i + 1];
      const vx = b.x - a.x;
      const vz = b.z - a.z;
      const l2 = vx * vx + vz * vz;
      if (l2 < 1e-4) continue;
      segs.push({ a, b, vx, vz, l2, len: Math.sqrt(l2) });
    }
  }
  const grid = new Map();
  const R = CORRIDOR_RADIUS_M + 10;
  segs.forEach((sg, idx) => {
    const minX = Math.min(sg.a.x, sg.b.x) - R;
    const maxX = Math.max(sg.a.x, sg.b.x) + R;
    const minZ = Math.min(sg.a.z, sg.b.z) - R;
    const maxZ = Math.max(sg.a.z, sg.b.z) + R;
    for (let gx = Math.floor(minX / cell); gx <= Math.floor(maxX / cell); gx++) {
      for (let gz = Math.floor(minZ / cell); gz <= Math.floor(maxZ / cell); gz++) {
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
  return {
    segs,
    query(x, z) {
      return grid.get(Math.floor(x / cell) * 100003 + Math.floor(z / cell)) || [];
    },
  };
}

/**
 * Evaluate the unified railway-conforming height at (x, z).
 * Returns { h, kind, dTrack }.
 */
function evalConstraints(index, underpasses, x, z, nat) {
  const cand = index.query(x, z);
  let lo = -Infinity;
  let loD = Infinity;
  let up = Infinity;
  let upD = Infinity;
  let dTrack = Infinity;
  let formationBand = false;
  let formationY = 0;

  for (let ci = 0; ci < cand.length; ci++) {
    const sg = index.segs[cand[ci]];
    const a = sg.a;
    const b = sg.b;
    let t = ((x - a.x) * sg.vx + (z - a.z) * sg.vz) / sg.l2;
    if (t < 0) t = 0;
    else if (t > 1) t = 1;
    const qx = a.x + t * sg.vx;
    const qz = a.z + t * sg.vz;
    const dx = x - qx;
    const dz = z - qz;
    const dist = Math.sqrt(dx * dx + dz * dz);
    if (dist > CORRIDOR_RADIUS_M + 5) continue;
    if (dist < dTrack) dTrack = dist;

    // Right vector of the track direction = (-vz, vx)/len → lateral sign
    const lat = (dx * -sg.vz + dz * sg.vx) / sg.len;
    const right = lat >= 0;
    const p = t < 0.5 ? a : b;
    const st =
      a.st === b.st
        ? a.st
        : a.st === 't' || b.st === 't'
          ? 'g'
          : p.st;
    const y = a.y + (b.y - a.y) * t;
    const f = y - 0.7;

    if (st === 't') {
      const L = y + 9.8 - 0.9 * Math.max(0, dist - 7.5);
      if (L > lo || (L === lo && dist < loD)) {
        lo = L;
        loD = dist;
      }
      continue;
    }
    if (st === 'b') {
      const wB = p.halfSp + 3.4;
      const U = y - p.clr + 1.0 * Math.max(0, dist - wB);
      if (U < up) {
        up = U;
        upD = dist;
      }
      continue;
    }

    // Ground / embankment / station / portal approach
    const wF = right ? p.wFR : p.wFL;
    const wC = right ? p.wCR : p.wCL;
    const L = f - 0.667 * Math.max(0, dist - wF);
    let kC = p.kC;
    if (kC === null) kC = nat - f > 6.5 ? 1.8 : 0.95;
    const ditchW = Math.min(1, Math.max(0, (dist - wF) / 0.8));
    const U = f - p.ditch * ditchW + kC * Math.max(0, dist - wC);
    if (L > lo || (L === lo && dist < loD)) {
      lo = L;
      loD = dist;
    }
    if (U < up || (U === up && dist < upD)) {
      up = U;
      upD = dist;
    }
    if (dist <= wF + 0.3 && dist < loD + 1e-6) {
      formationBand = true;
      formationY = f;
    }
  }

  // Road trenches under railway underpass bridges (gentle 10 % ramps along the road)
  for (let i = 0; i < underpasses.length; i++) {
    const u = underpasses[i];
    const ddx = x - u.x;
    const ddz = z - u.z;
    if (ddx * ddx + ddz * ddz > 90 * 90) continue;
    const along = Math.abs(ddx * u.dx + ddz * u.dz);
    const across = Math.abs(-ddx * u.dz + ddz * u.dx);
    const U = u.floorY + 0.1 * Math.max(0, along - u.flatHalf) + 1.0 * Math.max(0, across - (u.halfW + 1.2));
    const srcD = across;
    if (U < up) {
      up = U;
      upD = srcD;
    }
  }

  let h;
  if (lo > up) {
    h = loD <= upD ? lo : up;
  } else {
    h = Math.min(up, Math.max(lo, nat));
  }

  let kind = KIND_NATURAL;
  if (formationBand && Math.abs(h - formationY) < 0.08) kind = KIND_FORMATION;
  else if (h - nat > 0.35) kind = KIND_FILL;
  else if (h - nat < -0.35) kind = KIND_CUT;
  return { h, kind, dTrack };
}

/**
 * Rasterize polygons (flat [x0,z0,x1,z1,...]) into a lattice with even-odd scanline fill.
 */
export function rasterizePolygons(raster, W, H, originX, originZ, step, polys, value) {
  for (const flat of polys) {
    const n = flat.length / 2;
    if (n < 3) continue;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (let i = 0; i < n; i++) {
      const pz = flat[i * 2 + 1];
      if (pz < minZ) minZ = pz;
      if (pz > maxZ) maxZ = pz;
    }
    const r0 = Math.max(0, Math.ceil((minZ - originZ) / step));
    const r1 = Math.min(H - 1, Math.floor((maxZ - originZ) / step));
    if (r1 < r0) continue;
    const rows = new Array(r1 - r0 + 1);
    for (let i = 0; i < n; i++) {
      const ax = flat[i * 2];
      const az = flat[i * 2 + 1];
      const j = (i + 1) % n;
      const bx = flat[j * 2];
      const bz = flat[j * 2 + 1];
      if (az === bz) continue;
      const zLo = Math.min(az, bz);
      const zHi = Math.max(az, bz);
      const ra = Math.max(r0, Math.ceil((zLo - originZ) / step));
      const rb = Math.min(r1, Math.ceil((zHi - originZ) / step) - 1);
      for (let r = ra; r <= rb; r++) {
        const zz = originZ + r * step;
        const xx = ax + ((zz - az) / (bz - az)) * (bx - ax);
        const k = r - r0;
        if (!rows[k]) rows[k] = [];
        rows[k].push(xx);
      }
    }
    for (let k = 0; k < rows.length; k++) {
      const xs = rows[k];
      if (!xs || xs.length < 2) continue;
      xs.sort((p, q) => p - q);
      const r = r0 + k;
      for (let m = 0; m + 1 < xs.length; m += 2) {
        const c0 = Math.max(0, Math.ceil((xs[m] - originX) / step));
        const c1 = Math.min(W - 1, Math.floor((xs[m + 1] - originX) / step));
        for (let c = c0; c <= c1; c++) raster[r * W + c] = value;
      }
    }
  }
}

/**
 * Solve the conforming fine corridor lattice.
 *
 * @param {object} opts
 *   tracks: Array<Array<TrackSample>>  (all physical tracks of the shared network)
 *   underpasses: [{x,z,dx,dz,halfW,flatHalf,floorY}]
 *   grid: { heights, gridX, gridZ, stepX, stepZ, halfX, halfZ }
 *   natural(x,z): hi-res natural height
 *   landFine: Uint8Array raster on the global fine lattice (FX × FZ) with landclass 0..3
 */
export function solveCorridor(opts) {
  const { tracks, underpasses, grid, natural, landFine } = opts;
  const { heights, gridX, gridZ, stepX, stepZ, halfX, halfZ } = grid;
  const cellsX = gridX - 1;
  const cellsZ = gridZ - 1;
  const FX = cellsX * SUB + 1;

  const coarseAt = (x, z) => {
    const gx = (x + halfX) / stepX;
    const gz = (z + halfZ) / stepZ;
    const ix = Math.max(0, Math.min(gridX - 2, Math.floor(gx)));
    const iz = Math.max(0, Math.min(gridZ - 2, Math.floor(gz)));
    const u = Math.max(0, Math.min(1, gx - ix));
    const v = Math.max(0, Math.min(1, gz - iz));
    const h00 = heights[iz * gridX + ix];
    const h10 = heights[iz * gridX + ix + 1];
    const h01 = heights[(iz + 1) * gridX + ix];
    const h11 = heights[(iz + 1) * gridX + ix + 1];
    // Same fixed diagonal (b–c) as the runtime coarse mesh → exact seam
    if (u + v <= 1) return h00 + u * (h10 - h00) + v * (h01 - h00);
    return h11 + (1 - u) * (h01 - h11) + (1 - v) * (h10 - h11);
  };

  // 1. Mark corridor cells (disc of CORRIDOR_RADIUS_M around every track sample)
  const mask = new Uint8Array(cellsX * cellsZ);
  const R = CORRIDOR_RADIUS_M;
  for (const tr of tracks) {
    for (const p of tr) {
      const ix0 = Math.max(0, Math.floor((p.x - R + halfX) / stepX));
      const ix1 = Math.min(cellsX - 1, Math.floor((p.x + R + halfX) / stepX));
      const iz0 = Math.max(0, Math.floor((p.z - R + halfZ) / stepZ));
      const iz1 = Math.min(cellsZ - 1, Math.floor((p.z + R + halfZ) / stepZ));
      for (let iz = iz0; iz <= iz1; iz++) {
        const cz0 = -halfZ + iz * stepZ;
        const nz = Math.max(cz0, Math.min(cz0 + stepZ, p.z));
        for (let ix = ix0; ix <= ix1; ix++) {
          const cx0 = -halfX + ix * stepX;
          const nx = Math.max(cx0, Math.min(cx0 + stepX, p.x));
          if ((nx - p.x) ** 2 + (nz - p.z) ** 2 <= R * R) mask[iz * cellsX + ix] = 1;
        }
      }
    }
  }
  const isCorr = (ix, iz) => ix >= 0 && iz >= 0 && ix < cellsX && iz < cellsZ && mask[iz * cellsX + ix] === 1;

  const cellList = [];
  for (let iz = 0; iz < cellsZ; iz++) {
    for (let ix = 0; ix < cellsX; ix++) if (mask[iz * cellsX + ix]) cellList.push([ix, iz]);
  }

  const index = buildSegmentIndex(tracks);
  const V = (SUB + 1) * (SUB + 1);
  const outH = new Float32Array(cellList.length * V);
  const outK = new Uint8Array(cellList.length * V);
  const fstepX = stepX / SUB;
  const fstepZ = stepZ / SUB;
  const cache = new Map();

  let stats = { fill: 0, cut: 0, formation: 0, boundary: 0 };
  for (let c = 0; c < cellList.length; c++) {
    const [ix, iz] = cellList[c];
    for (let j = 0; j <= SUB; j++) {
      for (let i = 0; i <= SUB; i++) {
        const gxL = ix * SUB + i;
        const gzL = iz * SUB + j;
        const key = gzL * FX + gxL;
        let val = cache.get(key);
        if (!val) {
          const x = -halfX + gxL * fstepX;
          const z = -halfZ + gzL * fstepZ;
          // Boundary vertex if any coarse cell sharing it is outside the corridor
          const ixs = i === 0 ? [ix - 1, ix] : i === SUB ? [ix, ix + 1] : [ix];
          const izs = j === 0 ? [iz - 1, iz] : j === SUB ? [iz, iz + 1] : [iz];
          let boundary = false;
          for (const a of ixs) for (const b of izs) if (!isCorr(a, b)) boundary = true;
          const land = landFine ? landFine[key] : 0;
          if (boundary) {
            val = { h: coarseAt(x, z), k: land << 4 };
            stats.boundary++;
          } else {
            const coarse = coarseAt(x, z);
            const hi = natural(x, z);
            // First pass to get distance → blend hi-res DEM into the coarse DEM towards the seam
            const probe = evalConstraints(index, underpasses, x, z, hi);
            const alpha = Math.max(0, Math.min(1, (88 - probe.dTrack) / 30));
            const a2 = alpha * alpha * (3 - 2 * alpha);
            const nat = coarse + (hi - coarse) * a2;
            const r = a2 === 1 ? probe : evalConstraints(index, underpasses, x, z, nat);
            if (r.kind === KIND_FILL) stats.fill++;
            else if (r.kind === KIND_CUT) stats.cut++;
            else if (r.kind === KIND_FORMATION) stats.formation++;
            val = { h: r.h, k: r.kind | (land << 4) };
          }
          cache.set(key, val);
        }
        const o = c * V + j * (SUB + 1) + i;
        outH[o] = val.h;
        outK[o] = val.k;
      }
    }
  }

  return { cellList, heights: outH, kinds: outK, stats, coarseAt, isCorr };
}

/**
 * Unified height function (fine corridor where available, coarse elsewhere) using the SAME
 * adaptive triangle diagonal rule as the runtime mesh.
 */
export function makeUnifiedSampler(grid, solved) {
  const { gridX, stepX, stepZ, halfX, halfZ } = grid;
  const cellsX = gridX - 1;
  const lookup = new Map();
  solved.cellList.forEach(([ix, iz], k) => lookup.set(iz * cellsX + ix, k));
  const V = (SUB + 1) * (SUB + 1);
  return (x, z) => {
    const gx = (x + halfX) / stepX;
    const gz = (z + halfZ) / stepZ;
    const ix = Math.floor(gx);
    const iz = Math.floor(gz);
    const k = lookup.get(iz * cellsX + ix);
    if (k === undefined) return solved.coarseAt(x, z);
    const fx = (gx - ix) * SUB;
    const fz = (gz - iz) * SUB;
    const i = Math.max(0, Math.min(SUB - 1, Math.floor(fx)));
    const j = Math.max(0, Math.min(SUB - 1, Math.floor(fz)));
    const u = fx - i;
    const v = fz - j;
    const base = k * V;
    const h00 = solved.heights[base + j * (SUB + 1) + i];
    const h10 = solved.heights[base + j * (SUB + 1) + i + 1];
    const h01 = solved.heights[base + (j + 1) * (SUB + 1) + i];
    const h11 = solved.heights[base + (j + 1) * (SUB + 1) + i + 1];
    return triInterp(h00, h10, h01, h11, u, v);
  };
}

export function triInterp(h00, h10, h01, h11, u, v) {
  if (Math.abs(h10 - h01) <= Math.abs(h00 - h11)) {
    if (u + v <= 1) return h00 + u * (h10 - h00) + v * (h01 - h00);
    return h11 + (1 - u) * (h01 - h11) + (1 - v) * (h10 - h11);
  }
  if (v >= u) return h00 + v * (h01 - h00) + u * (h11 - h01);
  return h00 + u * (h10 - h00) + v * (h11 - h10);
}
