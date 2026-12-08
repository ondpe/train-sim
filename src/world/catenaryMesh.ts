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

/** Build a lightweight spatial index of yard/parallel track points (with electrification flag) to span overhead gantries cleanly outside ALL tracks. */
function buildYardPointGrid(yardData?: DetailedYardData | null): Map<number, number[]> {
  const grid = new Map<number, number[]>();
  if (!yardData) return grid;
  const CELL = 40;
  for (const tr of yardData.tracks) {
    const p = tr.p;
    const isElec = tr.e === 1 ? 1 : 0;
    for (let i = 0; i < p.length; i += 3) {
      const x = p[i];
      const z = p[i + 2];
      const k = Math.floor(x / CELL) * 100003 + Math.floor(z / CELL);
      let arr = grid.get(k);
      if (!arr) {
        arr = [];
        grid.set(k, arr);
      }
      arr.push(x, z, isElec);
    }
  }
  return grid;
}

/** Measure local lateral span [minLat, maxLat] of nearby tracks and distinct electrified track offsets under a portal. */
function measureTrackSpanAt(
  grid: Map<number, number[]>,
  x: number,
  z: number,
  tx: number,
  tz: number,
  rx: number,
  rz: number,
): { minLat: number; maxLat: number; elecLats: number[] } {
  let minLat = 0;
  let maxLat = 0;
  const elecLats: number[] = [0];
  if (grid.size === 0) return { minLat, maxLat, elecLats };

  const CELL = 40;
  const gx0 = Math.floor(x / CELL);
  const gz0 = Math.floor(z / CELL);
  for (let gx = gx0 - 1; gx <= gx0 + 1; gx++) {
    for (let gz = gz0 - 1; gz <= gz0 + 1; gz++) {
      const arr = grid.get(gx * 100003 + gz);
      if (!arr) continue;
      for (let i = 0; i < arr.length; i += 3) {
        const dx = arr[i] - x;
        const dz = arr[i + 1] - z;
        const along = dx * tx + dz * tz;
        if (Math.abs(along) > 10) continue;
        const lat = dx * rx + dz * rz;
        if (Math.abs(lat) > 15.5) continue;
        if (lat < minLat) minLat = lat;
        if (lat > maxLat) maxLat = lat;
        if (arr[i + 2] === 1) {
          let dup = false;
          for (let j = 0; j < elecLats.length; j++) {
            if (Math.abs(elecLats[j] - lat) < 2.2) {
              dup = true;
              break;
            }
          }
          if (!dup) elecLats.push(lat);
        }
      }
    }
  }
  return { minLat, maxLat, elecLats };
}

/**
 * Overhead catenary system (3 kV DC trakční vedení):
 * - Czech steel portal gantries (příhradové brány) spanning cleanly across multi-track lines & stations
 *   (legs always placed outside all parallel rails — never between tracks!)
 * - Drop hangers & insulators over EVERY electrified track passing beneath each portal
 * - Contact wire (5.5 m) + messenger wire + vertical droppers over BOTH the driving track
 *   and ALL electrified parallel/yard tracks from the unified OSM railway graph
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
      elecLats: number[];
    }
    const portals: PortalPlacement[] = [];
    let totalHangers = 0;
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
        elecLats: span.elecLats,
      });
      totalHangers += span.elecLats.length;
    }

    if (portals.length > 0) {
      const nP = portals.length;
      const mastInst = new THREE.InstancedMesh(mastGeo, mastMat, nP * 2);
      const topBeamInst = new THREE.InstancedMesh(beamGeo, beamMat, nP);
      const botBeamInst = new THREE.InstancedMesh(beamGeo, beamMat, nP);
      const hangerInst = new THREE.InstancedMesh(hangerGeo, beamMat, totalHangers);
      const insInst = new THREE.InstancedMesh(insGeo, insMat, totalHangers);

      let hk = 0;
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

        // Vertical drop hanger & insulator over EVERY electrified track under this portal
        dummy.scale.set(1, 1, 1);
        for (let j = 0; j < p.elecLats.length; j++) {
          const lat = p.elecLats[j];
          const hx = p.x + p.rx * lat;
          const hz = p.z + p.rz * lat;
          dummy.position.set(hx, p.y + CONTACT_WIRE_H + 0.92, hz);
          dummy.updateMatrix();
          hangerInst.setMatrixAt(hk, dummy.matrix);

          dummy.position.set(hx, p.y + CONTACT_WIRE_H + 0.25, hz);
          dummy.updateMatrix();
          insInst.setMatrixAt(hk, dummy.matrix);
          hk++;
        }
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

  // Overhead contact + messenger wires over ALL electrified parallel/yard tracks from the unified OSM graph
  if (yardData && yardData.tracks.length > 0) {
    const CELL = 1800;
    const yardWireChunks = new Map<string, { cx: number; cz: number; pos: number[] }>();
    for (const tr of yardData.tracks) {
      if (tr.e !== 1) continue;
      const p = tr.p;
      if (p.length < 6) continue;
      const midIdx = Math.floor(p.length / 6) * 3;
      const gx = Math.floor(p[midIdx] / CELL);
      const gz = Math.floor(p[midIdx + 2] / CELL);
      const key = `${gx}_${gz}`;
      let bucket = yardWireChunks.get(key);
      if (!bucket) {
        bucket = { cx: (gx + 0.5) * CELL, cz: (gz + 0.5) * CELL, pos: [] };
        yardWireChunks.set(key, bucket);
      }
      const out = bucket.pos;
      let distAcc = 0;
      for (let i = 0; i < p.length - 3; i += 3) {
        const ax = p[i];
        const ay = p[i + 1];
        const az = p[i + 2];
        const bx = p[i + 3];
        const by = p[i + 4];
        const bz = p[i + 5];
        const segLen = Math.hypot(bx - ax, bz - az);
        if (segLen < 0.25) continue;

        const phaseA = (distAcc % MAST_SPACING_M) / MAST_SPACING_M;
        const phaseB = ((distAcc + segLen) % MAST_SPACING_M) / MAST_SPACING_M;
        const sagA = MESSENGER_MAST_H - MESSENGER_SAG_M * 4 * phaseA * (1 - phaseA);
        const sagB = MESSENGER_MAST_H - MESSENGER_SAG_M * 4 * phaseB * (1 - phaseB);

        // Contact wire (5.5 m)
        appendWireStrip(out, ax, ay + CONTACT_WIRE_H, az, bx, by + CONTACT_WIRE_H, bz, 0.022);
        // Messenger wire
        appendWireStrip(out, ax, ay + sagA, az, bx, by + sagB, bz, 0.017);

        // Periodic vertical dropper wire every ~16 m
        if (Math.floor((distAcc + segLen) / 16) > Math.floor(distAcc / 16)) {
          appendWireStrip(out, bx, by + CONTACT_WIRE_H, bz, bx, by + sagB, bz, 0.011);
        }
        distAcc += segLen;
      }
    }

    for (const bucket of yardWireChunks.values()) {
      if (bucket.pos.length === 0) continue;
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(bucket.pos, 3));
      g.computeBoundingSphere();
      const chGroup = new THREE.Group();
      chGroup.add(new THREE.Mesh(g, wireMat));
      group.add(chGroup);
      chunks.push({ cx: bucket.cx, cz: bucket.cz, group: chGroup });
    }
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
