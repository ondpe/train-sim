import * as THREE from 'three';
import type { TrackSpline } from '../rail/trackSpline';
import type { TerrainQuery } from '../physics/terrainQuery';
import type { SignalAspect } from '../rail/timetable';
import type { DetailedYardData } from './types';

export interface SignalsWorldHandle {
  group: THREE.Group;
  updateSignals(getAspect: (signalId: string) => SignalAspect): void;
}

export interface SceneryWorldHandle {
  group: THREE.Group;
  updateSignals(getAspect: (signalId: string) => SignalAspect): void;
  updateCrossings(trainS: number | null, timeSec: number): void;
  updateLod(camPos: THREE.Vector3): void;
}

export interface SceneryWorldOptions {
  skipSignals?: boolean;
  /** Skip trees within the first N meters (e.g. near a junction switch on a branch) */
  skipStartTreesM?: number;
  /** Unified OSM railway graph tracks so signs, km posts & signals always stand outside all parallel rails */
  yardData?: DetailedYardData | null;
}

function buildTrackProximityGrid(yardData?: DetailedYardData | null): Map<number, number[]> {
  const grid = new Map<number, number[]>();
  if (!yardData) return grid;
  const CELL = 40;
  for (const tr of yardData.tracks) {
    const p = tr.p;
    for (let i = 0; i < p.length; i += 3) {
      const x = p[i];
      const z = p[i + 2];
      const k = Math.floor(x / CELL) * 100003 + Math.floor(z / CELL);
      let arr = grid.get(k);
      if (!arr) {
        arr = [];
        grid.set(k, arr);
      }
      arr.push(x, z);
    }
  }
  return grid;
}

/** Return lateral offset strictly OUTSIDE all parallel tracks on the requested side (-1 left, +1 right). */
function getOuterLateralOffset(
  grid: Map<number, number[]>,
  x: number,
  z: number,
  tx: number,
  tz: number,
  rx: number,
  rz: number,
  side: -1 | 1,
  clearanceM: number,
): number {
  let minLat = 0;
  let maxLat = 0;
  if (grid.size > 0) {
    const CELL = 40;
    const gx0 = Math.floor(x / CELL);
    const gz0 = Math.floor(z / CELL);
    for (let gx = gx0 - 1; gx <= gx0 + 1; gx++) {
      for (let gz = gz0 - 1; gz <= gz0 + 1; gz++) {
        const arr = grid.get(gx * 100003 + gz);
        if (!arr) continue;
        for (let i = 0; i < arr.length; i += 2) {
          const dx = arr[i] - x;
          const dz = arr[i + 1] - z;
          const along = dx * tx + dz * tz;
          if (Math.abs(along) > 12) continue;
          const lat = dx * rx + dz * rz;
          if (Math.abs(lat) > 14.5) continue;
          if (lat < minLat) minLat = lat;
          if (lat > maxLat) maxLat = lat;
        }
      }
    }
  }
  return side === 1 ? maxLat + clearanceM : minLat - clearanceM;
}

interface SignalUnit {
  id: string;
  greenMat: THREE.MeshBasicMaterial;
  yellowMat: THREE.MeshBasicMaterial;
  redMat: THREE.MeshBasicMaterial;
  lastAspect: SignalAspect | null;
}

interface CrossingUnit {
  s: number;
  armL: THREE.Group;
  armR: THREE.Group;
  lampMatL: THREE.MeshBasicMaterial;
  lampMatR: THREE.MeshBasicMaterial;
}

interface TreeChunk {
  cx: number;
  cz: number;
  group: THREE.Group;
}

const COLOR_OFF = new THREE.Color('#1d2329');
const COLOR_GREEN = new THREE.Color('#22ff77');
const COLOR_YELLOW = new THREE.Color('#ffd026');
const COLOR_RED = new THREE.Color('#ff2b2b');

// Crisp 7-segment bitmasks for textureless 3D vector digits on Czech Rychlostníky (0..9)
// Bits: 0=top, 1=top-right, 2=bot-right, 3=bottom, 4=bot-left, 5=top-left, 6=middle
const DIGIT_SEGMENTS: Record<string, number[]> = {
  '0': [0, 1, 2, 3, 4, 5],
  '1': [1, 2],
  '2': [0, 1, 6, 4, 3],
  '3': [0, 1, 6, 2, 3],
  '4': [5, 6, 1, 2],
  '5': [0, 5, 6, 2, 3],
  '6': [0, 5, 4, 3, 2, 6],
  '7': [0, 1, 2],
  '8': [0, 1, 2, 3, 4, 5, 6],
  '9': [0, 1, 2, 3, 5, 6],
};

