import * as THREE from 'three';
import type { TrackSpline } from '../rail/trackSpline';

export interface CatenaryWorldHandle {
  group: THREE.Group;
  updateLod(camPos: THREE.Vector3): void;
}

interface CatenaryChunk {
  cx: number;
  cz: number;
  group: THREE.Group;
}

const CHUNK_LEN_M = 1800;
const MAST_SPACING_M = 54;
const CONTACT_WIRE_H = 5.5;
const MESSENGER_MAST_H = 6.65;
const MESSENGER_SAG_M = 0.68;

function appendWireStrip(
  out: number[],
  ax: number,
  ay: number,
  az: number,
  bx: number,
  by: number,
  bz: number,
  halfW: number,
): void {
  // Emit a vertical + horizontal crossed ribbon (2 thin quads) so wire is visible from every angle!
  const dx = bx - ax;
  const dz = bz - az;
  const hLen = Math.hypot(dx, dz) || 1;
  const rx = (-dz / hLen) * halfW;
  const rz = (dx / hLen) * halfW;

  // Horizontal ribbon
  out.push(
    ax - rx, ay, az - rz, bx - rx, by, bz - rz, ax + rx, ay, az + rz,
    ax + rx, ay, az + rz, bx - rx, by, bz - rz, bx + rx, by, bz + rz,
  );
  // Vertical ribbon
  out.push(
    ax, ay - halfW, az, bx, by - halfW, bz, ax, ay + halfW, az,
    ax, ay + halfW, az, bx, by - halfW, bz, bx, by + halfW, bz,
  );
}

/**
 * Overhead catenary system (3 kV DC trakční vedení) for electrified double-track Line 171:
 * - Steel H-masts (stožáry) with cantilevered support arms (výložníky) & ceramic insulators
 * - Contact wire (trolejový drát at 5.5 m with gentle zig-zag)
 * - Parabolic sagging messenger wire (nosné lano) + vertical droppers (věšadla)
 * - Automatically suppresses masts inside tunnels while keeping overhead contact wire intact.
 */
