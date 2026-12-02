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

/** Extrude a 2D cross-section profile [(latOffset, yOffset), ...] along an array of sampled track frames */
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
 * Textureless low-poly 3D double-track builder with curvature-adaptive smooth arcs:
 * - Curvature-adaptive spline sampling (2.5 m in curves, 10 m on straights) so rails & ballast flow smoothly
 * - Trapezoidal earth embankment (násep) sunk deep into terrain
 * - Dark gravel ballast bed (štěrkové lože) + 4 continuous 3D steel rails (1435 mm gauge)
 * - Bridges (concrete deck, steel trusses, piers) & Tunnels (extended concrete portals, wing walls & dark arch tubes)
 * - Distance-LOD instanced concrete sleepers (pražce) + buffer stops (zarážedla)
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
  const bridgeConcreteMat = new THREE.MeshLambertMaterial({ color: '#8f959c', flatShading: true, side: THREE.DoubleSide });
  const bridgeSteelMat = new THREE.MeshLambertMaterial({ color: '#4c5e69', flatShading: true, side: THREE.DoubleSide });
  const tunnelPortalMat = new THREE.MeshLambertMaterial({ color: '#7a7f84', flatShading: true });
  const tunnelHillCapMat = new THREE.MeshLambertMaterial({ color: '#596e46', flatShading: true });
  const tunnelInnerMat = new THREE.MeshLambertMaterial({ color: '#1b1e23', flatShading: true, side: THREE.DoubleSide });
  const sleeperMat = new THREE.MeshLambertMaterial({ color: '#8e8d87', flatShading: true });
  const sleeperGeo = new THREE.BoxGeometry(2.55, 0.14, 0.24);

  const halfSp = spline.halfTrackSpacingM;

  const embankmentProfile: [number, number][] = [
    [-9.5, -5.8],
    [-4.8, -0.58],
    [4.8, -0.58],
    [9.5, -5.8],
  ];

  const ballastProfile: [number, number][] = [
    [-4.9, -0.62],
    [-3.95, -0.15],
    [3.95, -0.15],
    [4.9, -0.62],
  ];

  const bridgeDeckProfile: [number, number][] = [
    [-4.8, -1.2],
    [-4.8, 0.45],
    [-4.45, 0.45],
    [-4.45, -0.2],
    [4.45, -0.2],
    [4.45, 0.45],
    [4.8, 0.45],
    [4.8, -1.2],
    [-4.8, -1.2],
  ];

  // Tunnel arch inner shell (clears 5.5 m overhead wire cleanly -> 7.3 m crown)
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

  // Solid outer hill-seal cap around tunnel portals & shallow bores so punched terrain never shows sky gaps!
  const tunnelOuterMantleProfile: [number, number][] = [
    [-46.0, -4.0],
    [-10.0, 8.6],
    [0.0, 11.2],
    [10.0, 8.6],
    [46.0, -4.0],
  ];

  const railProfileFor = (latCenter: number): [number, number][] => [
    [latCenter - 0.055, -0.16],
    [latCenter - 0.045, 0.0],
    [latCenter + 0.045, 0.0],
    [latCenter + 0.055, -0.16],
  ];

  const railOffsets = [
    -halfSp - RAIL_HALF_GAUGE,
    -halfSp + RAIL_HALF_GAUGE,
    halfSp - RAIL_HALF_GAUGE,
    halfSp + RAIL_HALF_GAUGE,
  ];

  const totalLen = spline.lengthM;
  const numChunks = Math.ceil(totalLen / CHUNK_LEN_M);
  const dummy = new THREE.Object3D();

  const pierCoords: { x: number; y: number; z: number; yaw: number }[] = [];

  for (let c = 0; c < numChunks; c++) {
    const sStart = c * CHUNK_LEN_M;
    const sEnd = Math.min(totalLen, (c + 1) * CHUNK_LEN_M);

    // Curvature-adaptive smooth sampling: silky 2.5 m steps in curves, efficient 10 m on straights!
    const runSamples = spline.sampleAdaptiveRange(sStart, sEnd, 2.5, 10);

    const embPos: number[] = [];
    const balPos: number[] = [];
    const railPos: number[] = [];
    const bridgePos: number[] = [];
    const trussPos: number[] = [];
    const tunnelPos: number[] = [];
    const mantlePos: number[] = [];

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
        appendExtrudedProfile(slice, bridgeDeckProfile, bridgePos);
        appendExtrudedProfile(
          slice,
          [
            [-4.65, 3.2],
            [-4.65, 3.65],
            [-4.35, 3.65],
            [-4.35, 3.2],
          ],
          trussPos,
        );
        appendExtrudedProfile(
          slice,
          [
            [4.35, 3.2],
            [4.35, 3.65],
            [4.65, 3.65],
            [4.65, 3.2],
          ],
          trussPos,
        );
        let lastPierS = -999;
        for (let k = 1; k < slice.length - 1; k++) {
          const p = slice[k];
          if (p.s - lastPierS >= 34) {
            lastPierS = p.s;
            pierCoords.push({ x: p.x, y: p.y, z: p.z, yaw: Math.atan2(p.tx, p.tz) });
          }
        }
      } else if (st === 'tunnel') {
        appendExtrudedProfile(slice, tunnelArchProfile, tunnelPos);
        appendExtrudedProfile(slice, tunnelOuterMantleProfile, mantlePos);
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
    const mTruss = makeMesh(trussPos, bridgeSteelMat);
    const mTun = makeMesh(tunnelPos, tunnelInnerMat);
    const mMantle = makeMesh(mantlePos, tunnelHillCapMat);
    if (mEmb) chunkGroup.add(mEmb);
    if (mBal) chunkGroup.add(mBal);
    if (mRail) chunkGroup.add(mRail);
    if (mBridge) chunkGroup.add(mBridge);
    if (mTruss) chunkGroup.add(mTruss);
    if (mTun) chunkGroup.add(mTun);
    if (mMantle) chunkGroup.add(mMantle);
    group.add(chunkGroup);

    // Instanced concrete sleepers along smooth cubic spline
    const sleeperStep = 0.8;
    const perTrack = Math.floor((sEnd - sStart) / sleeperStep);
    const totalSleepers = perTrack * 2;
    if (totalSleepers > 0) {
      const sMesh = new THREE.InstancedMesh(sleeperGeo, sleeperMat, totalSleepers);
      let k = 0;
      for (let i = 0; i < perTrack; i++) {
        const s = sStart + i * sleeperStep;
        const smp = spline.sample(s, 0);
        const yaw = Math.atan2(smp.tx, smp.tz);
        const pitch = -Math.asin(Math.max(-0.5, Math.min(0.5, smp.ty)));
        for (const tOff of [-halfSp, halfSp]) {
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

  // Instanced bridge piers + truss verticals
  if (pierCoords.length > 0) {
    const pierGeo = new THREE.BoxGeometry(8.6, 18, 2.2);
    const pierMesh = new THREE.InstancedMesh(pierGeo, bridgeConcreteMat, pierCoords.length);
    const strutGeo = new THREE.BoxGeometry(0.32, 3.5, 0.32);
    const strutMesh = new THREE.InstancedMesh(strutGeo, bridgeSteelMat, pierCoords.length * 4);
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
      for (const side of [-4.5, 4.5]) {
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

  // Concrete tunnel portals + wide retaining wing walls sealing the safe-zone approach cutting cleanly!
  for (const pt of spline.tunnelPortals) {
    const portal = new THREE.Group();
    portal.position.set(pt.x, pt.y, pt.z);
    portal.rotation.y = Math.atan2(pt.tx, pt.tz);

    // Main stone/concrete headwall framing the double-track arch opening (clear width 10.6 m, height 7.4 m)
    const leftWall = new THREE.Mesh(new THREE.BoxGeometry(6.5, 13.0, 3.2), tunnelPortalMat);
    leftWall.position.set(-8.55, 5.2, 0);
    const rightWall = new THREE.Mesh(new THREE.BoxGeometry(6.5, 13.0, 3.2), tunnelPortalMat);
    rightWall.position.set(8.55, 5.2, 0);
    const topBeam = new THREE.Mesh(new THREE.BoxGeometry(23.6, 4.5, 3.2), tunnelPortalMat);
    topBeam.position.set(0, 9.55, 0);

    // Retaining cutting wing walls extending outward along the approach cutting (prevents seeing under terrain seam)
    const outDir = pt.isEntry ? -1 : 1;
    const wingL = new THREE.Mesh(new THREE.BoxGeometry(2.2, 8.2, 34), tunnelPortalMat);
    wingL.position.set(-8.6, 2.8, outDir * 17);
    wingL.rotation.y = outDir * 0.16;
    const wingR = new THREE.Mesh(new THREE.BoxGeometry(2.2, 8.2, 34), tunnelPortalMat);
    wingR.position.set(8.6, 2.8, outDir * 17);
    wingR.rotation.y = -outDir * 0.16;

    // Grounded cutting floor apron extending 45 m outside the portal
    const apron = new THREE.Mesh(new THREE.BoxGeometry(58, 1.8, 52), embMat);
    apron.position.set(0, -1.65, outDir * 24);

    portal.add(leftWall, rightWall, topBeam, wingL, wingR, apron);
    group.add(portal);
  }

  // Buffer stops (zarážedla) at both terminals (Praha hl.n. & Beroun)
  const bufRedMat = new THREE.MeshLambertMaterial({ color: '#c83228', flatShading: true });
  const bufWhiteMat = new THREE.MeshLambertMaterial({ color: '#eef2f6', flatShading: true });
  for (const sEnd of [6, totalLen - 6]) {
    const smp = spline.sample(sEnd, 0);
    const yaw = Math.atan2(smp.tx, smp.tz);
    for (const tOff of [-halfSp, halfSp]) {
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