/**
 * Build a 100% textureless Czech speed limit sign (Rychlostník):
 * - White square plate with crisp black border and bold geometric digits (e.g. 60, 80, 100, 120)
 * - Or yellow triangular warning sign (Předvěstník) 350 m before a speed reduction
 */
function createCzechSpeedSign(
  speedKmh: number,
  isWarning: boolean,
  matPole: THREE.Material,
  matBorder: THREE.Material,
  matFaceWhite: THREE.Material,
  matFaceYellow: THREE.Material,
): THREE.Group {
  const g = new THREE.Group();

  const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.055, 0.065, 2.85, 6), matPole);
  pole.position.set(0, 1.42, 0);
  g.add(pole);

  const boardY = 2.85;
  if (isWarning) {
    // Yellow triangular Czech speed reduction warning board (pointing downward)
    const triOuter = new THREE.Mesh(new THREE.CylinderGeometry(0.68, 0.68, 0.06, 3), matBorder);
    triOuter.rotation.x = Math.PI * 0.5;
    triOuter.rotation.z = Math.PI;
    triOuter.position.set(0, boardY, 0.02);
    const triInner = new THREE.Mesh(new THREE.CylinderGeometry(0.56, 0.56, 0.08, 3), matFaceYellow);
    triInner.rotation.x = Math.PI * 0.5;
    triInner.rotation.z = Math.PI;
    triInner.position.set(0, boardY, 0.03);
    g.add(triOuter, triInner);
  } else {
    // Classic Czech white square Rychlostník with bold black frame
    const frame = new THREE.Mesh(new THREE.BoxGeometry(0.96, 0.82, 0.06), matBorder);
    frame.position.set(0, boardY, 0.02);
    const face = new THREE.Mesh(new THREE.BoxGeometry(0.84, 0.70, 0.075), matFaceWhite);
    face.position.set(0, boardY, 0.025);
    g.add(frame, face);
  }

  // Render crisp bold 3D black digits on the front (+Z) face (e.g. "80", "100", "120")
  const text = String(speedKmh);
  const digitW = text.length >= 3 ? 0.17 : 0.22;
  const digitH = isWarning ? 0.28 : 0.38;
  const thick = text.length >= 3 ? 0.042 : 0.052;
  const gap = text.length >= 3 ? 0.06 : 0.08;
  const totalW = text.length * digitW + (text.length - 1) * gap;
  const startX = -totalW * 0.5 + digitW * 0.5;
  const digitCenterY = isWarning ? boardY + 0.09 : boardY;

  for (let d = 0; d < text.length; d++) {
    const segs = DIGIT_SEGMENTS[text[d]] ?? [];
    const cx = startX + d * (digitW + gap);
    const halfW = digitW * 0.5;
    const halfH = digitH * 0.5;
    const qH = digitH * 0.25;

    for (const seg of segs) {
      let sx = cx;
      let sy = digitCenterY;
      let w = digitW;
      let h = thick;
      if (seg === 0) {
        sy = digitCenterY + halfH;
      } else if (seg === 3) {
        sy = digitCenterY - halfH;
      } else if (seg === 6) {
        sy = digitCenterY;
      } else if (seg === 1) {
        sx = cx + halfW;
        sy = digitCenterY + qH;
        w = thick;
        h = halfH;
      } else if (seg === 2) {
        sx = cx + halfW;
        sy = digitCenterY - qH;
        w = thick;
        h = halfH;
      } else if (seg === 5) {
        sx = cx - halfW;
        sy = digitCenterY + qH;
        w = thick;
        h = halfH;
      } else if (seg === 4) {
        sx = cx - halfW;
        sy = digitCenterY - qH;
        w = thick;
        h = halfH;
      }
      const bar = new THREE.Mesh(new THREE.BoxGeometry(w, h, 0.025), matBorder);
      bar.position.set(sx, sy, 0.075);
      g.add(bar);
    }
  }

  return g;
}