export function buildCatenaryWorld(spline: TrackSpline): CatenaryWorldHandle {
  const group = new THREE.Group();
  const chunks: CatenaryChunk[] = [];

  const elecEnd =
    spline.route.electrifiedUntilS !== undefined
      ? Math.min(spline.lengthM, spline.route.electrifiedUntilS)
      : spline.lengthM;

  if (spline.route.electrified === 'none' || elecEnd <= 1) {
    return { group, updateLod() {} };
  }

  const mastMat = new THREE.MeshLambertMaterial({ color: '#6b7580', flatShading: true });
  const armMat = new THREE.MeshLambertMaterial({ color: '#86919c', flatShading: true });
  const insMat = new THREE.MeshLambertMaterial({ color: '#3b2e2a', flatShading: true });
  const wireMat = new THREE.MeshBasicMaterial({ color: '#2b3138', side: THREE.DoubleSide });

  const mastGeo = new THREE.BoxGeometry(0.28, 8.1, 0.28);
  const armGeo = new THREE.BoxGeometry(3.2, 0.11, 0.11);
  const strutGeo = new THREE.BoxGeometry(3.35, 0.08, 0.08);
  const insGeo = new THREE.CylinderGeometry(0.11, 0.11, 0.36, 6);

  const single = spline.trackCount === 1;
  const halfSp = spline.halfTrackSpacingM; // 0 on single-track, 2.1 on double-track
  const mastLat = halfSp + 2.85; // 2.85 m or 4.95 m from centerline
  const mastSides = single ? [1] : [-1, 1];
  const trackLats = single ? [0] : [-halfSp, halfSp];
  const totalLen = elecEnd;
  const numChunks = Math.ceil(totalLen / CHUNK_LEN_M);
  const dummy = new THREE.Object3D();

  for (let c = 0; c < numChunks; c++) {
    const sStart = c * CHUNK_LEN_M;
    const sEnd = Math.min(totalLen, (c + 1) * CHUNK_LEN_M);
    const chunkGroup = new THREE.Group();

    const spans: number[] = [];
    for (let s = sStart; s < sEnd; s += MAST_SPACING_M) spans.push(s);
    spans.push(sEnd);

    // Count non-tunnel masts
    const mastS: number[] = [];
    for (let i = 0; i < spans.length; i++) {
      const smp = spline.sample(spans[i], 0);
      if (smp.structure !== 'tunnel') mastS.push(spans[i]);
    }

    const totalMasts = mastS.length * mastSides.length;
    if (totalMasts > 0) {
      const mastInst = new THREE.InstancedMesh(mastGeo, mastMat, totalMasts);
      const armInst = new THREE.InstancedMesh(armGeo, armMat, totalMasts);
      const strutInst = new THREE.InstancedMesh(strutGeo, armMat, totalMasts);
      const insInst = new THREE.InstancedMesh(insGeo, insMat, totalMasts);

      let k = 0;
      for (const s of mastS) {
        const smp = spline.sample(s, 0);
        const yaw = Math.atan2(smp.tx, smp.tz);

        for (const side of mastSides) {
          // Mast vertical pole
          const mx = smp.x + smp.rx * (side * mastLat);
          const mz = smp.z + smp.rz * (side * mastLat);
          dummy.position.set(mx, smp.y + 3.45, mz);
          dummy.rotation.set(0, yaw, 0);
          dummy.scale.set(1, 1, 1);
          dummy.updateMatrix();
          mastInst.setMatrixAt(k, dummy.matrix);

          // Horizontal cantilever arm reaching inward over the track center
          const armLat = side * (mastLat - 1.55);
          dummy.position.set(smp.x + smp.rx * armLat, smp.y + CONTACT_WIRE_H + 0.16, smp.z + smp.rz * armLat);
          dummy.rotation.set(0, yaw, 0);
          dummy.updateMatrix();
          armInst.setMatrixAt(k, dummy.matrix);

          // Diagonal top tie rod supporting messenger wire (high at mast, sloping down toward track)
          dummy.position.set(smp.x + smp.rx * armLat, smp.y + MESSENGER_MAST_H - 0.18, smp.z + smp.rz * armLat);
          dummy.rotation.set(0, yaw, -side * 0.28);
          dummy.updateMatrix();
          strutInst.setMatrixAt(k, dummy.matrix);

          // Ceramic insulator near mast
          const insLat = side * (mastLat - 0.45);
          dummy.position.set(smp.x + smp.rx * insLat, smp.y + CONTACT_WIRE_H + 0.16, smp.z + smp.rz * insLat);
          dummy.rotation.set(0, yaw, Math.PI * 0.5);
          dummy.updateMatrix();
          insInst.setMatrixAt(k, dummy.matrix);

          k++;
        }
      }
      mastInst.instanceMatrix.needsUpdate = true;
      armInst.instanceMatrix.needsUpdate = true;
      strutInst.instanceMatrix.needsUpdate = true;
      insInst.instanceMatrix.needsUpdate = true;
      chunkGroup.add(mastInst, armInst, strutInst, insInst);
    }

    // Contact wire + parabolic messenger wire + vertical droppers for active track(s)
    const wirePos: number[] = [];
    for (let i = 0; i < spans.length - 1; i++) {
      const s0 = spans[i];
      const s1 = spans[i + 1];
      const spanLen = s1 - s0;
      if (spanLen < 2) continue;

      const subSteps = 4;
      const zig0 = i % 2 === 0 ? 0.16 : -0.16;
      const zig1 = -zig0;

      for (const trackLat of trackLats) {
        for (let st = 0; st < subSteps; st++) {
          const t0 = st / subSteps;
          const t1 = (st + 1) / subSteps;
          const sa = s0 + spanLen * t0;
          const sb = s0 + spanLen * t1;
          const za = zig0 + (zig1 - zig0) * t0;
          const zb = zig0 + (zig1 - zig0) * t1;

          const pa = spline.sample(sa, trackLat + za);
          const pb = spline.sample(sb, trackLat + zb);

          // Contact wire (constant 5.5 m above rail)
          appendWireStrip(
            wirePos,
            pa.x,
            pa.y + CONTACT_WIRE_H,
            pa.z,
            pb.x,
            pb.y + CONTACT_WIRE_H,
            pb.z,
            0.022,
          );

          // Messenger wire (parabolic sag between masts)
          const sagA = MESSENGER_MAST_H - MESSENGER_SAG_M * 4 * t0 * (1 - t0);
          const sagB = MESSENGER_MAST_H - MESSENGER_SAG_M * 4 * t1 * (1 - t1);
          appendWireStrip(wirePos, pa.x, pa.y + sagA, pa.z, pb.x, pb.y + sagB, pb.z, 0.018);

          // Vertical dropper wire at interior span points
          if (st > 0) {
            appendWireStrip(
              wirePos,
              pa.x,
              pa.y + CONTACT_WIRE_H,
              pa.z,
              pa.x,
              pa.y + sagA,
              pa.z,
              0.012,
            );
          }
        }
      }
    }

    if (wirePos.length > 0) {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(wirePos, 3));
      g.computeBoundingSphere();
      chunkGroup.add(new THREE.Mesh(g, wireMat));
    }

    const mid = spline.sample((sStart + sEnd) * 0.5, 0);
    group.add(chunkGroup);
    chunks.push({ cx: mid.x, cz: mid.z, group: chunkGroup });
  }

  return {
    group,
    updateLod(camPos: THREE.Vector3) {
      for (let i = 0; i < chunks.length; i++) {
        const ch = chunks[i];
        const d = Math.hypot(ch.cx - camPos.x, ch.cz - camPos.z);
        ch.group.visible = d < 3200;
      }
    },
  };
}
