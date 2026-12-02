import * as THREE from 'three';
import type { TrackSpline } from '../rail/trackSpline';

export interface TrackWorldHandle {
  group: THREE.Group;
  updateLod(camPos: THREE.Vector3): void;
}

interface SleeperChunk {
  cx: number;
  cz: number;
  mesh: THREE.InstancedMesh;
}

const CHUNK_LEN_M = 1400;
const RAIL_HALF_GAUGE = 1.435 * 0.5; // 0.7175 m

/** Extrude a 2D cross-section profile [(latOffset, yOffset), ...] along sampled track frames */
function appendExtrudedProfile(
  samples: { x: number; y: number; z: number; rx: number; rz: number }[],
  profile: [number, number][],
  outPos: number[],
): void {
  const n = samples.length;
  const pLen = profile.length;
  if (n < 2 || pLen < 2) return;

  for (let i = 0; i < n - 1; i++) {
    const a = samples[i];
    const b = samples[i + 1];
    for (let k = 0; k < pLen - 1; k++) {
      const [l0, y0] = profile[k];
      const [l1, y1] = profile[k + 1];

      const ax0 = a.x + a.rx * l0, ay0 = a.y + y0, az0 = a.z + a.rz * l0;
      const ax1 = a.x + a.rx * l1, ay1 = a.y + y1, az1 = a.z + a.rz * l1;
      const bx0 = b.x + b.rx * l0, by0 = b.y + y0, bz0 = b.z + b.rz * l0;
      const bx1 = b.x + b.rx * l1, by1 = b.y + y1, bz1 = b.z + b.rz * l1;

      outPos.push(
        ax0, ay0, az0, bx0, by0, bz0, ax1, ay1, az1,
        ax1, ay1, az1, bx0, by0, bz0, bx1, by1, bz1,
      );
    }
  }
}

function makeMesh(positions: number[], mat: THREE.Material): THREE.Mesh | null {
  if (positions.length === 0) return null;
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  g.computeVertexNormals();
  g.computeBoundingSphere();
  return new THREE.Mesh(g, mat);
}

/**
 * Textureless low-poly 3D double-track builder:
 * - Curvature-adaptive cubic spline sampling (2.5 m in curves, 10 m on straights)
 * - Trapezoidal earth embankment (násep), dark gravel ballast, 4 continuous 3D steel rails (1435 mm)
 * - Distinct Major River Truss Bridges (>= 70 m: Vyšehradský most, Mokropecký most) vs Short Concrete Underpass Viaducts (< 70 m)
 * - 3D Elevated Road Overpasses (silniční nadjezdy) clearing the catenary cleanly
 * - Solid closed 3D Tunnel Portals with retaining wing walls & earth hillside flanks (zero floating polygons)
 * - Distance-LOD instanced concrete sleepers & buffer stops
 */