/**
 * Build dynamic Czech light signals (návěstidla) for a route spline.
 * Kept separate from static scenery so a shared multi-line world can toggle per-route
 * timetable signals cleanly without rebuilding tracks or terrain.
 */
export function buildSignalsWorld(
  spline: TrackSpline,
  yardData?: DetailedYardData | null,
): SignalsWorldHandle {
  const group = new THREE.Group();
  const signalUnits: SignalUnit[] = [];
  const trackGrid = buildTrackProximityGrid(yardData);

  const mastGreyMat = new THREE.MeshLambertMaterial({ color: '#64707c', flatShading: true });
  const mastRedMat = new THREE.MeshLambertMaterial({ color: '#d93829', flatShading: true });
  const mastWhiteMat = new THREE.MeshLambertMaterial({ color: '#eef2f6', flatShading: true });
  const headBlackMat = new THREE.MeshLambertMaterial({ color: '#181d23', flatShading: true });
  const lensGeo = new THREE.CircleGeometry(0.16, 8);

  for (const sig of spline.route.signals) {
    const trackLat = spline.laneOffset(sig.trackIndex, sig.s);
    const base = spline.sample(sig.s, trackLat);
    const outerOffset = getOuterLateralOffset(
      trackGrid,
      base.x,
      base.z,
      base.tx,
      base.tz,
      base.rx,
      base.rz,
      sig.dir,
      2.55,
    );
    const smp = spline.sample(sig.s, trackLat + outerOffset);
    const yaw = Math.atan2(-smp.tx * sig.dir, -smp.tz * sig.dir);

    const sigGroup = new THREE.Group();
    sigGroup.position.set(smp.x, smp.y, smp.z);
    sigGroup.rotation.y = yaw;

    const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.08, 0.1, 4.9, 6), mastGreyMat);
    pole.position.set(0, 2.45, 0);
    sigGroup.add(pole);

    const stripeMat = sig.kind === 'departure' ? mastRedMat : headBlackMat;
    for (let k = 0; k < 5; k++) {
      const band = new THREE.Mesh(
        new THREE.BoxGeometry(0.19, 0.45, 0.19),
        k % 2 === 0 ? stripeMat : mastWhiteMat,
      );
      band.position.set(0, 1.0 + k * 0.52, 0);
      sigGroup.add(band);
    }

    const head = new THREE.Mesh(new THREE.BoxGeometry(0.68, 1.55, 0.34), headBlackMat);
    head.position.set(0, 4.85, 0.06);
    sigGroup.add(head);

    const greenMat = new THREE.MeshBasicMaterial({ color: COLOR_OFF });
    const yellowMat = new THREE.MeshBasicMaterial({ color: COLOR_OFF });
    const redMat = new THREE.MeshBasicMaterial({ color: COLOR_OFF });

    const lensY = new THREE.Mesh(lensGeo, yellowMat);
    lensY.position.set(0, 5.26, 0.25);
    const lensG = new THREE.Mesh(lensGeo, greenMat);
    lensG.position.set(0, 4.86, 0.25);
    const lensR = new THREE.Mesh(lensGeo, redMat);
    lensR.position.set(0, 4.46, 0.25);

    sigGroup.add(lensY, lensG, lensR);
    group.add(sigGroup);
    signalUnits.push({ id: sig.id, greenMat, yellowMat, redMat, lastAspect: null });
  }

  return {
    group,
    updateSignals(getAspect: (signalId: string) => SignalAspect) {
      for (let i = 0; i < signalUnits.length; i++) {
        const u = signalUnits[i];
        const asp = getAspect(u.id);
        if (asp === u.lastAspect) continue;
        u.lastAspect = asp;
        u.greenMat.color.copy(asp === 'green' ? COLOR_GREEN : COLOR_OFF);
        u.yellowMat.color.copy(asp === 'yellow' ? COLOR_YELLOW : COLOR_OFF);
        u.redMat.color.copy(asp === 'red' ? COLOR_RED : COLOR_OFF);
      }
    },
  };
}

