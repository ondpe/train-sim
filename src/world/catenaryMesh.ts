import * as THREE from 'three';
import type { TrackSpline } from '../rail/trackSpline';
import type { DetailedYardData } from './types';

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
const MAST_SPACING_M = 56;
const CONTACT_WIRE_H = 5.5;
const MESSENGER_MAST_H = 6.65;
const MESSENGER_SAG_M = 0.68;
const PORTAL_BEAM_Y = 7.45;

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
  const dx = bx - ax;
  const dz = bz - az;
  const hLen = Math.hypot(dx, dz) || 1;
  const rx = (-dz / hLen) * halfW;
  const rz = (dx / hLen) * halfW;

  out.push(
    ax - rx, ay, az - rz, bx - rx, by, bz - rz, ax + rx, ay, az + rz,
    ax + rx, ay, az + rz, bx - rx, by, bz - rz, bx + rx, by, bz + rz,
  );
  out.push(
    ax, ay - halfW, az, bx, by - halfW, bz, ax, ay + halfW, az,
    ax, ay + halfW, az, bx, by - halfW, bz, bx, by + halfW, bz,
  );
}

/** Build a lightweight spatial index of yard/parallel track points to span overhead gantries cleanly outside ALL tracks. */
function buildYardPointGrid(yardData?: DetailedYardData | null): Map<number, number[]> {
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

/** Measure local lateral span [minLat, maxLat] of nearby tracks at a spline sample so gantry legs stand outside all rails. */
function measureTrackSpanAt(
  grid: Map<number, number[]>,
  x: number,
  z: number,
  tx: number,
  tz: number,
  rx: number,
  rz: number,
): { minLat: number; maxLat: number; hasNeighbor: boolean } {
  let minLat = 0;
  let maxLat = 0;
  let hasNeighbor = false;
  if (grid.size === 0) return { minLat, maxLat, hasNeighbor };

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
        if (Math.abs(along) > 10) continue;
        const lat = dx * rx + dz * rz;
        if (Math.abs(lat) > 15.5) continue;
        if (Math.abs(lat) > 2.2) hasNeighbor = true;
        if (lat < minLat) minLat = lat;
        if (lat > maxLat) maxLat = lat;
      }
    }
  }
  return { minLat, maxLat, hasNeighbor };
}

/**
 * Overhead catenary system (3 kV DC trakční vedení):
 * - Czech steel portal gantries (příhradové brány) spanning cleanly across multi-track lines & stations
 *   (legs always placed outside all parallel rails — never between tracks!)
 * - Single-side masts only on isolated single-track sections
 * - Contact wire (5.5 m) + parabolic messenger wire + vertical droppers
 * - Automatically suppresses portals/masts inside tunnels while keeping contact wire intact.
 */
export function buildCatenaryWorld(
  spline: TrackSpline,
  yardData?: DetailedYardData | null,
): CatenaryWorldHandle {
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
  const beamMat = new THREE.MeshLambertMaterial({ color: '#7d8894', flatShading: true });
  const insMat = new THREE.MeshLambertMaterial({ color: '#3b2e2a', flatShading: true });
  const wireMat = new THREE.MeshBasicMaterial({ color: '#2b3138', side: THREE.DoubleSide });

  const mastGeo = new THREE.BoxGeometry(0.32, 8.6, 0.32);
  const beamGeo = new THREE.BoxGeometry(1, 0.16, 0.24);
  const hangerGeo = new THREE.BoxGeometry(0.08, 1.85, 0.08);
  const insGeo = new THREE.CylinderGeometry(0.11, 0.11, 0.34, 6);

  const yardGrid = buildYardPointGrid(yardData);
  const trackLats = spline.trackCount === 1 ? [0] : [-spline.halfTrackSpacingM, spline.halfTrackSpacingM];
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

    interface PortalPlacement {
      x: number;
      y: number;
      z: number;
      rx: number;
      rz: number;
      yaw: number;
      leftLat: number;
      rightLat: number;
    }
    const portals: PortalPlacement[] = [];
    for (let i = 0; i < spans.length; i++) {
      const smp = spline.sample(spans[i], 0);
      if (smp.structure === 'tunnel') continue;
      const span = measureTrackSpanAt(yardGrid, smp.x, smp.z, smp.tx, smp.tz, smp.rx, smp.rz);
      const leftLat = span.minLat - 2.65;
      const rightLat = span.maxLat + 2.65;
      portals.push({
        x: smp.x,
        y: smp.y,
        z: smp.z,
        rx: smp.rx,
        rz: smp.rz,
        yaw: Math.atan2(smp.tx, smp.tz),
        leftLat,
        rightLat,
      });
    }

    if (portals.length > 0) {
      const nP = portals.length;
      const mastInst = new THREE.InstancedMesh(mastGeo, mastMat, nP * 2);
      const topBeamInst = new THREE.InstancedMesh(beamGeo, beamMat, nP);
      const botBeamInst = new THREE.InstancedMesh(beamGeo, beamMat, nP);
      const hangerInst = new THREE.InstancedMesh(hangerGeo, beamMat, nP);
      const insInst = new THREE.InstancedMesh(insGeo, insMat, nP);

      for (let i = 0; i < nP; i++) {
        const p = portals[i];
        const spanW = p.rightLat - p.leftLat;
        const midLat = (p.leftLat + p.rightLat) * 0.5;

        // Left & right gantry legs strictly outside all tracks!
        dummy.rotation.set(0, p.yaw, 0);
        dummy.scale.set(1, 1, 1);
        dummy.position.set(p.x + p.rx * p.leftLat, p.y + 3.85, p.z + p.rz * p.leftLat);
        dummy.updateMatrix();
        mastInst.setMatrixAt(i * 2, dummy.matrix);

        dummy.position.set(p.x + p.rx * p.rightLat, p.y + 3.85, p.z + p.rz * p.rightLat);
        dummy.updateMatrix();
        mastInst.setMatrixAt(i * 2 + 1, dummy.matrix);

        // Twin horizontal truss chords forming the Czech overhead portal bridge (brána)
        dummy.position.set(p.x + p.rx * midLat, p.y + PORTAL_BEAM_Y + 0.45, p.z + p.rz * midLat);
        dummy.scale.set(spanW + 0.4, 1, 1);
        dummy.updateMatrix();
        topBeamInst.setMatrixAt(i, dummy.matrix);

        dummy.position.set(p.x + p.rx * midLat, p.y + PORTAL_BEAM_Y - 0.15, p.z + p.rz * midLat);
        dummy.scale.set(spanW + 0.4, 1, 1);
        dummy.updateMatrix();
        botBeamInst.setMatrixAt(i, dummy.matrix);

        // Vertical drop hanger & insulator over the active track centerline
        dummy.scale.set(1, 1, 1);
        dummy.position.set(p.x, p.y + CONTACT_WIRE_H + 0.92, p.z);
        dummy.updateMatrix();
        hangerInst.setMatrixAt(i, dummy.matrix);

        dummy.position.set(p.x, p.y + CONTACT_WIRE_H + 0.25, p.z);
        dummy.updateMatrix();
        insInst.setMatrixAt(i, dummy.matrix);
      }

      mastInst.instanceMatrix.needsUpdate = true;
      topBeamInst.instanceMatrix.needsUpdate = true;
      botBeamInst.instanceMatrix.needsUpdate = true;
      hangerInst.instanceMatrix.needsUpdate = true;
      insInst.instanceMatrix.needsUpdate = true;
      chunkGroup.add(mastInst, topBeamInst, botBeamInst, hangerInst, insInst);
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