export function buildTrackWorld(spline: TrackSpline): TrackWorldHandle {
  const group = new THREE.Group();
  const sleeperChunks: SleeperChunk[] = [];

  const embMat = new THREE.MeshLambertMaterial({ color: '#61724c', flatShading: true, side: THREE.DoubleSide });
  const ballastMat = new THREE.MeshLambertMaterial({ color: '#5b544c', flatShading: true, side: THREE.DoubleSide });
  const railMat = new THREE.MeshPhongMaterial({
    color: '#c2ccd6',
    specular: new THREE.Color('#ffffff'),
    shininess: 65,
    flatShading: true,
    side: THREE.DoubleSide,
  });
  const bridgeConcreteMat = new THREE.MeshLambertMaterial({ color: '#91979e', flatShading: true, side: THREE.DoubleSide });
  const bridgeSteelMat = new THREE.MeshLambertMaterial({ color: '#495b66', flatShading: true, side: THREE.DoubleSide });
  const viaductStoneMat = new THREE.MeshLambertMaterial({ color: '#a89f8d', flatShading: true, side: THREE.DoubleSide });
  const roadAsphaltMat = new THREE.MeshLambertMaterial({ color: '#4f5660', flatShading: true });
  const tunnelPortalMat = new THREE.MeshLambertMaterial({ color: '#787e84', flatShading: true });
  const hillSealMat = new THREE.MeshLambertMaterial({ color: '#657a4f', flatShading: true });
  const tunnelInnerMat = new THREE.MeshLambertMaterial({ color: '#1b1e23', flatShading: true, side: THREE.DoubleSide });
  const sleeperMat = new THREE.MeshLambertMaterial({ color: '#8e8d87', flatShading: true });
  const sleeperGeo = new THREE.BoxGeometry(2.55, 0.14, 0.24);

  const single = spline.trackCount === 1;
  const halfSp = spline.halfTrackSpacingM; // 0 for single-track, 2.1 for double-track
  const trackOffsets = single ? [0] : [-halfSp, halfSp];

  // Deep natural 1:1.5 grassy railway embankment skirt so tracks elevated above valleys stay solidly grounded
  const embTop = halfSp + 2.75;
  const embMid = halfSp + 8.5;
  const embFoot = halfSp + 17.5;
  const embankmentProfile: [number, number][] = [
    [-embFoot, -14.5],
    [-embMid, -4.5],
    [-embTop, -0.58],
    [embTop, -0.58],
    [embMid, -4.5],
    [embFoot, -14.5],
  ];

  const balTop = halfSp + 1.85;
  const balFoot = halfSp + 2.8;
  const ballastProfile: [number, number][] = [
    [-balFoot, -0.62],
    [-balTop, -0.15],
    [balTop, -0.15],
    [balFoot, -0.62],
  ];

  const brOuter = halfSp + 2.75;
  const brInner = halfSp + 2.35;
  const majorBridgeDeckProfile: [number, number][] = [
    [-brOuter, -1.35],
    [-brOuter, 0.55],
    [-brInner, 0.55],
    [-brInner, -0.2],
    [brInner, -0.2],
    [brInner, 0.55],
    [brOuter, 0.55],
    [brOuter, -1.35],
    [-brOuter, -1.35],
  ];

  // Stone masonry arch viaduct deck (Hlubočepské viadukty on Pražský Semmering!)
  const stoneViaductDeckProfile: [number, number][] = [
    [-brOuter, -2.6],
    [-brOuter, 1.05],
    [-brInner, 1.05],
    [-brInner, -0.2],
    [brInner, -0.2],
    [brInner, 1.05],
    [brOuter, 1.05],
    [brOuter, -2.6],
    [-brOuter, -2.6],
  ];

  // Clean low-profile concrete/plate-girder deck for short road/stream underpasses (< 70 m)
  const sBrOuter = halfSp + 2.8;
  const shortBridgeDeckProfile: [number, number][] = [
    [-sBrOuter, -1.25],
    [-sBrOuter, 1.05],
    [-brInner, 1.05],
    [-brInner, -0.2],
    [brInner, -0.2],
    [brInner, 1.05],
    [sBrOuter, 1.05],
    [sBrOuter, -1.25],
    [-sBrOuter, -1.25],
  ];

  const tunnelArchProfile: [number, number][] = [
    [-5.3, -0.5],
    [-5.3, 3.6],
    [-4.2, 6.0],
    [-2.0, 7.1],
    [0.0, 7.35],
    [2.0, 7.1],
    [4.2, 6.0],
    [5.3, 3.6],
    [5.3, -0.5],
  ];

  const railProfileFor = (latCenter: number): [number, number][] => [
    [latCenter - 0.055, -0.16],
    [latCenter - 0.045, 0.0],
    [latCenter + 0.045, 0.0],
    [latCenter + 0.055, -0.16],
  ];

  const railOffsets = single
    ? [-RAIL_HALF_GAUGE, RAIL_HALF_GAUGE]
    : [
        -halfSp - RAIL_HALF_GAUGE,
        -halfSp + RAIL_HALF_GAUGE,
        halfSp - RAIL_HALF_GAUGE,
        halfSp + RAIL_HALF_GAUGE,
      ];

  // Precompute contiguous bridge span lengths to distinguish river steel trusses, stone viaducts, and short underpasses
  const bridgeSpans: { s0: number; s1: number; len: number }[] = [];
  {
    const pts = spline.route.points;
    let bi = 0;
    while (bi < pts.length) {
      if (pts[bi].st === 'b') {
        const s0 = pts[bi].s;
        let be = bi;
        while (be < pts.length - 1 && pts[be + 1].st === 'b') be++;
        const s1 = pts[be].s;
        bridgeSpans.push({ s0, s1, len: s1 - s0 });
        bi = be + 1;
      } else {
        bi++;
      }
    }
  }
  const getBridgeSpanAt = (s: number) => bridgeSpans.find((b) => s >= b.s0 - 5 && s <= b.s1 + 5);
  const isMajorBridgeAt = (s: number) => {
    const sp = getBridgeSpanAt(s);
    return Boolean(sp && sp.len >= 70);
  };
  const isStoneViaductAt = (s: number) => {
    if (!single || s < 5000) return false;
    const sp = getBridgeSpanAt(s);
    return Boolean(sp && sp.len >= 35);
  };

  const totalLen = spline.lengthM;
  const numChunks = Math.ceil(totalLen / CHUNK_LEN_M);
  const dummy = new THREE.Object3D();
  const pierCoords: { x: number; y: number; z: number; yaw: number }[] = [];
  const viaductPierCoords: { x: number; y: number; z: number; yaw: number }[] = [];

  for (let c = 0; c < numChunks; c++) {
    const sStart = c * CHUNK_LEN_M;
    const sEnd = Math.min(totalLen, (c + 1) * CHUNK_LEN_M);
    const runSamples = spline.sampleAdaptiveRange(sStart, sEnd, 2.5, 10);

    const embPos: number[] = [];
    const balPos: number[] = [];
    const railPos: number[] = [];
    const bridgePos: number[] = [];
    const viaductPos: number[] = [];
    const trussPos: number[] = [];
    const tunnelPos: number[] = [];

    for (const rOff of railOffsets) {
      appendExtrudedProfile(runSamples, railProfileFor(rOff), railPos);
    }
    appendExtrudedProfile(runSamples, ballastProfile, balPos);

    let idx = 0;
    while (idx < runSamples.length - 1) {
      const st = runSamples[idx].structure;
      let endIdx = idx + 1;
      while (endIdx < runSamples.length - 1 && runSamples[endIdx].structure === st) endIdx++;
      const slice = runSamples.slice(idx, endIdx + 1);

      if (st === 'bridge') {
        const midS = (slice[0].s + slice[slice.length - 1].s) * 0.5;
        if (isStoneViaductAt(midS)) {
          // Pražský Semmering stone-masonry viaduct (Hlubočepské viadukty): warm sandstone deck + tall piers
          appendExtrudedProfile(slice, stoneViaductDeckProfile, viaductPos);
          let lastPierS = -999;
          for (let k = 1; k < slice.length - 1; k++) {
            const p = slice[k];
            if (p.s - lastPierS >= 18) {
              lastPierS = p.s;
              viaductPierCoords.push({ x: p.x, y: p.y, z: p.z, yaw: Math.atan2(p.tx, p.tz) });
            }
          }
        } else if (isMajorBridgeAt(midS)) {
          // Major river bridge (Vyšehradský most / Mokropecký most): riveted steel truss + concrete piers
          const trIn = halfSp + 2.25;
          const trOut = halfSp + 2.6;
          appendExtrudedProfile(slice, majorBridgeDeckProfile, bridgePos);
          appendExtrudedProfile(
            slice,
            [
              [-trOut, 3.25],
              [-trOut, 3.7],
              [-trIn, 3.7],
              [-trIn, 3.25],
            ],
            trussPos,
          );
          appendExtrudedProfile(
            slice,
            [
              [trIn, 3.25],
              [trIn, 3.7],
              [trOut, 3.7],
              [trOut, 3.25],
            ],
            trussPos,
          );
          let lastPierS = -999;
          for (let k = 1; k < slice.length - 1; k++) {
            const p = slice[k];
            if (p.s - lastPierS >= 36) {
              lastPierS = p.s;
              pierCoords.push({ x: p.x, y: p.y, z: p.z, yaw: Math.atan2(p.tx, p.tz) });
            }
          }
        } else {
          // Short road/creek underpass bridge: sleek concrete plate-girder span (no central pier blocking road!)
          appendExtrudedProfile(slice, shortBridgeDeckProfile, bridgePos);
        }
      } else if (st === 'tunnel') {
        appendExtrudedProfile(slice, tunnelArchProfile, tunnelPos);
      } else {
        appendExtrudedProfile(slice, embankmentProfile, embPos);
      }

      idx = endIdx;
    }

    const chunkGroup = new THREE.Group();
    const mEmb = makeMesh(embPos, embMat);
    const mBal = makeMesh(balPos, ballastMat);
    const mRail = makeMesh(railPos, railMat);
    const mBridge = makeMesh(bridgePos, bridgeConcreteMat);
    const mViaduct = makeMesh(viaductPos, viaductStoneMat);
    const mTruss = makeMesh(trussPos, bridgeSteelMat);
    const mTun = makeMesh(tunnelPos, tunnelInnerMat);
    if (mEmb) chunkGroup.add(mEmb);
    if (mBal) chunkGroup.add(mBal);
    if (mRail) chunkGroup.add(mRail);
    if (mBridge) chunkGroup.add(mBridge);
    if (mViaduct) chunkGroup.add(mViaduct);
    if (mTruss) chunkGroup.add(mTruss);
    if (mTun) chunkGroup.add(mTun);
    group.add(chunkGroup);

    // Instanced concrete sleepers
    const sleeperStep = 0.8;
    const perTrack = Math.floor((sEnd - sStart) / sleeperStep);
    const totalSleepers = perTrack * trackOffsets.length;
    if (totalSleepers > 0) {
      const sMesh = new THREE.InstancedMesh(sleeperGeo, sleeperMat, totalSleepers);
      let k = 0;
      for (let i = 0; i < perTrack; i++) {
        const s = sStart + i * sleeperStep;
        const smp = spline.sample(s, 0);
        const yaw = Math.atan2(smp.tx, smp.tz);
        const pitch = -Math.asin(Math.max(-0.5, Math.min(0.5, smp.ty)));
        for (const tOff of trackOffsets) {
          dummy.position.set(smp.x + smp.rx * tOff, smp.y - 0.19, smp.z + smp.rz * tOff);
          dummy.rotation.set(pitch, yaw, 0, 'YXZ');
          dummy.scale.set(1, 1, 1);
          dummy.updateMatrix();
          sMesh.setMatrixAt(k++, dummy.matrix);
        }
      }
      sMesh.instanceMatrix.needsUpdate = true;
      const mid = spline.sample((sStart + sEnd) * 0.5, 0);
      sMesh.boundingSphere = new THREE.Sphere(new THREE.Vector3(mid.x, mid.y, mid.z), CHUNK_LEN_M * 0.65);
      sMesh.frustumCulled = true;
      group.add(sMesh);
      sleeperChunks.push({ cx: mid.x, cz: mid.z, mesh: sMesh });
    }
  }

  // Solid concrete bridge abutments (opěry) at both ends of every railway bridge
  const abutGeo = new THREE.BoxGeometry(halfSp * 2 + 6.6, 9.0, 4.2);
  const abutMesh = new THREE.InstancedMesh(abutGeo, bridgeConcreteMat, Math.max(1, bridgeSpans.length * 2));
  let abK = 0;
  for (const br of bridgeSpans) {
    for (const sEnd of [br.s0, br.s1]) {
      const smp = spline.sample(sEnd, 0);
      dummy.position.set(smp.x, smp.y - 5.2, smp.z);
      dummy.rotation.set(0, Math.atan2(smp.tx, smp.tz), 0);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      abutMesh.setMatrixAt(abK++, dummy.matrix);
    }
  }
  abutMesh.count = abK;
  abutMesh.instanceMatrix.needsUpdate = true;
  if (abK > 0) group.add(abutMesh);

  // Instanced piers + truss verticals for major river bridges
  if (pierCoords.length > 0) {
    const pierGeo = new THREE.BoxGeometry(halfSp * 2 + 4.6, 18, 2.2);
    const pierMesh = new THREE.InstancedMesh(pierGeo, bridgeConcreteMat, pierCoords.length);
    const strutGeo = new THREE.BoxGeometry(0.32, 3.6, 0.32);
    const strutMesh = new THREE.InstancedMesh(strutGeo, bridgeSteelMat, pierCoords.length * 4);
    const trussSide = halfSp + 2.4;
    let sk = 0;
    for (let i = 0; i < pierCoords.length; i++) {
      const p = pierCoords[i];
      dummy.position.set(p.x, p.y - 10.2, p.z);
      dummy.rotation.set(0, p.yaw, 0);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      pierMesh.setMatrixAt(i, dummy.matrix);

      const rx = Math.cos(p.yaw);
      const rz = -Math.sin(p.yaw);
      for (const side of [-trussSide, trussSide]) {
        for (const dz of [-4, 4]) {
          dummy.position.set(p.x + rx * side + Math.sin(p.yaw) * dz, p.y + 1.85, p.z + rz * side + Math.cos(p.yaw) * dz);
          dummy.rotation.set(0, p.yaw, 0);
          dummy.updateMatrix();
          strutMesh.setMatrixAt(sk++, dummy.matrix);
        }
      }
    }
    pierMesh.instanceMatrix.needsUpdate = true;
    strutMesh.instanceMatrix.needsUpdate = true;
    group.add(pierMesh, strutMesh);
  }

  // 3D Elevated Road Overpasses (silniční nadjezdy nad tratí, clearing catenary cleanly at +7.45 m!)
  for (const ov of spline.route.roadOverpasses ?? []) {
    const smp = spline.sample(ov.s, 0);
    const ovGroup = new THREE.Group();
    ovGroup.position.set(smp.x, smp.y, smp.z);
    // Align bridge deck with actual road direction (clamped near perpendicular if very acute)
    const trackYaw = Math.atan2(smp.tx, smp.tz);
    const roadYaw = Math.atan2(Math.cos(ov.roadAngleRad), Math.sin(ov.roadAngleRad));
    let relAngle = roadYaw - trackYaw;
    while (relAngle > Math.PI * 0.5) relAngle -= Math.PI;
    while (relAngle < -Math.PI * 0.5) relAngle += Math.PI;
    // Keep bridge angle at least 42 deg from track so piers sit comfortably outside double track
    if (Math.abs(relAngle) < 0.72) relAngle = relAngle >= 0 ? Math.PI * 0.5 : -Math.PI * 0.5;
    ovGroup.rotation.y = trackYaw + relAngle;

    const spanLen = 28;
    const deckY = 7.45; // bottom at +6.95 m, cleanly above 5.5-6.7 m catenary!
    const w = ov.widthM;

    const deck = new THREE.Mesh(new THREE.BoxGeometry(w, 0.95, spanLen), bridgeConcreteMat);
    deck.position.set(0, deckY, 0);
    const asphalt = new THREE.Mesh(new THREE.BoxGeometry(w - 0.9, 0.12, spanLen + 0.2), roadAsphaltMat);
    asphalt.position.set(0, deckY + 0.52, 0);
    const railL = new THREE.Mesh(new THREE.BoxGeometry(0.45, 0.95, spanLen), bridgeConcreteMat);
    railL.position.set(-w * 0.5 + 0.25, deckY + 0.9, 0);
    const railR = new THREE.Mesh(new THREE.BoxGeometry(0.45, 0.95, spanLen), bridgeConcreteMat);
    railR.position.set(w * 0.5 - 0.25, deckY + 0.9, 0);

    // Outer concrete bridge piers on both sides of the double track + sloped road approach ramps
    for (const endSign of [-1, 1]) {
      const pier = new THREE.Mesh(new THREE.BoxGeometry(w - 0.8, 12.0, 2.4), bridgeConcreteMat);
      pier.position.set(0, deckY - 6.3, endSign * (spanLen * 0.5 - 1.2));
      ovGroup.add(pier);

      // Sloped approach ramp descending smoothly into surrounding ground (asphalt flush on ramp!)
      const rampLen = 46;
      const rampGroup = new THREE.Group();
      rampGroup.position.set(0, deckY - 0.1, endSign * (spanLen * 0.5));
      rampGroup.rotation.x = endSign * 0.17;
      const rampBody = new THREE.Mesh(new THREE.BoxGeometry(w + 2.6, 10.5, rampLen), embMat);
      rampBody.position.set(0, -5.25, endSign * (rampLen * 0.5));
      const rampRoad = new THREE.Mesh(new THREE.BoxGeometry(w - 0.9, 0.16, rampLen), roadAsphaltMat);
      rampRoad.position.set(0, 0.08, endSign * (rampLen * 0.5));
      rampGroup.add(rampBody, rampRoad);
      ovGroup.add(rampGroup);
    }

    ovGroup.add(deck, asphalt, railL, railR);
    group.add(ovGroup);
  }

  // Solid, closed 3D Tunnel Portals + naturally sloped hillside blocks (zero sky slits, zero floating polygons!)
  for (const pt of spline.tunnelPortals) {
    const portal = new THREE.Group();
    portal.position.set(pt.x, pt.y, pt.z);
    portal.rotation.y = Math.atan2(pt.tx, pt.tz);

    const outDir = pt.isEntry ? -1 : 1; // direction toward open track
    const inDir = -outDir;              // direction into tunnel hill

    // 1. Concrete portal headwall + inner collar sleeve sealing the arch transition completely (zero sky gaps!)
    const leftPillar = new THREE.Mesh(new THREE.BoxGeometry(6.4, 13.0, 5.2), tunnelPortalMat);
    leftPillar.position.set(-8.35, 5.2, inDir * 1.2);
    const rightPillar = new THREE.Mesh(new THREE.BoxGeometry(6.4, 13.0, 5.2), tunnelPortalMat);
    rightPillar.position.set(8.35, 5.2, inDir * 1.2);
    // Bottom of lintel sits at y = 6.95 m (clears 5.5 m catenary by 1.45 m, overlaps 7.35 m tunnel arch crown!)
    const lintel = new THREE.Mesh(new THREE.BoxGeometry(23.1, 6.2, 5.2), tunnelPortalMat);
    lintel.position.set(0, 10.05, inDir * 1.2);

    // Upper-left & upper-right concrete arch spandrel wedges closing the curved arch corners seamlessly
    const spandrelL = new THREE.Mesh(new THREE.BoxGeometry(3.2, 3.2, 5.2), tunnelPortalMat);
    spandrelL.position.set(-4.9, 6.9, inDir * 1.2);
    spandrelL.rotation.z = 0.72;
    const spandrelR = new THREE.Mesh(new THREE.BoxGeometry(3.2, 3.2, 5.2), tunnelPortalMat);
    spandrelR.position.set(4.9, 6.9, inDir * 1.2);
    spandrelR.rotation.z = -0.72;

    // Short dark inner collar extending 10 m inside portal so curved arch meets flat portal with 0 mm gap
    const collarL = new THREE.Mesh(new THREE.BoxGeometry(0.6, 7.6, 12), tunnelInnerMat);
    collarL.position.set(-5.3, 3.6, inDir * 5);
    const collarR = new THREE.Mesh(new THREE.BoxGeometry(0.6, 7.6, 12), tunnelInnerMat);
    collarR.position.set(5.3, 3.6, inDir * 5);
    const collarTop = new THREE.Mesh(new THREE.BoxGeometry(11.2, 0.8, 12), tunnelInnerMat);
    collarTop.position.set(0, 7.35, inDir * 5);

    // 2. Concrete approach retaining walls flanking the open cutting
    const wingL = new THREE.Mesh(new THREE.BoxGeometry(2.2, 6.6, 44), tunnelPortalMat);
    wingL.position.set(-8.6, 2.2, outDir * 22);
    wingL.rotation.y = outDir * 0.14;
    const wingR = new THREE.Mesh(new THREE.BoxGeometry(2.2, 6.6, 44), tunnelPortalMat);
    wingR.position.set(8.6, 2.2, outDir * 22);
    wingR.rotation.y = -outDir * 0.14;

    // 3. Naturally sloped earth hillside flanks + solid hill crown strictly OUTSIDE curved tunnel bore
    const hillLeft = new THREE.Mesh(new THREE.BoxGeometry(64, 22, 110), hillSealMat);
    hillLeft.position.set(-51, 3.0, inDir * 16);
    hillLeft.rotation.z = -0.22;
    const hillRight = new THREE.Mesh(new THREE.BoxGeometry(64, 22, 110), hillSealMat);
    hillRight.position.set(51, 3.0, inDir * 16);
    hillRight.rotation.z = 0.22;
    const hillCrown = new THREE.Mesh(new THREE.BoxGeometry(156, 9.0, 96), hillSealMat);
    hillCrown.position.set(0, 14.5, inDir * 48);
    const cuttingFloor = new THREE.Mesh(new THREE.BoxGeometry(144, 2.4, 92), embMat);
    cuttingFloor.position.set(0, -1.9, outDir * 38);

    portal.add(
      leftPillar,
      rightPillar,
      lintel,
      spandrelL,
      spandrelR,
      collarL,
      collarR,
      collarTop,
      wingL,
      wingR,
      hillLeft,
      hillRight,
      hillCrown,
      cuttingFloor,
    );
    group.add(portal);
  }

  // Tall stone-masonry piers for Pražský Semmering viaducts (reaching 26 m down into Prokopské údolí!)
  if (viaductPierCoords.length > 0) {
    const vPierGeo = new THREE.BoxGeometry(halfSp * 2 + 5.2, 26, 2.8);
    const vPierMesh = new THREE.InstancedMesh(vPierGeo, viaductStoneMat, viaductPierCoords.length);
    for (let i = 0; i < viaductPierCoords.length; i++) {
      const p = viaductPierCoords[i];
      dummy.position.set(p.x, p.y - 14.8, p.z);
      dummy.rotation.set(0, p.yaw, 0);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      vPierMesh.setMatrixAt(i, dummy.matrix);
    }
    vPierMesh.instanceMatrix.needsUpdate = true;
    group.add(vPierMesh);
  }

  // Heuristic Retaining Walls (opěrné zdi) along steep hillside cuttings
  const rwConcretePos: number[] = [];
  const rwStonePos: number[] = [];
  for (const rw of spline.route.retainingWalls ?? []) {
    const samples = spline.sampleAdaptiveRange(rw.s0, rw.s1, 4, 12);
    const innerLat = rw.side * (halfSp + 3.45);
    const outerLat = rw.side * (halfSp + 4.45);
    const h = rw.heightM;
    const profile: [number, number][] =
      rw.side === 1
        ? [
            [innerLat, -1.5],
            [innerLat + 0.25, h],
            [outerLat, h],
            [outerLat, -1.5],
          ]
        : [
            [outerLat, -1.5],
            [outerLat, h],
            [innerLat - 0.25, h],
            [innerLat, -1.5],
          ];
    appendExtrudedProfile(samples, profile, rw.kind === 'stone' ? rwStonePos : rwConcretePos);
  }
  const mRwConc = makeMesh(rwConcretePos, tunnelPortalMat);
  const mRwStone = makeMesh(rwStonePos, viaductStoneMat);
  if (mRwConc) group.add(mRwConc);
  if (mRwStone) group.add(mRwStone);

  // Heuristic Czech SŽ Acoustic Noise Barriers (protihlukové stěny) in dense residential towns along Corridor 171
  const nbPlinthPos: number[] = [];
  const nbPanelPos: number[] = [];
  const nbPosts: { x: number; y: number; z: number; yaw: number }[] = [];
  for (const nb of spline.route.noiseBarriers ?? []) {
    const samples = spline.sampleAdaptiveRange(nb.s0, nb.s1, 4, 12);
    const lat0 = nb.side * (halfSp + 3.65);
    const lat1 = nb.side * (halfSp + 3.88);
    const plinthProfile: [number, number][] =
      nb.side === 1
        ? [
            [lat0, -1.0],
            [lat0, 0.95],
            [lat1, 0.95],
            [lat1, -1.0],
          ]
        : [
            [lat1, -1.0],
            [lat1, 0.95],
            [lat0, 0.95],
            [lat0, -1.0],
          ];
    const panelProfile: [number, number][] =
      nb.side === 1
        ? [
            [lat0 + 0.04, 0.95],
            [lat0 + 0.04, 3.15],
            [lat1 - 0.04, 3.15],
            [lat1 - 0.04, 0.95],
          ]
        : [
            [lat1 + 0.04, 0.95],
            [lat1 + 0.04, 3.15],
            [lat0 - 0.04, 3.15],
            [lat0 - 0.04, 0.95],
          ];
    appendExtrudedProfile(samples, plinthProfile, nbPlinthPos);
    appendExtrudedProfile(samples, panelProfile, nbPanelPos);

    for (let s = nb.s0; s <= nb.s1; s += 6) {
      const smp = spline.sample(s, nb.side * (halfSp + 3.76));
      nbPosts.push({ x: smp.x, y: smp.y, z: smp.z, yaw: Math.atan2(smp.tx, smp.tz) });
    }
  }
  const nbPanelMat = new THREE.MeshLambertMaterial({ color: '#5c7288', flatShading: true, side: THREE.DoubleSide });
  const mNbPlinth = makeMesh(nbPlinthPos, bridgeConcreteMat);
  const mNbPanel = makeMesh(nbPanelPos, nbPanelMat);
  if (mNbPlinth) group.add(mNbPlinth);
  if (mNbPanel) group.add(mNbPanel);
  if (nbPosts.length > 0) {
    const postGeo = new THREE.BoxGeometry(0.28, 3.4, 0.16);
    const postMesh = new THREE.InstancedMesh(postGeo, bridgeSteelMat, nbPosts.length);
    for (let i = 0; i < nbPosts.length; i++) {
      const p = nbPosts[i];
      dummy.position.set(p.x, p.y + 1.5, p.z);
      dummy.rotation.set(0, p.yaw, 0);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      postMesh.setMatrixAt(i, dummy.matrix);
    }
    postMesh.instanceMatrix.needsUpdate = true;
    group.add(postMesh);
  }

  // Buffer stops (zarážedla) at both terminals
  const bufRedMat = new THREE.MeshLambertMaterial({ color: '#c83228', flatShading: true });
  const bufWhiteMat = new THREE.MeshLambertMaterial({ color: '#eef2f6', flatShading: true });
  for (const sEnd of [6, totalLen - 6]) {
    const smp = spline.sample(sEnd, 0);
    const yaw = Math.atan2(smp.tx, smp.tz);
    for (const tOff of trackOffsets) {
      const stop = new THREE.Group();
      stop.position.set(smp.x + smp.rx * tOff, smp.y, smp.z + smp.rz * tOff);
      stop.rotation.y = yaw;
      const beam = new THREE.Mesh(new THREE.BoxGeometry(2.2, 0.45, 0.35), bufRedMat);
      beam.position.set(0, 1.05, 0);
      const stripe = new THREE.Mesh(new THREE.BoxGeometry(0.7, 0.47, 0.38), bufWhiteMat);
      stripe.position.set(0, 1.05, 0);
      const legL = new THREE.Mesh(new THREE.BoxGeometry(0.18, 1.2, 1.8), bufRedMat);
      legL.position.set(-0.72, 0.55, 0);
      const legR = new THREE.Mesh(new THREE.BoxGeometry(0.18, 1.2, 1.8), bufRedMat);
      legR.position.set(0.72, 0.55, 0);
      stop.add(beam, stripe, legL, legR);
      group.add(stop);
    }
  }

  return {
    group,
    updateLod(camPos: THREE.Vector3) {
      for (let i = 0; i < sleeperChunks.length; i++) {
        const sc = sleeperChunks[i];
        const d = Math.hypot(sc.cx - camPos.x, sc.cz - camPos.z);
        sc.mesh.visible = d < 1650;
      }
    },
  };
}
