import * as THREE from 'three';
import type { TrackSpline } from '../rail/trackSpline';
import type { StationData } from './types';

export interface StationWorldHandle {
  group: THREE.Group;
  setNightMode(isNight: boolean): void;
}

function appendStationRibbon(
  spline: TrackSpline,
  sStart: number,
  sEnd: number,
  latInner: number,
  latOuter: number,
  yBottom: number,
  yTop: number,
  outPos: number[],
): void {
  const pts = spline.sampleAdaptiveRange(sStart, sEnd, 3.0, 10.0);
  const profile: [number, number][] = [
    [latInner, yBottom],
    [latInner, yTop],
    [latOuter, yTop],
    [latOuter, yBottom],
  ];
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    for (let k = 0; k < profile.length - 1; k++) {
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
 * Textureless low-poly Czech stations & halts along Praha hl.n. – Beroun:
 * - Curved raised concrete platforms (+0.55 m) on both sides of the double track with yellow safety stripes
 * - Modular Czech station buildings (grand arched train shed at Praha hl.n., regional buildings, modern shelters)
 * - Benches, blue station nameboard frames, and night-responsive platform lamps
 */
export function buildStationsWorld(spline: TrackSpline): StationWorldHandle {
  const group = new THREE.Group();

  const concreteMat = new THREE.MeshLambertMaterial({ color: '#b4b9bf', flatShading: true, side: THREE.DoubleSide });
  const yellowMat = new THREE.MeshLambertMaterial({ color: '#f2c52b', flatShading: true, side: THREE.DoubleSide });
  const steelMat = new THREE.MeshLambertMaterial({ color: '#47525e', flatShading: true });
  const canopyRoofMat = new THREE.MeshLambertMaterial({ color: '#5c7c99', flatShading: true, side: THREE.DoubleSide });
  const glassCanopyMat = new THREE.MeshLambertMaterial({
    color: '#88b3d1',
    flatShading: true,
    transparent: true,
    opacity: 0.55,
    side: THREE.DoubleSide,
  });
  const facadeOchreMat = new THREE.MeshLambertMaterial({ color: '#dfd0ae', flatShading: true });
  const facadeCreamMat = new THREE.MeshLambertMaterial({ color: '#e5e0d5', flatShading: true });
  const roofTileMat = new THREE.MeshLambertMaterial({ color: '#9c4333', flatShading: true });
  const windowMat = new THREE.MeshLambertMaterial({ color: '#24303d', flatShading: true });
  const signBlueMat = new THREE.MeshLambertMaterial({ color: '#004b93', flatShading: true });
  const signWhiteMat = new THREE.MeshLambertMaterial({ color: '#f1f5f9', flatShading: true });
  const lampHeadMat = new THREE.MeshBasicMaterial({ color: '#cbd5e1' });

  const platPos: number[] = [];
  const yellowPos: number[] = [];

  const single = spline.trackCount === 1;
  const halfSp = spline.halfTrackSpacingM; // 0 m on single-track, 2.1 m on double-track
  // Platform inner edge sits cleanly beside train car width (2.86/2 = 1.43 m -> 1.58 m clearance from track center)
  const platInner = halfSp + 1.58;
  const platOuter = platInner + 3.8;

  const buildStationProps = (st: StationData) => {
    const halfLen = st.platformLenM * 0.5;
    const s0 = Math.max(15, st.s - halfLen);
    const s1 = Math.min(spline.lengthM - 15, st.s + halfLen);
    const sides: (-1 | 1)[] = single && st.tier === 'halt' ? [1] : [-1, 1];

    // Platforms on active side(s)
    for (const side of sides) {
      if (side === -1) {
        appendStationRibbon(spline, s0, s1, -platOuter, -platInner, -2.5, 0.56, platPos);
        appendStationRibbon(spline, s0, s1, -platInner - 0.34, -platInner - 0.08, 0.56, 0.585, yellowPos);
      } else {
        appendStationRibbon(spline, s0, s1, platInner, platOuter, -2.5, 0.56, platPos);
        appendStationRibbon(spline, s0, s1, platInner + 0.08, platInner + 0.34, 0.56, 0.585, yellowPos);
      }
    }

    const mid = spline.sample(st.s, 0);
    const yaw = Math.atan2(mid.tx, mid.tz);
    const stGroup = new THREE.Group();
    stGroup.position.set(mid.x, mid.y, mid.z);
    stGroup.rotation.y = yaw;

    // 1. Platform lighting poles + blue Czech station signboards along active platform(s)
    const lampStep = 28;
    const numLamps = Math.max(3, Math.floor(st.platformLenM / lampStep));
    for (let i = 0; i < numLamps; i++) {
      const lz = -halfLen + 14 + (i / Math.max(1, numLamps - 1)) * (st.platformLenM - 28);
      for (const side of sides) {
        const lx = side * (platInner + 2.1);
        const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.08, 0.11, 5.2, 6), steelMat);
        pole.position.set(lx, 3.1, lz);
        const arm = new THREE.Mesh(new THREE.BoxGeometry(0.9, 0.08, 0.08), steelMat);
        arm.position.set(lx - side * 0.35, 5.65, lz);
        const head = new THREE.Mesh(new THREE.BoxGeometry(0.45, 0.14, 0.25), lampHeadMat);
        head.position.set(lx - side * 0.65, 5.58, lz);
        stGroup.add(pole, arm, head);
      }
    }

    // Blue Czech station nameboards at both ends & middle
    for (const lz of [-halfLen * 0.55, 0, halfLen * 0.55]) {
      for (const side of sides) {
        const sx = side * (platOuter - 0.45);
        const boardFrame = new THREE.Mesh(new THREE.BoxGeometry(0.14, 0.72, 2.8), signWhiteMat);
        boardFrame.position.set(sx, 2.7, lz);
        const boardFace = new THREE.Mesh(new THREE.BoxGeometry(0.18, 0.58, 2.64), signBlueMat);
        boardFace.position.set(sx, 2.7, lz);
        const leg1 = new THREE.Mesh(new THREE.BoxGeometry(0.1, 2.2, 0.1), steelMat);
        leg1.position.set(sx, 1.5, lz - 1.1);
        const leg2 = new THREE.Mesh(new THREE.BoxGeometry(0.1, 2.2, 0.1), steelMat);
        leg2.position.set(sx, 1.5, lz + 1.1);
        stGroup.add(boardFrame, boardFace, leg1, leg2);
      }
    }

    // 2. Station architecture by tier
    if (st.id === 'praha_hln') {
      // Iconic Art Nouveau vaulted steel-and-glass train hall canopy spanning over the platforms!
      const hallLen = 185;
      const archCount = 9;
      for (let a = 0; a < archCount; a++) {
        const az = -hallLen * 0.5 + (a / (archCount - 1)) * hallLen;
        const colL = new THREE.Mesh(new THREE.BoxGeometry(0.55, 11.5, 0.55), steelMat);
        colL.position.set(-platOuter - 0.5, 5.75, az);
        const colR = new THREE.Mesh(new THREE.BoxGeometry(0.55, 11.5, 0.55), steelMat);
        colR.position.set(platOuter + 0.5, 5.75, az);
        const archTop = new THREE.Mesh(new THREE.BoxGeometry(platOuter * 2 + 1.6, 0.6, 0.55), steelMat);
        archTop.position.set(0, 12.2, az);
        stGroup.add(colL, colR, archTop);
      }
      // Vaulted roof panels
      const roofL = new THREE.Mesh(new THREE.BoxGeometry(platOuter + 1.4, 0.25, hallLen), glassCanopyMat);
      roofL.position.set(-platOuter * 0.52, 12.7, 0);
      roofL.rotation.z = 0.22;
      const roofR = new THREE.Mesh(new THREE.BoxGeometry(platOuter + 1.4, 0.25, hallLen), glassCanopyMat);
      roofR.position.set(platOuter * 0.52, 12.7, 0);
      roofR.rotation.z = -0.22;
      stGroup.add(roofL, roofR);

      // Grand Fantova budova silhouette beside platform
      const bldg = new THREE.Mesh(new THREE.BoxGeometry(16, 15, 76), facadeOchreMat);
      bldg.position.set(platOuter + 9.5, 7.2, 0);
      const dome = new THREE.Mesh(new THREE.CylinderGeometry(7, 9, 8, 8), canopyRoofMat);
      dome.position.set(platOuter + 9.5, 18.5, 0);
      stGroup.add(bldg, dome);
    } else if (st.tier === 'major' || st.tier === 'station') {
      // Classic Czech railway station building (výpravní budova) + platform canopies
      const bLen = st.tier === 'major' ? 48 : 26;
      const bH = st.tier === 'major' ? 11.5 : 8.2;
      const bW = st.tier === 'major' ? 12 : 9.5;
      const bx = platOuter + bW * 0.5 + 1.2;

      const body = new THREE.Mesh(
        new THREE.BoxGeometry(bW, bH, bLen),
        st.tier === 'major' ? facadeOchreMat : facadeCreamMat,
      );
      body.position.set(bx, bH * 0.5 - 0.5, 0);
      const roof = new THREE.Mesh(new THREE.ConeGeometry(bW * 0.8, 3.6, 4), roofTileMat);
      roof.position.set(bx, bH + 1.2, 0);
      roof.rotation.y = Math.PI * 0.25;
      roof.scale.set(1, 1, bLen / (bW * 1.12));

      // Dark recessed window rows
      const winBand1 = new THREE.Mesh(new THREE.BoxGeometry(bW + 0.16, 1.5, bLen * 0.82), windowMat);
      winBand1.position.set(bx, 2.8, 0);
      const winBand2 = new THREE.Mesh(new THREE.BoxGeometry(bW + 0.16, 1.4, bLen * 0.82), windowMat);
      winBand2.position.set(bx, 6.0, 0);
      stGroup.add(body, roof, winBand1, winBand2);

      // Modern platform shelters on both sides
      const canLen = st.tier === 'major' ? 70 : 38;
      for (const side of [-1, 1]) {
        const cx = side * (platInner + 2.0);
        const roofSlab = new THREE.Mesh(new THREE.BoxGeometry(3.2, 0.22, canLen), canopyRoofMat);
        roofSlab.position.set(cx, 3.9, 0);
        stGroup.add(roofSlab);
        for (let z = -canLen * 0.42; z <= canLen * 0.43; z += 11) {
          const post = new THREE.Mesh(new THREE.BoxGeometry(0.18, 3.4, 0.18), steelMat);
          post.position.set(cx, 2.2, z);
          stGroup.add(post);
        }
      }
    } else {
      // Czech SŽ halt (zastávka): sleek modern glass/steel shelters + benches on active platform(s)
      for (const side of sides) {
        const cx = side * (platInner + 2.2);
        for (const sz of [-18, 18]) {
          const back = new THREE.Mesh(new THREE.BoxGeometry(0.12, 2.5, 9), glassCanopyMat);
          back.position.set(cx + side * 0.9, 1.85, sz);
          const roof = new THREE.Mesh(new THREE.BoxGeometry(2.3, 0.16, 9.6), canopyRoofMat);
          roof.position.set(cx, 3.15, sz);
          const bench = new THREE.Mesh(new THREE.BoxGeometry(0.55, 0.14, 5.5), signBlueMat);
          bench.position.set(cx + side * 0.35, 1.05, sz);
          stGroup.add(back, roof, bench);
        }
      }
    }

    group.add(stGroup);
  };

  for (const st of spline.route.stations) {
    buildStationProps(st);
  }

  const mPlat = makeMesh(platPos, concreteMat);
  const mYellow = makeMesh(yellowPos, yellowMat);
  if (mPlat) group.add(mPlat);
  if (mYellow) group.add(mYellow);

  return {
    group,
    setNightMode(isNight: boolean) {
      lampHeadMat.color.set(isNight ? '#ffea9c' : '#cbd5e1');
    },
  };
}