/**
 * Trackside railway furniture & generic low-poly Czech scenery:
 * - Optional dynamic Czech light signals (návěstidla) reflecting live TimetableService aspects
 * - Readable Czech Speed Limit Signs (rychlostníky) placed after EVERY station & at EVERY speed change,
 *   plus yellow triangular warning signs (předvěstníky) 350 m before speed drops
 * - Animated level crossings (PZZ) with lowering barriers & flashing red lights
 * - Kilometer posts (kilometrovníky) & LOD instanced low-poly Czech trees
 */
export function buildSceneryWorld(
  spline: TrackSpline,
  terrain: TerrainQuery,
  opts: SceneryWorldOptions = {},
): SceneryWorldHandle {
  const group = new THREE.Group();
  const crossingUnits: CrossingUnit[] = [];
  const treeChunks: TreeChunk[] = [];

  const halfSp = spline.halfTrackSpacingM;
  const dummy = new THREE.Object3D();

  const mastGreyMat = new THREE.MeshLambertMaterial({ color: '#64707c', flatShading: true });
  const mastWhiteMat = new THREE.MeshLambertMaterial({ color: '#eef2f6', flatShading: true });
  const headBlackMat = new THREE.MeshLambertMaterial({ color: '#181d23', flatShading: true });
  const yellowSignMat = new THREE.MeshLambertMaterial({ color: '#facc15', flatShading: true });

  const trackGrid = buildTrackProximityGrid(opts.yardData);

  // 1. Optional dynamic Czech Light Signals (Návěstidla)
  const embeddedSignals = opts.skipSignals ? null : buildSignalsWorld(spline, opts.yardData);
  if (embeddedSignals) group.add(embeddedSignals.group);

  // 2. Readable Czech Speed Limit Signs (Rychlostníky) — after EVERY station & at EVERY speed change (both directions!)
  const placeSpeedSign = (s: number, dir: 1 | -1, speedKmh: number, isWarning: boolean) => {
    if (s < 30 || s > spline.lengthM - 30) return;
    const trackIndex: 0 | 1 = dir === 1 ? 0 : 1;
    const trackLat = spline.getTrackLateralOffset(trackIndex);
    const base = spline.sample(s, trackLat);
    if (base.structure === 'tunnel') return;
    const outerOffset = getOuterLateralOffset(
      trackGrid,
      base.x,
      base.z,
      base.tx,
      base.tz,
      base.rx,
      base.rz,
      dir,
      2.55,
    );
    const smp = spline.sample(s, trackLat + outerOffset);

    const sign = createCzechSpeedSign(speedKmh, isWarning, mastGreyMat, headBlackMat, mastWhiteMat, yellowSignMat);
    sign.position.set(smp.x, smp.y, smp.z);
    // Face oncoming train (-dir along tangent)
    sign.rotation.y = Math.atan2(-smp.tx * dir, -smp.tz * dir);
    group.add(sign);
  };

  for (const dir of [1, -1] as const) {
    const placedS: number[] = [];
    const canPlace = (s: number, minGap = 90) => !placedS.some((p) => Math.abs(p - s) < minGap);

    // A) Speed sign right after every station (announcing line speed for the departing section)
    for (const st of spline.route.stations) {
      const postS = st.s + dir * (st.platformLenM * 0.5 + 58);
      if (postS > 40 && postS < spline.lengthM - 40 && canPlace(postS, 80)) {
        const spd = spline.sample(postS + dir * 20, 0).maxSpeedKmh;
        placeSpeedSign(postS, dir, spd, false);
        placedS.push(postS);
      }
    }

    // B) Speed sign at every speed limit transition along the route + yellow warning sign 350 m before drops
    const pts = spline.route.points;
    const orderedPts = dir === 1 ? pts : [...pts].reverse();
    let prevV = orderedPts[0]?.v ?? 80;
    for (let i = 1; i < orderedPts.length; i++) {
      const pt = orderedPts[i];
      if (pt.v !== prevV) {
        if (canPlace(pt.s, 95)) {
          placeSpeedSign(pt.s, dir, pt.v, false);
          placedS.push(pt.s);
        }
        // Place yellow Czech warning board (Předvěstník) 350 m ahead when speed drops by >= 20 km/h
        if (pt.v <= prevV - 20) {
          const warnS = pt.s - dir * 350;
          if (warnS > 60 && warnS < spline.lengthM - 60 && canPlace(warnS, 60)) {
            placeSpeedSign(warnS, dir, pt.v, true);
            placedS.push(warnS);
          }
        }
        prevV = pt.v;
      }
    }
  }

  // 3. Animated Level Crossings (Železniční přejezdy PZZ)
  const crossDeckMat = new THREE.MeshLambertMaterial({ color: '#6b7078', flatShading: true });
  const barrierRedMat = new THREE.MeshLambertMaterial({ color: '#dc2626', flatShading: true });
  const barrierWhiteMat = new THREE.MeshLambertMaterial({ color: '#f8fafc', flatShading: true });

  for (const cr of spline.route.crossings) {
    const smp = spline.sample(cr.s, 0);
    const yaw = Math.atan2(smp.tx, smp.tz);
    const crGroup = new THREE.Group();
    crGroup.position.set(smp.x, smp.y, smp.z);
    crGroup.rotation.y = yaw;

    const deckW = halfSp * 2 + 7.3;
    const deck = new THREE.Mesh(new THREE.BoxGeometry(deckW, 0.14, 7.2), crossDeckMat);
    deck.position.set(0, -0.05, 0);
    crGroup.add(deck);

    const lampMatL = new THREE.MeshBasicMaterial({ color: '#2b1818' });
    const lampMatR = new THREE.MeshBasicMaterial({ color: '#2b1818' });

    const makeGate = (side: -1 | 1): THREE.Group => {
      const gx = side * (halfSp + 3.9);
      const gz = side * 3.1;
      const post = new THREE.Mesh(new THREE.BoxGeometry(0.28, 1.35, 0.28), mastGreyMat);
      post.position.set(gx, 0.65, gz);
      crGroup.add(post);

      const signPost = new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.06, 3.1, 6), mastGreyMat);
      signPost.position.set(gx + side * 0.9, 1.55, gz + side * 0.4);
      const x1 = new THREE.Mesh(new THREE.BoxGeometry(0.16, 1.15, 0.06), barrierRedMat);
      x1.position.set(gx + side * 0.9, 2.7, gz + side * 0.4);
      x1.rotation.z = 0.78;
      const x2 = new THREE.Mesh(new THREE.BoxGeometry(0.16, 1.15, 0.06), barrierWhiteMat);
      x2.position.set(gx + side * 0.9, 2.7, gz + side * 0.42);
      x2.rotation.z = -0.78;
      const lamp1 = new THREE.Mesh(new THREE.SphereGeometry(0.14, 6, 6), lampMatL);
      lamp1.position.set(gx + side * 0.7, 2.1, gz + side * 0.4);
      const lamp2 = new THREE.Mesh(new THREE.SphereGeometry(0.14, 6, 6), lampMatR);
      lamp2.position.set(gx + side * 1.1, 2.1, gz + side * 0.4);
      crGroup.add(signPost, x1, x2, lamp1, lamp2);

      const pivot = new THREE.Group();
      pivot.position.set(gx, 1.1, gz);
      const armLen = 4.6;
      for (let b = 0; b < 5; b++) {
        const seg = new THREE.Mesh(
          new THREE.BoxGeometry(0.1, 0.14, armLen / 5),
          b % 2 === 0 ? barrierRedMat : barrierWhiteMat,
        );
        seg.position.set(0, 0, -side * ((b + 0.5) * (armLen / 5)));
        pivot.add(seg);
      }
      crGroup.add(pivot);
      return pivot;
    };

    const armL = makeGate(-1);
    const armR = makeGate(1);
    group.add(crGroup);
    crossingUnits.push({ s: cr.s, armL, armR, lampMatL, lampMatR });
  }

  // 4. Kilometer posts (Kilometrovníky every 250 m — strictly outside all parallel tracks)
  const kmPostGeo = new THREE.BoxGeometry(0.12, 1.05, 0.42);
  const kmPostMat = new THREE.MeshLambertMaterial({ color: '#e8edf2', flatShading: true });
  const kmCount = Math.floor(spline.lengthM / 250);
  const kmMesh = new THREE.InstancedMesh(kmPostGeo, kmPostMat, kmCount);
  let kmK = 0;
  for (let s = 250; s < spline.lengthM - 50 && kmK < kmCount; s += 250) {
    const base = spline.sample(s, 0);
    if (base.structure === 'tunnel' || base.structure === 'bridge') {
      dummy.scale.set(0, 0, 0);
    } else {
      const outerLat = getOuterLateralOffset(
        trackGrid,
        base.x,
        base.z,
        base.tx,
        base.tz,
        base.rx,
        base.rz,
        1,
        2.85,
      );
      const smp = spline.sample(s, outerLat);
      dummy.position.set(smp.x, smp.y + 0.35, smp.z);
      dummy.rotation.set(0, Math.atan2(smp.tx, smp.tz), 0);
      dummy.scale.set(1, 1, 1);
    }
    dummy.updateMatrix();
    kmMesh.setMatrixAt(kmK++, dummy.matrix);
  }
  kmMesh.count = kmK;
  kmMesh.instanceMatrix.needsUpdate = true;
  group.add(kmMesh);

  // 5. Generic Low-Poly Czech Trackside Trees (Spruce + Deciduous) scattered in 2.2 km chunks
  const trunkGeo = new THREE.CylinderGeometry(0.22, 0.36, 3.2, 5);
  const spruceGeo = new THREE.ConeGeometry(2.6, 8.8, 6);
  const decidGeo = new THREE.DodecahedronGeometry(3.2, 0);

  const trunkMat = new THREE.MeshLambertMaterial({ color: '#5c4330', flatShading: true });
  const spruceMat = new THREE.MeshLambertMaterial({ flatShading: true });
  const decidMat = new THREE.MeshLambertMaterial({ flatShading: true });

  let seed = 42171;
  const rand = () => {
    seed = (seed * 16807) % 2147483647;
    return (seed - 1) / 2147483646;
  };

  const cSpruce1 = new THREE.Color('#2c5230');
  const cSpruce2 = new THREE.Color('#3a6638');
  const cDecid1 = new THREE.Color('#4a7c38');
  const cDecid2 = new THREE.Color('#658f42');
  const cDecid3 = new THREE.Color('#3d6e35');
  const tmpCol = new THREE.Color();

  const stationMask = spline.route.stations;
  const nearStationOrCrossing = (s: number) =>
    stationMask.some((st) => Math.abs(st.s - s) < st.platformLenM * 0.55 + 35) ||
    spline.route.crossings.some((cr) => Math.abs(cr.s - s) < 40) ||
    (spline.route.roadOverpasses ?? []).some((ov) => Math.abs(ov.s - s) < 45);

  const treeChunkLen = 2200;
  const numTreeChunks = Math.ceil(spline.lengthM / treeChunkLen);

  for (let c = 0; c < numTreeChunks; c++) {
    const s0 = c * treeChunkLen;
    const s1 = Math.min(spline.lengthM, (c + 1) * treeChunkLen);

    const spruces: { x: number; y: number; z: number; sc: number; yaw: number; col: THREE.Color }[] = [];
    const decids: { x: number; y: number; z: number; sc: number; yaw: number; col: THREE.Color }[] = [];

    const densityStep = s0 < 4800 ? 48 : 22;

    const skipTreesUntil = opts.skipStartTreesM ?? 0;
    for (let s = s0; s < s1; s += densityStep) {
      if (s < skipTreesUntil) continue;
      const smp = spline.sample(s, 0);
      if (smp.structure === 'tunnel' || smp.structure === 'bridge') continue;
      const inStation = nearStationOrCrossing(s);

      const treesHere = inStation ? 1 : 4;
      for (let k = 0; k < treesHere; k++) {
        const side = rand() < 0.5 ? -1 : 1;
        const minLat = inStation ? 28 : 15.5;
        const lat = side * (minLat + Math.pow(rand(), 1.35) * 210);
        const tx = smp.x + smp.rx * lat + (rand() - 0.5) * 18;
        const tz = smp.z + smp.rz * lat + (rand() - 0.5) * 18;
        if (spline.isNearTunnelPortal(tx, tz, 95)) continue;
        const ty = terrain.sampleRawHeight(tx, tz);

        if (ty < smp.y - 3.5 && Math.abs(lat) < 75) continue;

        const sc = 0.72 + rand() * 0.75;
        const yaw = rand() * Math.PI * 2;
        if (rand() < 0.45) {
          tmpCol.copy(cSpruce1).lerp(cSpruce2, rand());
          spruces.push({ x: tx, y: ty, z: tz, sc, yaw, col: tmpCol.clone() });
        } else {
          const r = rand();
          tmpCol.copy(r < 0.4 ? cDecid1 : r < 0.78 ? cDecid2 : cDecid3);
          decids.push({ x: tx, y: ty, z: tz, sc, yaw, col: tmpCol.clone() });
        }
      }
    }

    const chGroup = new THREE.Group();
    const totalTrunks = spruces.length + decids.length;
    if (totalTrunks > 0) {
      const trunkMesh = new THREE.InstancedMesh(trunkGeo, trunkMat, totalTrunks);
      let tk = 0;

      if (spruces.length > 0) {
        const spMesh = new THREE.InstancedMesh(spruceGeo, spruceMat, spruces.length);
        for (let i = 0; i < spruces.length; i++) {
          const t = spruces[i];
          dummy.position.set(t.x, t.y + 1.1 * t.sc, t.z);
          dummy.rotation.set(0, t.yaw, 0);
          dummy.scale.set(t.sc, t.sc, t.sc);
          dummy.updateMatrix();
          trunkMesh.setMatrixAt(tk++, dummy.matrix);

          dummy.position.set(t.x, t.y + 5.6 * t.sc, t.z);
          dummy.updateMatrix();
          spMesh.setMatrixAt(i, dummy.matrix);
          spMesh.setColorAt(i, t.col);
        }
        spMesh.instanceMatrix.needsUpdate = true;
        if (spMesh.instanceColor) spMesh.instanceColor.needsUpdate = true;
        chGroup.add(spMesh);
      }

      if (decids.length > 0) {
        const dcMesh = new THREE.InstancedMesh(decidGeo, decidMat, decids.length);
        for (let i = 0; i < decids.length; i++) {
          const t = decids[i];
          dummy.position.set(t.x, t.y + 1.2 * t.sc, t.z);
          dummy.rotation.set(0, t.yaw, 0);
          dummy.scale.set(t.sc, t.sc, t.sc);
          dummy.updateMatrix();
          trunkMesh.setMatrixAt(tk++, dummy.matrix);

          dummy.position.set(t.x, t.y + 4.8 * t.sc, t.z);
          dummy.scale.set(t.sc, t.sc * 0.9, t.sc);
          dummy.updateMatrix();
          dcMesh.setMatrixAt(i, dummy.matrix);
          dcMesh.setColorAt(i, t.col);
        }
        dcMesh.instanceMatrix.needsUpdate = true;
        if (dcMesh.instanceColor) dcMesh.instanceColor.needsUpdate = true;
        chGroup.add(dcMesh);
      }

      trunkMesh.instanceMatrix.needsUpdate = true;
      chGroup.add(trunkMesh);
    }

    const mid = spline.sample((s0 + s1) * 0.5, 0);
    group.add(chGroup);
    treeChunks.push({ cx: mid.x, cz: mid.z, group: chGroup });
  }

  return {
    group,
    updateSignals(getAspect: (signalId: string) => SignalAspect) {
      embeddedSignals?.updateSignals(getAspect);
    },
    updateCrossings(trainS: number | null, timeSec: number) {
      const blink = Math.floor(timeSec * 2.2) % 2 === 0;
      for (let i = 0; i < crossingUnits.length; i++) {
        const cu = crossingUnits[i];
        const active = trainS !== null && Math.abs(cu.s - trainS) < 720;
        const targetAngle = active ? 0 : 1.35;
        cu.armL.rotation.x += (-targetAngle - cu.armL.rotation.x) * 0.08;
        cu.armR.rotation.x += (targetAngle - cu.armR.rotation.x) * 0.08;
        if (active) {
          cu.lampMatL.color.set(blink ? '#ff2a2a' : '#2b1818');
          cu.lampMatR.color.set(blink ? '#2b1818' : '#ff2a2a');
        } else {
          cu.lampMatL.color.set('#2b1818');
          cu.lampMatR.color.set('#2b1818');
        }
      }
    },
    updateLod(camPos: THREE.Vector3) {
      for (let i = 0; i < treeChunks.length; i++) {
        const tc = treeChunks[i];
        const d = Math.hypot(tc.cx - camPos.x, tc.cz - camPos.z);
        tc.group.visible = d < 3600;
      }
    },
  };
}
