import * as THREE from 'three';
import type { TrackSpline } from '../rail/trackSpline';
import type { TerrainQuery } from '../physics/terrainQuery';
import type { DetailedYardData } from './types';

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

export interface TrackWorldOptions {
  bufferStart?: boolean;
  bufferEnd?: boolean;
  ballastPolygonOffset?: boolean;
  skipSleepersUntilS?: number;
}

/**
 * Textureless low-poly 3D track builder:
 * - Curvature-adaptive cubic spline sampling (2.5 m in curves, 10 m on straights)
 * - Compact ballast edge skirt (terrain mesh carries the full 1:1.5 embankment & cutting slopes)
 * - Distinct Major River Truss Bridges (>= 70 m), Stone Viaducts (Semmering), and Short Underpasses
 * - 3D Elevated Road Overpasses (silniční nadjezdy) respecting terrain deck height & ramps
 * - Solid closed 3D Tunnel Portals with retaining wing walls (no floating hill boxes)
 * - Distance-LOD instanced concrete sleepers & buffer stops
 */
export function buildTrackWorld(spline: TrackSpline, opts: TrackWorldOptions = {}): TrackWorldHandle {
  const group = new THREE.Group();
  const sleeperChunks: SleeperChunk[] = [];
  const polyOff = Boolean(opts.ballastPolygonOffset);

  const embMat = new THREE.MeshLambertMaterial({
    color: '#61724c',
    flatShading: true,
    side: THREE.DoubleSide,
    polygonOffset: polyOff,
    polygonOffsetFactor: polyOff ? 2 : 0,
    polygonOffsetUnits: polyOff ? 2 : 0,
  });
  const ballastMat = new THREE.MeshLambertMaterial({
    color: '#5b544c',
    flatShading: true,
    side: THREE.DoubleSide,
    polygonOffset: polyOff,
    polygonOffsetFactor: polyOff ? 2 : 0,
    polygonOffsetUnits: polyOff ? 2 : 0,
  });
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
  const tunnelInnerMat = new THREE.MeshLambertMaterial({ color: '#1b1e23', flatShading: true, side: THREE.DoubleSide });
  const sleeperMat = new THREE.MeshLambertMaterial({ color: '#8e8d87', flatShading: true });
  const sleeperGeo = new THREE.BoxGeometry(2.55, 0.14, 0.24);

  const single = spline.trackCount === 1;
  const halfSp = spline.halfTrackSpacingM; // 0 for single-track, 2.1 for double-track
  const trackOffsets = single ? [0] : [-halfSp, halfSp];

  // Compact ballast-toe skirt that blends seamlessly into the conforming corridor terrain
  const embTop = halfSp + 2.75;
  const embFoot = halfSp + 4.7;
  const embankmentProfile: [number, number][] = [
    [-embFoot, -2.1],
    [-embTop, -0.58],
    [embTop, -0.58],
    [embFoot, -2.1],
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
    if (!single) return false;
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
    const skipUntil = opts.skipSleepersUntilS ?? 0;
    const effStart = Math.max(sStart, skipUntil);
    const perTrack = effStart < sEnd ? Math.floor((sEnd - effStart) / sleeperStep) : 0;
    const totalSleepers = perTrack * trackOffsets.length;
    if (totalSleepers > 0) {
      const sMesh = new THREE.InstancedMesh(sleeperGeo, sleeperMat, totalSleepers);
      let k = 0;
      for (let i = 0; i < perTrack; i++) {
        const s = effStart + i * sleeperStep;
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
      const mid = spline.sample((effStart + sEnd) * 0.5, 0);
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
    const deckY = ov.deckDy ?? 7.45; // bottom at >= +6.95 m, cleanly above catenary!
    const useRamps = ov.ramps !== false;
    const w = ov.widthM;

    const deck = new THREE.Mesh(new THREE.BoxGeometry(w, 0.95, spanLen), bridgeConcreteMat);
    deck.position.set(0, deckY, 0);
    const asphalt = new THREE.Mesh(new THREE.BoxGeometry(w - 0.9, 0.12, spanLen + 0.2), roadAsphaltMat);
    asphalt.position.set(0, deckY + 0.52, 0);
    const railL = new THREE.Mesh(new THREE.BoxGeometry(0.45, 0.95, spanLen), bridgeConcreteMat);
    railL.position.set(-w * 0.5 + 0.25, deckY + 0.9, 0);
    const railR = new THREE.Mesh(new THREE.BoxGeometry(0.45, 0.95, spanLen), bridgeConcreteMat);
    railR.position.set(w * 0.5 - 0.25, deckY + 0.9, 0);

    // Outer concrete bridge piers on both sides of the double track + optional sloped road approach ramps
    for (const endSign of [-1, 1]) {
      const pierH = Math.max(12.0, deckY + 5.0);
      const pier = new THREE.Mesh(new THREE.BoxGeometry(w - 0.8, pierH, 2.4), bridgeConcreteMat);
      pier.position.set(0, deckY - pierH * 0.5 - 0.3, endSign * (spanLen * 0.5 - 1.2));
      ovGroup.add(pier);

      if (useRamps) {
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
    }

    ovGroup.add(deck, asphalt, railL, railR);
    group.add(ovGroup);
  }

  // Solid, closed 3D Tunnel Portals (conforming corridor terrain + portal apron/cap handle the hillside!)
  for (const pt of spline.tunnelPortals) {
    const portal = new THREE.Group();
    portal.position.set(pt.x, pt.y, pt.z);
    portal.rotation.y = Math.atan2(pt.tx, pt.tz);

    const outDir = pt.isEntry ? -1 : 1; // direction toward open track
    const inDir = -outDir;              // direction into tunnel hill

    // 1. Concrete portal headwall + inner collar sleeve sealing the arch transition completely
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
    const wingL = new THREE.Mesh(new THREE.BoxGeometry(2.2, 6.6, 36), tunnelPortalMat);
    wingL.position.set(-8.6, 2.2, outDir * 18);
    wingL.rotation.y = outDir * 0.12;
    const wingR = new THREE.Mesh(new THREE.BoxGeometry(2.2, 6.6, 36), tunnelPortalMat);
    wingR.position.set(8.6, 2.2, outDir * 18);
    wingR.rotation.y = -outDir * 0.12;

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

  // Heuristic Retaining Walls (opěrné zdi) along steep hillside cuttings (positioned outside drainage ditch)
  const rwConcretePos: number[] = [];
  const rwStonePos: number[] = [];
  for (const rw of spline.route.retainingWalls ?? []) {
    const samples = spline.sampleAdaptiveRange(rw.s0, rw.s1, 4, 12);
    const innerLat = rw.side * (halfSp + 5.0);
    const outerLat = rw.side * (halfSp + 5.9);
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

  // Buffer stops (zarážedla) at terminals
  const bufRedMat = new THREE.MeshLambertMaterial({ color: '#c83228', flatShading: true });
  const bufWhiteMat = new THREE.MeshLambertMaterial({ color: '#eef2f6', flatShading: true });
  const bufEnds: number[] = [];
  if (opts.bufferStart !== false) bufEnds.push(6);
  if (opts.bufferEnd !== false) bufEnds.push(totalLen - 6);
  for (const sEnd of bufEnds) {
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

/**
 * Builds the 3D railway turnout (výhybka) + double-track crossover (kolejový přejezd)
 * where a single-track branch (Line 122) diverges from a shared double-track trunk (Line 171):
 * - Long switch timbers spanning both diverging tracks for u in [0, 40] m
 * - Steel switch machine (přestavník), tie rod, and classic Czech black/white switch lantern (výhybkové návěstidlo)
 * - Double-track crossover rails & sleepers for the return track in [sJ - 150, sJ - 40]
 */
export function buildJunctionWorld(
  trunkSpline: TrackSpline,
  branchSpline: TrackSpline,
  repySpline: TrackSpline,
  sJunction: number,
  side: -1 | 1,
): THREE.Group {
  const group = new THREE.Group();
  const halfSp = trunkSpline.halfTrackSpacingM;
  const trackALat = side * halfSp; // diverging trunk rail center

  const timberMat = new THREE.MeshLambertMaterial({ color: '#6b5e50', flatShading: true });
  const steelMat = new THREE.MeshLambertMaterial({ color: '#4d5761', flatShading: true });
  const darkMat = new THREE.MeshLambertMaterial({ color: '#22262b', flatShading: true });
  const whiteMat = new THREE.MeshLambertMaterial({ color: '#f2f5f8', flatShading: true });
  const railMat = new THREE.MeshPhongMaterial({
    color: '#c2ccd6',
    specular: new THREE.Color('#ffffff'),
    shininess: 65,
    flatShading: true,
    side: THREE.DoubleSide,
  });
  const sleeperMat = new THREE.MeshLambertMaterial({ color: '#8e8d87', flatShading: true });

  // 1. Long switch timbers in u = [0, 40] m spanning trunk track A and diverging branch
  const timberGeo = new THREE.BoxGeometry(1, 0.15, 0.26);
  const timberStep = 0.85;
  const nTimbers = Math.floor(40 / timberStep);
  const timberMesh = new THREE.InstancedMesh(timberGeo, timberMat, nTimbers);
  const dummy = new THREE.Object3D();
  for (let i = 0; i < nTimbers; i++) {
    const u = i * timberStep;
    const tA = trunkSpline.sample(sJunction + u, trackALat);
    const bP = branchSpline.sample(u, 0);
    // Lateral separation of branch from trunk track A along trunk's right vector
    const dx = bP.x - tA.x;
    const dz = bP.z - tA.z;
    const sep = dx * tA.rx + dz * tA.rz;
    const minLat = Math.min(0, sep) - 1.3;
    const maxLat = Math.max(0, sep) + 1.3;
    const width = Math.min(6.4, maxLat - minLat);
    const midLat = (minLat + maxLat) * 0.5;
    const yaw = Math.atan2(tA.tx, tA.tz);
    const pitch = -Math.asin(Math.max(-0.5, Math.min(0.5, tA.ty)));

    dummy.position.set(tA.x + tA.rx * midLat, tA.y - 0.185, tA.z + tA.rz * midLat);
    dummy.rotation.set(pitch, yaw, 0, 'YXZ');
    dummy.scale.set(width, 1, 1);
    dummy.updateMatrix();
    timberMesh.setMatrixAt(i, dummy.matrix);
  }
  timberMesh.instanceMatrix.needsUpdate = true;
  group.add(timberMesh);

  // 2. Switch machine (přestavník) + tie rod + Czech výhybkové návěstidlo at sJunction
  const pJ = trunkSpline.sample(sJunction, trackALat);
  const yawJ = Math.atan2(pJ.tx, pJ.tz);
  const swGroup = new THREE.Group();
  swGroup.position.set(pJ.x, pJ.y, pJ.z);
  swGroup.rotation.y = yawJ;

  // Note: with rotation.y = atan2(tx, tz), local +Z = forward tangent, so local -X = right (+side)
  const localOut = -side;
  const boxX = localOut * 1.95;
  const motorBox = new THREE.Mesh(new THREE.BoxGeometry(0.68, 0.34, 0.95), steelMat);
  motorBox.position.set(boxX, 0.02, 0);
  const tieRod = new THREE.Mesh(new THREE.BoxGeometry(1.75, 0.06, 0.08), steelMat);
  tieRod.position.set(localOut * 1.0, -0.08, 0);

  // Classic Czech black/white illuminated switch indicator lantern (výhybkové návěstidlo)
  const post = new THREE.Mesh(new THREE.BoxGeometry(0.1, 1.35, 0.1), darkMat);
  post.position.set(boxX + localOut * 0.45, 0.62, 0.55);
  const lanternBody = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.42, 0.42), darkMat);
  lanternBody.position.set(boxX + localOut * 0.45, 1.35, 0.55);
  const arrowFace = new THREE.Mesh(new THREE.BoxGeometry(0.32, 0.16, 0.45), whiteMat);
  arrowFace.position.set(boxX + localOut * 0.45, 1.35, 0.55);
  arrowFace.rotation.z = localOut * 0.35;

  swGroup.add(motorBox, tieRod, post, lanternBody, arrowFace);
  group.add(swGroup);

  // 3. Double-track crossover (kolejový přejezd) for track B in [sJ - 150, sJ - 40]
  const trackBIndex: 0 | 1 = side > 0 ? 1 : 0;
  const cStart = Math.max(0, sJunction - 150);
  const cEnd = Math.max(cStart + 10, sJunction - 40);
  const cSamples: { x: number; y: number; z: number; rx: number; rz: number }[] = [];
  const cStep = 2.0;
  for (let s = cStart; s <= cEnd + 0.01; s += cStep) {
    const cs = Math.min(cEnd, s);
    const lat = repySpline.laneOffset(trackBIndex, cs);
    const p0 = repySpline.sample(cs, lat);
    const p1 = repySpline.sample(Math.min(repySpline.lengthM, cs + 0.5), repySpline.laneOffset(trackBIndex, Math.min(repySpline.lengthM, cs + 0.5)));
    const dx = p1.x - p0.x;
    const dz = p1.z - p0.z;
    const len = Math.hypot(dx, dz) || 1;
    const rx = -dz / len;
    const rz = dx / len;
    cSamples.push({ x: p0.x, y: p0.y, z: p0.z, rx, rz });
  }

  const railProfileFor = (latCenter: number): [number, number][] => [
    [latCenter - 0.055, -0.16],
    [latCenter - 0.045, 0.0],
    [latCenter + 0.045, 0.0],
    [latCenter + 0.055, -0.16],
  ];
  const crossRailPos: number[] = [];
  appendExtrudedProfile(cSamples, railProfileFor(-RAIL_HALF_GAUGE), crossRailPos);
  appendExtrudedProfile(cSamples, railProfileFor(RAIL_HALF_GAUGE), crossRailPos);
  const mCrossRail = makeMesh(crossRailPos, railMat);
  if (mCrossRail) group.add(mCrossRail);

  // Crossover sleepers
  const sleeperGeo = new THREE.BoxGeometry(2.5, 0.14, 0.24);
  const cSleepStep = 0.9;
  const nCrossSleep = Math.floor((cEnd - cStart) / cSleepStep);
  if (nCrossSleep > 0) {
    const csMesh = new THREE.InstancedMesh(sleeperGeo, sleeperMat, nCrossSleep);
    for (let i = 0; i < nCrossSleep; i++) {
      const s = cStart + i * cSleepStep;
      const lat = repySpline.laneOffset(trackBIndex, s);
      const p0 = repySpline.sample(s, lat);
      const p1 = repySpline.sample(s + 0.5, repySpline.laneOffset(trackBIndex, s + 0.5));
      const dx = p1.x - p0.x;
      const dy = p1.y - p0.y;
      const dz = p1.z - p0.z;
      const len = Math.hypot(dx, dy, dz) || 1;
      const yaw = Math.atan2(dx, dz);
      const pitch = -Math.asin(Math.max(-0.5, Math.min(0.5, dy / len)));
      dummy.position.set(p0.x, p0.y - 0.19, p0.z);
      dummy.rotation.set(pitch, yaw, 0, 'YXZ');
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      csMesh.setMatrixAt(i, dummy.matrix);
    }
    csMesh.instanceMatrix.needsUpdate = true;
    group.add(csMesh);
  }

  return group;
}

/**
 * Builds the expanded 6-track Praha hl.n. station yard & throat (s = 0..435 m):
 * - 4 additional platform tracks at lateral offsets -13.7, -9.5, +9.5 (Semmering / Line 122!), +13.7 m
 * - Wide gravel ballast apron tapering cleanly into the Vinohradské tunely approach
 * - Smoothstep throat curves merging all yard tracks into the double-track mainline (-2.1 / +2.1 m),
 *   matching Line 122's exact lane keyframes (both departure +9.5 -> +2.1 and return +9.5 -> -2.1)
 * - Instanced sleepers, buffer stops at s = 6 m, and throat switch machines
 */
export function buildPrahaHlnYard(trunkSpline: TrackSpline): THREE.Group {
  const group = new THREE.Group();

  const ballastMat = new THREE.MeshLambertMaterial({
    color: '#5b544c',
    flatShading: true,
    side: THREE.DoubleSide,
    polygonOffset: true,
    polygonOffsetFactor: 2,
    polygonOffsetUnits: 2,
  });
  const railMat = new THREE.MeshPhongMaterial({
    color: '#c2ccd6',
    specular: new THREE.Color('#ffffff'),
    shininess: 65,
    flatShading: true,
    side: THREE.DoubleSide,
  });
  const sleeperMat = new THREE.MeshLambertMaterial({ color: '#8e8d87', flatShading: true });
  const bufRedMat = new THREE.MeshLambertMaterial({ color: '#c83228', flatShading: true });
  const bufWhiteMat = new THREE.MeshLambertMaterial({ color: '#eef2f6', flatShading: true });
  const steelMat = new THREE.MeshLambertMaterial({ color: '#4d5761', flatShading: true });

  const smoothstep = (t: number) => {
    const c = Math.max(0, Math.min(1, t));
    return c * c * (3 - 2 * c);
  };

  // 1. Wide gravel ballast apron under the 6-track station & throat (s = 0..435 m)
  const balPos: number[] = [];
  const sMax = Math.min(435, trunkSpline.lengthM - 10);
  const balStep = 6;
  const balPts: { x: number; y: number; z: number; rx: number; rz: number; halfW: number }[] = [];
  for (let s = 0; s <= sMax + 0.01; s += balStep) {
    const cs = Math.min(sMax, s);
    const p = trunkSpline.sample(cs, 0);
    const u = cs <= 285 ? 0 : smoothstep((cs - 285) / 150);
    const halfW = 16.5 * (1 - u) + 4.8 * u;
    balPts.push({ x: p.x, y: p.y, z: p.z, rx: p.rx, rz: p.rz, halfW });
  }
  for (let i = 0; i < balPts.length - 1; i++) {
    const a = balPts[i];
    const b = balPts[i + 1];
    const axL = a.x - a.rx * a.halfW, azL = a.z - a.rz * a.halfW;
    const axR = a.x + a.rx * a.halfW, azR = a.z + a.rz * a.halfW;
    const bxL = b.x - b.rx * b.halfW, bzL = b.z - b.rz * b.halfW;
    const bxR = b.x + b.rx * b.halfW, bzR = b.z + b.rz * b.halfW;
    const ay = a.y - 0.22;
    const by = b.y - 0.22;
    balPos.push(
      axL, ay, azL, bxL, by, bzL, axR, ay, azR,
      axR, ay, azR, bxL, by, bzL, bxR, by, bzR,
    );
  }
  const mBal = makeMesh(balPos, ballastMat);
  if (mBal) group.add(mBal);

  // 2. Additional yard tracks + smooth throat merges
  // [startLat, endLat, sStart, sMergeStart, sMergeEnd, hasBuffer]
  const yardTracks: [number, number, number, number, number, boolean][] = [
    [-13.7, -2.1, 0, 285, 435, true],
    [-9.5, -2.1, 0, 285, 415, true],
    [9.5, 2.1, 0, 285, 435, true],     // Semmering (Line 122) departure track!
    [9.5, -2.1, 285, 285, 435, false], // Semmering (Line 122) return throat crossover
    [13.7, 2.1, 0, 285, 435, true],
  ];

  const railProfileFor = (latCenter: number): [number, number][] => [
    [latCenter - 0.055, -0.16],
    [latCenter - 0.045, 0.0],
    [latCenter + 0.045, 0.0],
    [latCenter + 0.055, -0.16],
  ];

  const latAt = (lat0: number, lat1: number, m0: number, m1: number, s: number) => {
    if (s <= m0) return lat0;
    if (s >= m1) return lat1;
    return lat0 + (lat1 - lat0) * smoothstep((s - m0) / Math.max(1, m1 - m0));
  };

  const railPos: number[] = [];
  const sleeperTransforms: { x: number; y: number; z: number; yaw: number; pitch: number }[] = [];

  for (const [lat0, lat1, s0, m0, m1, hasBuffer] of yardTracks) {
    const samples: { x: number; y: number; z: number; rx: number; rz: number }[] = [];
    const step = 3.0;
    for (let s = s0; s <= m1 + 0.01; s += step) {
      const cs = Math.min(m1, s);
      const l0 = latAt(lat0, lat1, m0, m1, cs);
      const p0 = trunkSpline.sample(cs, l0);
      const cs2 = Math.min(m1 + 2, cs + 0.6);
      const l1 = latAt(lat0, lat1, m0, m1, cs2);
      const p1 = trunkSpline.sample(cs2, l1);
      const dx = p1.x - p0.x;
      const dz = p1.z - p0.z;
      const len = Math.hypot(dx, dz) || 1;
      samples.push({ x: p0.x, y: p0.y, z: p0.z, rx: -dz / len, rz: dx / len });
    }
    appendExtrudedProfile(samples, railProfileFor(-RAIL_HALF_GAUGE), railPos);
    appendExtrudedProfile(samples, railProfileFor(RAIL_HALF_GAUGE), railPos);

    // Sleepers along this yard track (stop slightly before final merge to avoid double-stacking on mainline)
    const sleepEnd = m1 - 12;
    for (let s = s0 + 2; s <= sleepEnd; s += 0.9) {
      const l0 = latAt(lat0, lat1, m0, m1, s);
      const p0 = trunkSpline.sample(s, l0);
      const p1 = trunkSpline.sample(s + 0.6, latAt(lat0, lat1, m0, m1, s + 0.6));
      const dx = p1.x - p0.x;
      const dy = p1.y - p0.y;
      const dz = p1.z - p0.z;
      const len = Math.hypot(dx, dy, dz) || 1;
      sleeperTransforms.push({
        x: p0.x,
        y: p0.y - 0.19,
        z: p0.z,
        yaw: Math.atan2(dx, dz),
        pitch: -Math.asin(Math.max(-0.5, Math.min(0.5, dy / len))),
      });
    }

    if (hasBuffer) {
      const smp = trunkSpline.sample(6, lat0);
      const stop = new THREE.Group();
      stop.position.set(smp.x, smp.y, smp.z);
      stop.rotation.y = Math.atan2(smp.tx, smp.tz);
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

  const mRail = makeMesh(railPos, railMat);
  if (mRail) group.add(mRail);

  if (sleeperTransforms.length > 0) {
    const sleeperGeo = new THREE.BoxGeometry(2.5, 0.14, 0.24);
    const sMesh = new THREE.InstancedMesh(sleeperGeo, sleeperMat, sleeperTransforms.length);
    const dummy = new THREE.Object3D();
    for (let i = 0; i < sleeperTransforms.length; i++) {
      const t = sleeperTransforms[i];
      dummy.position.set(t.x, t.y, t.z);
      dummy.rotation.set(t.pitch, t.yaw, 0, 'YXZ');
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      sMesh.setMatrixAt(i, dummy.matrix);
    }
    sMesh.instanceMatrix.needsUpdate = true;
    group.add(sMesh);
  }

  // Throat switch motor boxes at s = 420 m
  for (const lat of [-4.2, 4.2]) {
    const p = trunkSpline.sample(420, lat);
    const box = new THREE.Mesh(new THREE.BoxGeometry(0.68, 0.34, 0.95), steelMat);
    box.position.set(p.x, p.y + 0.02, p.z);
    box.rotation.y = Math.atan2(p.tx, p.tz);
    group.add(box);
  }

  return group;
}

/**
 * Builds realistic scenic turnouts (výhybky), double-track crossovers (kolejové spojky),
 * station sidings, and diverging branch spurs along Line 171:
 * - Post-Vinohradské tunely: double-track branch toward Praha-Vršovice / Benešov (Line 221)
 * - Praha-Smíchov: north/south crossovers, sidings, and branch toward Rudná / Nučice (Line 173)
 * - Velká Chuchle / Radotín: branch toward Branický most / Praha-Krč + Radotín crossovers & siding
 * - Dobřichovice & Řevnice: double-track crossovers
 * - Zadní Třebaň: Line 172 local branch toward Liteň / Lochovice
 * - Beroun: approach crossovers, yard sidings, and diverging spur toward Plzeň / Rakovník
 */
export function buildNetworkTurnoutsAndBranches(
  trunkSpline: TrackSpline,
  terrain: TerrainQuery,
): THREE.Group {
  const group = new THREE.Group();
  const halfSp = trunkSpline.halfTrackSpacingM;

  const ballastMat = new THREE.MeshLambertMaterial({
    color: '#5b544c',
    flatShading: true,
    side: THREE.DoubleSide,
    polygonOffset: true,
    polygonOffsetFactor: 2,
    polygonOffsetUnits: 2,
  });
  const embMat = new THREE.MeshLambertMaterial({
    color: '#61724c',
    flatShading: true,
    side: THREE.DoubleSide,
    polygonOffset: true,
    polygonOffsetFactor: 2,
    polygonOffsetUnits: 2,
  });
  const railMat = new THREE.MeshPhongMaterial({
    color: '#c2ccd6',
    specular: new THREE.Color('#ffffff'),
    shininess: 65,
    flatShading: true,
    side: THREE.DoubleSide,
  });
  const sleeperMat = new THREE.MeshLambertMaterial({ color: '#8e8d87', flatShading: true });
  const timberMat = new THREE.MeshLambertMaterial({ color: '#6b5e50', flatShading: true });
  const steelMat = new THREE.MeshLambertMaterial({ color: '#4d5761', flatShading: true });
  const darkMat = new THREE.MeshLambertMaterial({ color: '#22262b', flatShading: true });
  const whiteMat = new THREE.MeshLambertMaterial({ color: '#f2f5f8', flatShading: true });

  const railProfileFor = (latCenter: number): [number, number][] => [
    [latCenter - 0.055, -0.16],
    [latCenter - 0.045, 0.0],
    [latCenter + 0.045, 0.0],
    [latCenter + 0.055, -0.16],
  ];
  const singleBallastProfile: [number, number][] = [
    [-2.75, -0.62],
    [-1.85, -0.15],
    [1.85, -0.15],
    [2.75, -0.62],
  ];
  const singleEmbProfile: [number, number][] = [
    [-4.8, -2.4],
    [-2.75, -0.58],
    [2.75, -0.58],
    [4.8, -2.4],
  ];

  const smoothstep = (t: number) => {
    const c = Math.max(0, Math.min(1, t));
    return c * c * (3 - 2 * c);
  };

  const railPos: number[] = [];
  const balPos: number[] = [];
  const embPos: number[] = [];
  const sleeperXF: { x: number; y: number; z: number; yaw: number; pitch: number }[] = [];
  const timberXF: { x: number; y: number; z: number; yaw: number; pitch: number; w: number }[] = [];

  const addSwitchMachine = (x: number, y: number, z: number, tx: number, tz: number, side: -1 | 1) => {
    const swGroup = new THREE.Group();
    swGroup.position.set(x, y, z);
    swGroup.rotation.y = Math.atan2(tx, tz);
    const localOut = -side;
    const boxX = localOut * 1.95;
    const motorBox = new THREE.Mesh(new THREE.BoxGeometry(0.68, 0.34, 0.95), steelMat);
    motorBox.position.set(boxX, 0.02, 0);
    const tieRod = new THREE.Mesh(new THREE.BoxGeometry(1.75, 0.06, 0.08), steelMat);
    tieRod.position.set(localOut * 1.0, -0.08, 0);
    const post = new THREE.Mesh(new THREE.BoxGeometry(0.1, 1.35, 0.1), darkMat);
    post.position.set(boxX + localOut * 0.45, 0.62, 0.55);
    const lanternBody = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.42, 0.42), darkMat);
    lanternBody.position.set(boxX + localOut * 0.45, 1.35, 0.55);
    const arrowFace = new THREE.Mesh(new THREE.BoxGeometry(0.32, 0.16, 0.45), whiteMat);
    arrowFace.position.set(boxX + localOut * 0.45, 1.35, 0.55);
    arrowFace.rotation.z = localOut * 0.35;
    swGroup.add(motorBox, tieRod, post, lanternBody, arrowFace);
    group.add(swGroup);
  };

  // Helper 1: Diverging branch spur (single or double track) curving smoothly off the mainline
  const addDivergingSpur = (opts: {
    s0: number;
    side: -1 | 1;
    dir?: 1 | -1;
    lengthM: number;
    turnRad: number;
    doubleTrack?: boolean;
    addMainCrossover?: boolean;
  }) => {
    const dir = opts.dir ?? 1;
    const startLat = opts.side * halfSp;
    const pStart = trunkSpline.sample(opts.s0, startLat);
    const baseTx = pStart.tx * dir;
    const baseTz = pStart.tz * dir;
    const baseHeading = Math.atan2(baseTx, baseTz);

    addSwitchMachine(pStart.x, pStart.y, pStart.z, baseTx, baseTz, (opts.side * dir) as -1 | 1);

    const trackCount = opts.doubleTrack ? 2 : 1;
    const step = 3.0;
    const nSteps = Math.floor(opts.lengthM / step);

    // Build centerline curve of the diverging spur (smooth curvature ramp-in over 90 m, then steady arc)
    const centerPts: { x: number; y: number; z: number; tx: number; ty: number; tz: number; rx: number; rz: number; u: number }[] = [];
    let cx = pStart.x;
    let cz = pStart.z;
    let cy = pStart.y;
    for (let i = 0; i <= nSteps; i++) {
      const u = i * step;
      // Smooth heading deflection: 0 at u=0, curving toward opts.side * dir
      const bendFrac = smoothstep(Math.min(1, u / 130));
      // In atan2(tx, tz) angle space, turning right (+rx = -tz, +rz = tx) DECREASES heading angle!
      const heading = baseHeading - opts.side * dir * opts.turnRad * bendFrac;
      const tx = Math.sin(heading);
      const tz = Math.cos(heading);
      const rx = -tz;
      const rz = tx;

      if (i > 0) {
        cx += tx * step;
        cz += tz * step;
        const groundY = terrain.sampleRawHeight(cx, cz) + 0.65;
        const blendGround = smoothstep((u - 35) / 85);
        const targetY = pStart.y * (1 - blendGround) + Math.max(pStart.y - 3.5, Math.min(pStart.y + 5.5, groundY)) * blendGround;
        cy = cy * 0.72 + targetY * 0.28;
      }

      const prevY = i > 0 ? centerPts[i - 1].y : cy;
      const ty = i > 0 ? (cy - prevY) / step : pStart.ty * dir;
      centerPts.push({ x: cx, y: cy, z: cz, tx, ty, tz, rx, rz, u });
    }

    for (let ti = 0; ti < trackCount; ti++) {
      // Second track sits 4.2 m on the outer diverging side of track 0
      const latShift = ti === 0 ? 0 : opts.side * dir * 4.2;
      const pts = centerPts.map((p) => {
        const shiftBlend = ti === 0 ? 0 : smoothstep(Math.min(1, p.u / 75));
        const off = latShift * shiftBlend;
        return {
          x: p.x + p.rx * off,
          y: p.y,
          z: p.z + p.rz * off,
          tx: p.tx,
          ty: p.ty,
          tz: p.tz,
          rx: p.rx,
          rz: p.rz,
          u: p.u,
        };
      });

      appendExtrudedProfile(pts, railProfileFor(-RAIL_HALF_GAUGE), railPos);
      appendExtrudedProfile(pts, railProfileFor(RAIL_HALF_GAUGE), railPos);
      const balSlice = pts.filter((p) => p.u >= 18);
      appendExtrudedProfile(balSlice, singleBallastProfile, balPos);
      appendExtrudedProfile(balSlice, singleEmbProfile, embPos);

      // Sleepers after switch timber zone (u >= 32 m)
      for (let u = 32; u < opts.lengthM - 2; u += 0.9) {
        const idx = Math.min(pts.length - 2, Math.floor(u / step));
        const f = (u - idx * step) / step;
        const a = pts[idx];
        const b = pts[idx + 1];
        const x = a.x + (b.x - a.x) * f;
        const y = a.y + (b.y - a.y) * f;
        const z = a.z + (b.z - a.z) * f;
        sleeperXF.push({
          x,
          y: y - 0.19,
          z,
          yaw: Math.atan2(a.tx, a.tz),
          pitch: -Math.asin(Math.max(-0.5, Math.min(0.5, a.ty))),
        });
      }
    }

    // Long switch timbers for u in [0..32] m
    for (let u = 0; u <= 32; u += 0.85) {
      const mP = trunkSpline.sample(opts.s0 + u * dir, startLat);
      const idx = Math.min(centerPts.length - 2, Math.floor(u / step));
      const f = (u - idx * step) / step;
      const bP = centerPts[idx];
      const bN = centerPts[idx + 1];
      const bx = bP.x + (bN.x - bP.x) * f;
      const bz = bP.z + (bN.z - bP.z) * f;
      const sep = (bx - mP.x) * mP.rx + (bz - mP.z) * mP.rz;
      const minLat = Math.min(0, sep) - 1.3;
      const maxLat = Math.max(0, sep) + 1.3;
      const w = Math.min(6.2, maxLat - minLat);
      const midLat = (minLat + maxLat) * 0.5;
      timberXF.push({
        x: mP.x + mP.rx * midLat,
        y: mP.y - 0.185,
        z: mP.z + mP.rz * midLat,
        yaw: Math.atan2(mP.tx, mP.tz),
        pitch: -Math.asin(Math.max(-0.5, Math.min(0.5, mP.ty))),
        w,
      });
    }

    if (opts.addMainCrossover) {
      addCrossover(opts.s0 - dir * 105, opts.s0 - dir * 20, -opts.side as -1 | 1, opts.side);
    }
  };

  // Helper 2: Double-track crossover (kolejová spojka) connecting lat0 -> lat1 over [sA, sB]
  const addCrossover = (sA: number, sB: number, sideFrom: -1 | 1, sideTo: -1 | 1) => {
    const s0 = Math.min(sA, sB);
    const s1 = Math.max(sA, sB);
    const lat0 = sideFrom * halfSp;
    const lat1 = sideTo * halfSp;
    const len = Math.max(20, s1 - s0);
    const pts: { x: number; y: number; z: number; rx: number; rz: number }[] = [];
    for (let s = s0; s <= s1 + 0.01; s += 2.0) {
      const cs = Math.min(s1, s);
      const l0 = lat0 + (lat1 - lat0) * smoothstep((cs - s0) / len);
      const p0 = trunkSpline.sample(cs, l0);
      const cs2 = Math.min(s1 + 1, cs + 0.6);
      const l1 = lat0 + (lat1 - lat0) * smoothstep((cs2 - s0) / len);
      const p1 = trunkSpline.sample(cs2, l1);
      const dx = p1.x - p0.x;
      const dz = p1.z - p0.z;
      const dl = Math.hypot(dx, dz) || 1;
      pts.push({ x: p0.x, y: p0.y, z: p0.z, rx: -dz / dl, rz: dx / dl });
    }
    appendExtrudedProfile(pts, railProfileFor(-RAIL_HALF_GAUGE), railPos);
    appendExtrudedProfile(pts, railProfileFor(RAIL_HALF_GAUGE), railPos);

    for (let s = s0 + 6; s <= s1 - 6; s += 0.95) {
      const l0 = lat0 + (lat1 - lat0) * smoothstep((s - s0) / len);
      const p0 = trunkSpline.sample(s, l0);
      const p1 = trunkSpline.sample(s + 0.6, lat0 + (lat1 - lat0) * smoothstep((s + 0.6 - s0) / len));
      const dx = p1.x - p0.x;
      const dy = p1.y - p0.y;
      const dz = p1.z - p0.z;
      const dl = Math.hypot(dx, dy, dz) || 1;
      sleeperXF.push({
        x: p0.x,
        y: p0.y - 0.19,
        z: p0.z,
        yaw: Math.atan2(dx, dz),
        pitch: -Math.asin(Math.max(-0.5, Math.min(0.5, dy / dl))),
      });
    }

    const pStart = trunkSpline.sample(s0, lat0);
    const pEnd = trunkSpline.sample(s1, lat1);
    addSwitchMachine(pStart.x, pStart.y, pStart.z, pStart.tx, pStart.tz, sideFrom);
    addSwitchMachine(pEnd.x, pEnd.y, pEnd.z, -pEnd.tx, -pEnd.tz, -sideTo as -1 | 1);
  };

  // Helper 3: Parallel station / freight siding loop branching out and rejoining
  const addSidingLoop = (sStart: number, sEnd: number, side: -1 | 1, outerOffsetM: number) => {
    const baseLat = side * halfSp;
    const peakLat = side * (halfSp + outerOffsetM);
    const blendM = 70;
    const latAt = (s: number) => {
      if (s < sStart + blendM) return baseLat + (peakLat - baseLat) * smoothstep((s - sStart) / blendM);
      if (s > sEnd - blendM) return peakLat + (baseLat - peakLat) * smoothstep((s - (sEnd - blendM)) / blendM);
      return peakLat;
    };
    const pts: { x: number; y: number; z: number; rx: number; rz: number; s: number }[] = [];
    for (let s = sStart; s <= sEnd + 0.01; s += 3.0) {
      const cs = Math.min(sEnd, s);
      const p0 = trunkSpline.sample(cs, latAt(cs));
      const p1 = trunkSpline.sample(Math.min(sEnd + 1, cs + 0.6), latAt(Math.min(sEnd, cs + 0.6)));
      const dx = p1.x - p0.x;
      const dz = p1.z - p0.z;
      const dl = Math.hypot(dx, dz) || 1;
      pts.push({ x: p0.x, y: p0.y, z: p0.z, rx: -dz / dl, rz: dx / dl, s: cs });
    }
    appendExtrudedProfile(pts, railProfileFor(-RAIL_HALF_GAUGE), railPos);
    appendExtrudedProfile(pts, railProfileFor(RAIL_HALF_GAUGE), railPos);
    const balSlice = pts.filter((p) => p.s >= sStart + 18 && p.s <= sEnd - 18);
    appendExtrudedProfile(balSlice, singleBallastProfile, balPos);
    appendExtrudedProfile(balSlice, singleEmbProfile, embPos);

    for (let s = sStart + 16; s <= sEnd - 16; s += 0.95) {
      const p0 = trunkSpline.sample(s, latAt(s));
      const p1 = trunkSpline.sample(s + 0.6, latAt(s + 0.6));
      const dx = p1.x - p0.x;
      const dy = p1.y - p0.y;
      const dz = p1.z - p0.z;
      const dl = Math.hypot(dx, dy, dz) || 1;
      sleeperXF.push({
        x: p0.x,
        y: p0.y - 0.19,
        z: p0.z,
        yaw: Math.atan2(dx, dz),
        pitch: -Math.asin(Math.max(-0.5, Math.min(0.5, dy / dl))),
      });
    }
    const pA = trunkSpline.sample(sStart, baseLat);
    const pB = trunkSpline.sample(sEnd, baseLat);
    addSwitchMachine(pA.x, pA.y, pA.z, pA.tx, pA.tz, side);
    addSwitchMachine(pB.x, pB.y, pB.z, -pB.tx, -pB.tz, -side as -1 | 1);
  };

  // === REAL-WORLD JUNCTIONS, CROSSOVERS & SIDINGS ALONG LINE 171 ===

  // 1. Za Vinohradskými tunely — odbočka směr Praha-Vršovice / Benešov (Trať 221, double-track!)
  addDivergingSpur({
    s0: 1668,
    side: -1,
    lengthM: 280,
    turnRad: 0.44,
    doubleTrack: true,
    addMainCrossover: false,
  });
  addCrossover(1675, 1748, 1, -1);

  // 2. Praha-Smíchov — severní & jižní zhlaví, staniční koleje a odbočka Rudná / Nučice (Trať 173)
  addCrossover(4350, 4445, 1, -1);
  addCrossover(4790, 4885, -1, 1);
  addSidingLoop(4440, 4860, -1, 4.4);
  addDivergingSpur({
    s0: 4930,
    side: 1,
    lengthM: 260,
    turnRad: 0.42,
    doubleTrack: false,
    addMainCrossover: false,
  });
  addSidingLoop(4890, 5220, -1, 4.6);

  // 3. Velká Chuchle / Radotín — odbočka Branický most (Praha-Krč / Most Inteligence) + Radotín zhlaví
  addDivergingSpur({
    s0: 12480,
    side: -1,
    lengthM: 300,
    turnRad: 0.48,
    doubleTrack: true,
    addMainCrossover: true,
  });
  addCrossover(13660, 13755, 1, -1);
  addSidingLoop(13720, 14160, 1, 4.5);
  addCrossover(14080, 14175, -1, 1);

  // 4. Dobřichovice & Řevnice — traťové kolejové spojky
  addCrossover(23520, 23615, 1, -1);
  addCrossover(27360, 27455, -1, 1);

  // 5. Zadní Třebaň — odbočka lokálky Trať 172 směr Liteň / Lochovice
  addDivergingSpur({
    s0: 30540,
    side: -1,
    lengthM: 260,
    turnRad: 0.45,
    doubleTrack: false,
    addMainCrossover: true,
  });

  // 6. Beroun — rozvětvení před cílovou stanicí (směr Plzeň / Rakovník + staniční koleje)
  addDivergingSpur({
    s0: 42240,
    side: 1,
    lengthM: 280,
    turnRad: 0.4,
    doubleTrack: true,
    addMainCrossover: true,
  });
  addSidingLoop(42380, 42780, -1, 4.5);

  const mEmb = makeMesh(embPos, embMat);
  const mBal = makeMesh(balPos, ballastMat);
  const mRail = makeMesh(railPos, railMat);
  if (mEmb) group.add(mEmb);
  if (mBal) group.add(mBal);
  if (mRail) group.add(mRail);

  const dummy = new THREE.Object3D();
  if (sleeperXF.length > 0) {
    const sGeo = new THREE.BoxGeometry(2.5, 0.14, 0.24);
    const sMesh = new THREE.InstancedMesh(sGeo, sleeperMat, sleeperXF.length);
    for (let i = 0; i < sleeperXF.length; i++) {
      const t = sleeperXF[i];
      dummy.position.set(t.x, t.y, t.z);
      dummy.rotation.set(t.pitch, t.yaw, 0, 'YXZ');
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      sMesh.setMatrixAt(i, dummy.matrix);
    }
    sMesh.instanceMatrix.needsUpdate = true;
    group.add(sMesh);
  }

  if (timberXF.length > 0) {
    const tGeo = new THREE.BoxGeometry(1, 0.15, 0.26);
    const tMesh = new THREE.InstancedMesh(tGeo, timberMat, timberXF.length);
    for (let i = 0; i < timberXF.length; i++) {
      const t = timberXF[i];
      dummy.position.set(t.x, t.y, t.z);
      dummy.rotation.set(t.pitch, t.yaw, 0, 'YXZ');
      dummy.scale.set(t.w, 1, 1);
      dummy.updateMatrix();
      tMesh.setMatrixAt(i, dummy.matrix);
    }
    tMesh.instanceMatrix.needsUpdate = true;
    group.add(tMesh);
  }

  return group;
}

/**
 * Renders the full precomputed real-OSM corridor yard, siding, branch, and switch network
 * (`yard-tracks.json`) with ballast beds, twin 1435 mm steel rails, bridge decks,
 * distance-LOD instanced sleepers, and instanced Czech switch stands + lanterns at all real turnouts.
 */
export function buildDetailedYardTracksWorld(yardData: DetailedYardData): TrackWorldHandle {
  const group = new THREE.Group();
  const sleeperChunks: SleeperChunk[] = [];

  const ballastMat = new THREE.MeshLambertMaterial({
    color: '#5b544c',
    flatShading: true,
    side: THREE.DoubleSide,
    polygonOffset: true,
    polygonOffsetFactor: 2,
    polygonOffsetUnits: 2,
  });
  const railMat = new THREE.MeshPhongMaterial({
    color: '#c2ccd6',
    specular: new THREE.Color('#ffffff'),
    shininess: 65,
    flatShading: true,
    side: THREE.DoubleSide,
  });
  const bridgeMat = new THREE.MeshLambertMaterial({
    color: '#8b929a',
    flatShading: true,
    side: THREE.DoubleSide,
  });
  const sleeperMat = new THREE.MeshLambertMaterial({ color: '#84827b', flatShading: true });

  const ballastProfile: [number, number][] = [
    [-2.45, -0.58],
    [-1.6, -0.15],
    [1.6, -0.15],
    [2.45, -0.58],
  ];
  const bridgeProfile: [number, number][] = [
    [-2.55, -1.15],
    [-2.55, 0.45],
    [-2.15, 0.45],
    [-2.15, -0.22],
    [2.15, -0.22],
    [2.15, 0.45],
    [2.55, 0.45],
    [2.55, -1.15],
  ];
  const railProfileL: [number, number][] = [
    [-RAIL_HALF_GAUGE - 0.055, -0.16],
    [-RAIL_HALF_GAUGE - 0.045, 0.0],
    [-RAIL_HALF_GAUGE + 0.045, 0.0],
    [-RAIL_HALF_GAUGE + 0.055, -0.16],
  ];
  const railProfileR: [number, number][] = [
    [RAIL_HALF_GAUGE - 0.055, -0.16],
    [RAIL_HALF_GAUGE - 0.045, 0.0],
    [RAIL_HALF_GAUGE + 0.045, 0.0],
    [RAIL_HALF_GAUGE + 0.055, -0.16],
  ];

  const balPos: number[] = [];
  const railPos: number[] = [];
  const brPos: number[] = [];

  interface SleeperXF {
    x: number;
    y: number;
    z: number;
    yaw: number;
    pitch: number;
  }
  const sleeperBuckets = new Map<string, SleeperXF[]>();
  const SLEEPER_CELL = 1000;
  const SLEEPER_STEP = 0.95;

  for (const tr of yardData.tracks) {
    const p = tr.p;
    const n = Math.floor(p.length / 3);
    if (n < 2) continue;

    const frames: { x: number; y: number; z: number; rx: number; rz: number }[] = [];
    for (let i = 0; i < n; i++) {
      const x = p[i * 3];
      const y = p[i * 3 + 1];
      const z = p[i * 3 + 2];
      const i0 = Math.max(0, i - 1);
      const i1 = Math.min(n - 1, i + 1);
      const dx = p[i1 * 3] - p[i0 * 3];
      const dz = p[i1 * 3 + 2] - p[i0 * 3 + 2];
      const l = Math.hypot(dx, dz) || 1;
      frames.push({ x, y, z, rx: -dz / l, rz: dx / l });
    }

    if (tr.b) {
      appendExtrudedProfile(frames, bridgeProfile, brPos);
    } else {
      appendExtrudedProfile(frames, ballastProfile, balPos);
    }
    appendExtrudedProfile(frames, railProfileL, railPos);
    appendExtrudedProfile(frames, railProfileR, railPos);

    // Distance-LOD sleepers along each real OSM track
    let accum = 0.4;
    for (let i = 0; i < n - 1; i++) {
      const ax = p[i * 3], ay = p[i * 3 + 1], az = p[i * 3 + 2];
      const bx = p[(i + 1) * 3], by = p[(i + 1) * 3 + 1], bz = p[(i + 1) * 3 + 2];
      const dx = bx - ax, dy = by - ay, dz = bz - az;
      const hLen = Math.hypot(dx, dz);
      if (hLen < 0.05) continue;
      const yaw = Math.atan2(dx, dz);
      const pitch = -Math.atan2(dy, hLen);

      let d = SLEEPER_STEP - accum;
      while (d <= hLen) {
        const t = d / hLen;
        const sx = ax + dx * t;
        const sy = ay + dy * t - 0.14;
        const sz = az + dz * t;
        const key = `${Math.floor(sx / SLEEPER_CELL)}_${Math.floor(sz / SLEEPER_CELL)}`;
        let arr = sleeperBuckets.get(key);
        if (!arr) {
          arr = [];
          sleeperBuckets.set(key, arr);
        }
        arr.push({ x: sx, y: sy, z: sz, yaw, pitch });
        d += SLEEPER_STEP;
      }
      accum = hLen - (d - SLEEPER_STEP);
    }
  }

  const mBal = makeMesh(balPos, ballastMat);
  const mRail = makeMesh(railPos, railMat);
  const mBr = makeMesh(brPos, bridgeMat);
  if (mBal) group.add(mBal);
  if (mRail) group.add(mRail);
  if (mBr) group.add(mBr);

  const sleeperGeo = new THREE.BoxGeometry(2.45, 0.13, 0.23);
  const dummy = new THREE.Object3D();
  for (const [key, list] of sleeperBuckets.entries()) {
    if (list.length === 0) continue;
    const [gx, gz] = key.split('_').map(Number);
    const mesh = new THREE.InstancedMesh(sleeperGeo, sleeperMat, list.length);
    for (let i = 0; i < list.length; i++) {
      const t = list[i];
      dummy.position.set(t.x, t.y, t.z);
      dummy.rotation.set(t.pitch, t.yaw, 0, 'YXZ');
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      mesh.setMatrixAt(i, dummy.matrix);
    }
    mesh.instanceMatrix.needsUpdate = true;
    mesh.frustumCulled = false;
    group.add(mesh);
    sleeperChunks.push({
      cx: (gx + 0.5) * SLEEPER_CELL,
      cz: (gz + 0.5) * SLEEPER_CELL,
      mesh,
    });
  }

  // Complete instanced 3D Czech turnout elements at every real track merge / switch:
  // long switch timbers, switch blades (jazyky), steel frog (srdcovka), guard rails (přídržnice),
  // throw rod (táhlo), switch motor/stand (přestavník), and black-white switch lantern (výhybkové těleso)
  if (yardData.switches.length > 0) {
    const nSw = yardData.switches.length;
    const timberMat = new THREE.MeshLambertMaterial({ color: '#4c4033', flatShading: true });
    const frogSteelMat = new THREE.MeshPhongMaterial({
      color: '#cfd8e3',
      specular: new THREE.Color('#ffffff'),
      shininess: 75,
      flatShading: true,
    });
    const standMat = new THREE.MeshLambertMaterial({ color: '#3b424c', flatShading: true });
    const whiteMat = new THREE.MeshLambertMaterial({ color: '#f1f5f9', flatShading: true });
    const blackMat = new THREE.MeshLambertMaterial({ color: '#111827', flatShading: true });

    const TIMBERS_PER_SW = 7;
    const timberMesh = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 0.145, 0.26), timberMat, nSw * TIMBERS_PER_SW);
    const bladeMesh = new THREE.InstancedMesh(new THREE.BoxGeometry(0.08, 0.15, 5.2), frogSteelMat, nSw * 2);
    const frogMesh = new THREE.InstancedMesh(new THREE.BoxGeometry(0.32, 0.16, 2.2), frogSteelMat, nSw);
    const guardMesh = new THREE.InstancedMesh(new THREE.BoxGeometry(0.075, 0.155, 3.2), frogSteelMat, nSw * 2);
    const rodMesh = new THREE.InstancedMesh(new THREE.BoxGeometry(2.6, 0.05, 0.08), standMat, nSw);

    const boxMesh = new THREE.InstancedMesh(new THREE.BoxGeometry(0.62, 0.24, 0.42), standMat, nSw);
    const postMesh = new THREE.InstancedMesh(new THREE.CylinderGeometry(0.04, 0.04, 0.95, 5), standMat, nSw);
    const lanternMesh = new THREE.InstancedMesh(new THREE.BoxGeometry(0.32, 0.34, 0.32), whiteMat, nSw);
    const capMesh = new THREE.InstancedMesh(new THREE.BoxGeometry(0.36, 0.1, 0.36), blackMat, nSw);

    let tIdx = 0;
    let bIdx = 0;
    let gIdx = 0;

    for (let i = 0; i < nSw; i++) {
      const sw = yardData.switches[i];
      const tx = sw.tx;
      const tz = sw.tz;
      const rx = -tz;
      const rz = tx;
      const side = sw.s;
      const yaw = Math.atan2(tx, tz);

      // 1. 7 graduated long wooden switch timbers spanning the turnout throat (-2.5 m .. +10.5 m)
      for (let k = 0; k < TIMBERS_PER_SW; k++) {
        const frac = k / (TIMBERS_PER_SW - 1);
        const along = -2.0 + frac * 12.0;
        const width = 2.65 + frac * 1.45;
        const latShift = side * frac * 0.65;
        dummy.position.set(
          sw.x + tx * along + rx * latShift,
          sw.y - 0.135,
          sw.z + tz * along + rz * latShift,
        );
        dummy.rotation.set(0, yaw, 0);
        dummy.scale.set(width, 1, 1);
        dummy.updateMatrix();
        timberMesh.setMatrixAt(tIdx++, dummy.matrix);
      }

      // 2. Twin tapered switch blades (jazyky výhybky) angled slightly toward diverging branch
      const bladeAngle = yaw + side * 0.075;
      for (const bSign of [-1, 1]) {
        const latB = bSign * (RAIL_HALF_GAUGE - 0.1) + side * 0.18;
        dummy.position.set(
          sw.x + tx * 2.2 + rx * latB,
          sw.y - 0.06,
          sw.z + tz * 2.2 + rz * latB,
        );
        dummy.rotation.set(0, bladeAngle, 0);
        dummy.scale.set(1, 1, 1);
        dummy.updateMatrix();
        bladeMesh.setMatrixAt(bIdx++, dummy.matrix);
      }

      // 3. Steel frog (srdcovka) at the crossing point (+7.8 m along the turnout)
      dummy.position.set(
        sw.x + tx * 7.8 + rx * (side * RAIL_HALF_GAUGE * 0.96),
        sw.y - 0.06,
        sw.z + tz * 7.8 + rz * (side * RAIL_HALF_GAUGE * 0.96),
      );
      dummy.rotation.set(0, yaw + side * 0.04, 0);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      frogMesh.setMatrixAt(i, dummy.matrix);

      // 4. Twin guard rails (přídržnice) opposite the frog inside the gauge
      for (const gSide of [-1, 1]) {
        const latG = gSide * (RAIL_HALF_GAUGE - 0.11);
        dummy.position.set(
          sw.x + tx * 7.8 + rx * latG,
          sw.y - 0.055,
          sw.z + tz * 7.8 + rz * latG,
        );
        dummy.rotation.set(0, yaw, 0);
        dummy.scale.set(1, 1, 1);
        dummy.updateMatrix();
        guardMesh.setMatrixAt(gIdx++, dummy.matrix);
      }

      // 5. Throw rod (přestavné táhlo) connecting switch motor to blades
      dummy.position.set(sw.x + rx * (side * 1.0), sw.y - 0.11, sw.z + rz * (side * 1.0));
      dummy.rotation.set(0, yaw, 0);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      rodMesh.setMatrixAt(i, dummy.matrix);

      // 6. Switch stand (přestavník) + black-white Czech turnout lantern (výhybkové těleso)
      const off = side * 2.15;
      const sx = sw.x + rx * off;
      const sz = sw.z + rz * off;
      dummy.rotation.set(0, yaw, 0);
      dummy.scale.set(1, 1, 1);

      dummy.position.set(sx, sw.y - 0.14, sz);
      dummy.updateMatrix();
      boxMesh.setMatrixAt(i, dummy.matrix);

      dummy.position.set(sx, sw.y + 0.35, sz);
      dummy.updateMatrix();
      postMesh.setMatrixAt(i, dummy.matrix);

      dummy.position.set(sx, sw.y + 0.9, sz);
      dummy.updateMatrix();
      lanternMesh.setMatrixAt(i, dummy.matrix);

      dummy.position.set(sx, sw.y + 1.1, sz);
      dummy.updateMatrix();
      capMesh.setMatrixAt(i, dummy.matrix);
    }

    for (const m of [timberMesh, bladeMesh, frogMesh, guardMesh, rodMesh, boxMesh, postMesh, lanternMesh, capMesh]) {
      m.instanceMatrix.needsUpdate = true;
      m.frustumCulled = false;
      group.add(m);
    }
  }

  return {
    group,
    updateLod(camPos: THREE.Vector3) {
      for (let i = 0; i < sleeperChunks.length; i++) {
        const ch = sleeperChunks[i];
        const dx = camPos.x - ch.cx;
        const dz = camPos.z - ch.cz;
        ch.mesh.visible = dx * dx + dz * dz < 1150 * 1150;
      }
    },
  };
}

