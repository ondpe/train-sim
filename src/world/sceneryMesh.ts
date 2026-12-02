import * as THREE from 'three';
import type { TrackSpline } from '../rail/trackSpline';
import type { TerrainQuery } from '../physics/terrainQuery';
import type { SignalAspect } from '../rail/timetable';

export interface SceneryWorldHandle {
  group: THREE.Group;
  updateSignals(getAspect: (signalId: string) => SignalAspect): void;
  updateCrossings(trainS: number, timeSec: number): void;
  updateLod(camPos: THREE.Vector3): void;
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

/**
 * Trackside railway furniture & generic low-poly Czech scenery:
 * - Dynamic Czech light signals (návěstidla) reflecting live TimetableService aspects
 * - Animated level crossings (PZZ) with lowering barriers & flashing red lights
 * - Kilometer posts (kilometrovníky) & speed limit boards (rychlostníky)
 * - Chunked instanced low-poly spruce & deciduous trees along the Vltava/Berounka valley
 */
export function buildSceneryWorld(spline: TrackSpline, terrain: TerrainQuery): SceneryWorldHandle {
  const group = new THREE.Group();
  const signalUnits: SignalUnit[] = [];
  const crossingUnits: CrossingUnit[] = [];
  const treeChunks: TreeChunk[] = [];

  const halfSp = spline.halfTrackSpacingM;
  const dummy = new THREE.Object3D();

  // 1. Dynamic Czech Light Signals (Návěstidla)
  const mastGreyMat = new THREE.MeshLambertMaterial({ color: '#64707c', flatShading: true });
  const mastRedMat = new THREE.MeshLambertMaterial({ color: '#d93829', flatShading: true });
  const mastWhiteMat = new THREE.MeshLambertMaterial({ color: '#eef2f6', flatShading: true });
  const headBlackMat = new THREE.MeshLambertMaterial({ color: '#181d23', flatShading: true });
  const lensGeo = new THREE.CircleGeometry(0.16, 8);

  for (const sig of spline.route.signals) {
    // Place signal on the right side of the driver's active track facing oncoming train
    const trackLat = spline.getTrackLateralOffset(sig.trackIndex);
    const sigLat = trackLat + sig.dir * 2.55;
    const smp = spline.sample(sig.s, sigLat);
    // Face oncoming train (-dir along tangent)
    const yaw = Math.atan2(-smp.tx * sig.dir, -smp.tz * sig.dir);

    const sigGroup = new THREE.Group();
    sigGroup.position.set(smp.x, smp.y, smp.z);
    sigGroup.rotation.y = yaw;

    // Striped Czech mast (red-white for departure/main, black-white for distant/block)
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

    // Signal head + hood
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

  // 2. Animated Level Crossings (Železniční přejezdy PZZ)
  const crossDeckMat = new THREE.MeshLambertMaterial({ color: '#6b7078', flatShading: true });
  const barrierRedMat = new THREE.MeshLambertMaterial({ color: '#dc2626', flatShading: true });
  const barrierWhiteMat = new THREE.MeshLambertMaterial({ color: '#f8fafc', flatShading: true });

  for (const cr of spline.route.crossings) {
    const smp = spline.sample(cr.s, 0);
    const yaw = Math.atan2(smp.tx, smp.tz);
    const crGroup = new THREE.Group();
    crGroup.position.set(smp.x, smp.y, smp.z);
    crGroup.rotation.y = yaw;

    // Concrete/asphalt crossing slab across both tracks
    const deck = new THREE.Mesh(new THREE.BoxGeometry(11.5, 0.14, 7.2), crossDeckMat);
    deck.position.set(0, -0.05, 0);
    crGroup.add(deck);

    const lampMatL = new THREE.MeshBasicMaterial({ color: '#2b1818' });
    const lampMatR = new THREE.MeshBasicMaterial({ color: '#2b1818' });

    const makeGate = (side: -1 | 1): THREE.Group => {
      const gx = side * 6.0;
      const gz = side * 3.1;
      const post = new THREE.Mesh(new THREE.BoxGeometry(0.28, 1.35, 0.28), mastGreyMat);
      post.position.set(gx, 0.65, gz);
      crGroup.add(post);

      // St. Andrew's cross (Výstražný kříž)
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

      // Pivoting barrier arm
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

  // 3. Kilometer posts (Kilometrovníky every 250 m) + Speed boards (Rychlostníky)
  const kmPostGeo = new THREE.BoxGeometry(0.12, 1.05, 0.42);
  const kmPostMat = new THREE.MeshLambertMaterial({ color: '#e8edf2', flatShading: true });
  const kmCount = Math.floor(spline.lengthM / 250);
  const kmMesh = new THREE.InstancedMesh(kmPostGeo, kmPostMat, kmCount);
  let kmK = 0;
  for (let s = 250; s < spline.lengthM - 50 && kmK < kmCount; s += 250) {
    const smp = spline.sample(s, halfSp + 3.2);
    if (smp.structure === 'tunnel' || smp.structure === 'bridge') {
      dummy.scale.set(0, 0, 0);
    } else {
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

  // Speed limit signposts whenever line speed changes
  const spdPostMat = new THREE.MeshLambertMaterial({ color: '#facc15', flatShading: true });
  const spdPoints: { x: number; y: number; z: number; yaw: number }[] = [];
  let lastV = -1;
  for (const pt of spline.route.points) {
    if (pt.v !== lastV && pt.st !== 't' && pt.st !== 'b') {
      lastV = pt.v;
      const smp = spline.sample(pt.s, halfSp + 2.9);
      spdPoints.push({ x: smp.x, y: smp.y, z: smp.z, yaw: Math.atan2(smp.tx, smp.tz) });
    }
  }
  if (spdPoints.length > 0) {
    const spdBoard = new THREE.InstancedMesh(new THREE.BoxGeometry(0.65, 0.65, 0.08), spdPostMat, spdPoints.length);
    const spdPole = new THREE.InstancedMesh(new THREE.CylinderGeometry(0.05, 0.05, 2.2, 5), mastGreyMat, spdPoints.length);
    for (let i = 0; i < spdPoints.length; i++) {
      const p = spdPoints[i];
      dummy.position.set(p.x, p.y + 2.15, p.z);
      dummy.rotation.set(0, p.yaw, 0);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      spdBoard.setMatrixAt(i, dummy.matrix);

      dummy.position.set(p.x, p.y + 1.0, p.z);
      dummy.updateMatrix();
      spdPole.setMatrixAt(i, dummy.matrix);
    }
    spdBoard.instanceMatrix.needsUpdate = true;
    spdPole.instanceMatrix.needsUpdate = true;
    group.add(spdBoard, spdPole);
  }

  // 4. Generic Low-Poly Czech Trackside Trees (Spruce + Deciduous) scattered in 2 km chunks along the corridor!
  const trunkGeo = new THREE.CylinderGeometry(0.22, 0.36, 3.2, 5);
  const spruceGeo = new THREE.ConeGeometry(2.6, 8.8, 6);
  const decidGeo = new THREE.DodecahedronGeometry(3.2, 0);

  const trunkMat = new THREE.MeshLambertMaterial({ color: '#5c4330', flatShading: true });
  const spruceMat = new THREE.MeshLambertMaterial({ flatShading: true });
  const decidMat = new THREE.MeshLambertMaterial({ flatShading: true });

  // Deterministic PRNG so scenery is consistent every load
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
    spline.route.crossings.some((cr) => Math.abs(cr.s - s) < 40);

  const treeChunkLen = 2200;
  const numTreeChunks = Math.ceil(spline.lengthM / treeChunkLen);

  for (let c = 0; c < numTreeChunks; c++) {
    const s0 = c * treeChunkLen;
    const s1 = Math.min(spline.lengthM, (c + 1) * treeChunkLen);

    const spruces: { x: number; y: number; z: number; sc: number; yaw: number; col: THREE.Color }[] = [];
    const decids: { x: number; y: number; z: number; sc: number; yaw: number; col: THREE.Color }[] = [];

    // Urban Prague (first 5 km) has sparser trackside trees; Berounka valley & Český kras is lush!
    const densityStep = s0 < 4800 ? 48 : 22;

    for (let s = s0; s < s1; s += densityStep) {
      const smp = spline.sample(s, 0);
      if (smp.structure === 'tunnel' || smp.structure === 'bridge') continue;
      const inStation = nearStationOrCrossing(s);

      const treesHere = inStation ? 1 : 4;
      for (let k = 0; k < treesHere; k++) {
        const side = rand() < 0.5 ? -1 : 1;
        // Strict clearance >= 15 m from track center (26 m near stations) up to 240 m out into valley slopes
        const minLat = inStation ? 28 : 15.5;
        const lat = side * (minLat + Math.pow(rand(), 1.35) * 210);
        const tx = smp.x + smp.rx * lat + (rand() - 0.5) * 18;
        const tz = smp.z + smp.rz * lat + (rand() - 0.5) * 18;
        const ty = terrain.sampleRawHeight(tx, tz);

        // Skip river level (avoid trees standing in Vltava / Berounka water!)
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
    updateCrossings(trainS: number, timeSec: number) {
      const blink = Math.floor(timeSec * 2.2) % 2 === 0;
      for (let i = 0; i < crossingUnits.length; i++) {
        const cu = crossingUnits[i];
        const dist = Math.abs(cu.s - trainS);
        const active = dist < 720;
        const targetAngle = active ? 0 : 1.35; // 0 = horizontal closed, 1.35 rad = raised open
        // Smoothly interpolate barrier arm angle (armL extends +Z -> negative X rot raises up; armR extends -Z -> positive X rot raises up)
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
