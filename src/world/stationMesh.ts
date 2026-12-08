import * as THREE from 'three';
import type { TrackSpline } from '../rail/trackSpline';
import type { DetailedYardData, StationData } from './types';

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

function createStationSignMaterials(
  stationName: string,
  fallbackBlueMat: THREE.Material,
): THREE.Material[] {
  if (typeof document === 'undefined') {
    return [
      fallbackBlueMat,
      fallbackBlueMat,
      fallbackBlueMat,
      fallbackBlueMat,
      fallbackBlueMat,
      fallbackBlueMat,
    ];
  }
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 128;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    return [
      fallbackBlueMat,
      fallbackBlueMat,
      fallbackBlueMat,
      fallbackBlueMat,
      fallbackBlueMat,
      fallbackBlueMat,
    ];
  }

  // Official Czech SŽ station nameboard styling: deep railway blue + crisp white border + bold white lettering
  ctx.fillStyle = '#004b93';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.strokeStyle = '#f1f5f9';
  ctx.lineWidth = 7;
  ctx.strokeRect(8, 8, canvas.width - 16, canvas.height - 16);

  // Auto-fit font size for long station names (e.g. "Praha-Smíchov sev. n.")
  let fontSize = 54;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#ffffff';
  while (fontSize > 26) {
    ctx.font = `700 ${fontSize}px system-ui, -apple-system, "Segoe UI", Roboto, sans-serif`;
    if (ctx.measureText(stationName).width <= canvas.width - 52) break;
    fontSize -= 3;
  }
  ctx.fillText(stationName, canvas.width / 2, canvas.height / 2 + 2);

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  const faceMat = new THREE.MeshLambertMaterial({ map: tex });

  // BoxGeometry face order: +X, -X, +Y, -Y, +Z, -Z (sign faces tracks on +X and -X)
  return [faceMat, faceMat, fallbackBlueMat, fallbackBlueMat, fallbackBlueMat, fallbackBlueMat];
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
 * Low-poly Czech stations & halts along Praha hl.n. – Beroun & Praha–Řepy:
 * - Curved raised concrete platforms (+0.55 m) on both sides of the track with yellow safety stripes
 * - Modular Czech station buildings (grand arched train shed at Praha hl.n., regional buildings, modern shelters)
 * - Readable blue SŽ station nameboards (CanvasTexture), benches, and night-responsive platform lamps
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
    const signMats = createStationSignMaterials(st.name, signBlueMat);

    const mid = spline.sample(st.s, 0);
    const yaw = Math.atan2(mid.tx, mid.tz);
    const stGroup = new THREE.Group();
    stGroup.position.set(mid.x, mid.y, mid.z);
    stGroup.rotation.y = yaw;

    // Special expanded 6-track multi-platform layout for Praha hl.n. (incl. dedicated Semmering track at +9.5 m!)
    if (st.id === 'praha_hln') {
      // 4 platforms serving all 6 tracks (-13.7, -9.5, -2.1, +2.1, +9.5 Semmering, +13.7):
      // [innerLat, outerLat, yellowLeftEdge, yellowRightEdge]
      const hlnPlats: [number, number, boolean, boolean][] = [
        [-19.2, -15.28, false, true],  // Outer left platform (beside -13.7)
        [-7.92, -3.68, true, true],    // Island platform 1 (between -9.5 and -2.1)
        [3.68, 7.92, true, true],      // Island platform 2 (between +2.1 Beroun & +9.5 Semmering!)
        [15.28, 19.2, true, false],    // Outer right platform (beside +13.7, at Fantova budova)
      ];
      for (const [lA, lB, yLeft, yRight] of hlnPlats) {
        appendStationRibbon(spline, s0, s1, lA, lB, -2.5, 0.56, platPos);
        if (yLeft) appendStationRibbon(spline, s0, s1, lA + 0.08, lA + 0.34, 0.56, 0.585, yellowPos);
        if (yRight) appendStationRibbon(spline, s0, s1, lB - 0.34, lB - 0.08, 0.56, 0.585, yellowPos);
      }

      // Platform lamps & readable blue Czech station nameboards across all 4 platforms
      const platCenters = [-17.2, -5.8, 5.8, 17.2];
      const lampStep = 30;
      const numLamps = Math.max(4, Math.floor(st.platformLenM / lampStep));
      for (const pc of platCenters) {
        // Local +X = left, so negate lateral right-offset for stGroup placement
        const lx = -pc;
        for (let i = 0; i < numLamps; i++) {
          const lz = -halfLen + 14 + (i / Math.max(1, numLamps - 1)) * (st.platformLenM - 28);
          const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.08, 0.11, 5.2, 6), steelMat);
          pole.position.set(lx, 3.1, lz);
          const head = new THREE.Mesh(new THREE.BoxGeometry(0.55, 0.16, 0.28), lampHeadMat);
          head.position.set(lx, 5.6, lz);
          stGroup.add(pole, head);
        }
        for (const lz of [-halfLen * 0.55, 0, halfLen * 0.55]) {
          const boardFrame = new THREE.Mesh(new THREE.BoxGeometry(0.14, 0.72, 2.8), signWhiteMat);
          boardFrame.position.set(lx, 2.9, lz);
          const boardFace = new THREE.Mesh(new THREE.BoxGeometry(0.18, 0.62, 2.7), signMats);
          boardFace.position.set(lx, 2.9, lz);
          stGroup.add(boardFrame, boardFace);
        }
      }

      // Grand Art Nouveau twin-bay vaulted steel-and-glass train hall spanning all 6 tracks (-19.6..+19.6 m)!
      // Columns stand strictly on the 4 platforms (-19.0, -5.8, +5.8, +19.0) — 100% clear of all 6 tracks!
      const hallLen = 195;
      const archCount = 9;
      const colXs = [-19.0, -5.8, 5.8, 19.0];
      for (let a = 0; a < archCount; a++) {
        const az = -hallLen * 0.5 + (a / (archCount - 1)) * hallLen;
        for (const cx of colXs) {
          const col = new THREE.Mesh(new THREE.BoxGeometry(0.55, 12.2, 0.55), steelMat);
          col.position.set(cx, 6.1, az);
          stGroup.add(col);
        }
        const beam = new THREE.Mesh(new THREE.BoxGeometry(39.0, 0.65, 0.55), steelMat);
        beam.position.set(0, 12.6, az);
        stGroup.add(beam);
      }
      // Twin vaulted glass-and-steel roof bays
      for (const bayCenter of [-12.4, 0, 12.4]) {
        const bayW = bayCenter === 0 ? 11.8 : 13.4;
        const rL = new THREE.Mesh(new THREE.BoxGeometry(bayW * 0.54, 0.24, hallLen), glassCanopyMat);
        rL.position.set(bayCenter - bayW * 0.25, 13.35, 0);
        rL.rotation.z = 0.2;
        const rR = new THREE.Mesh(new THREE.BoxGeometry(bayW * 0.54, 0.24, hallLen), glassCanopyMat);
        rR.position.set(bayCenter + bayW * 0.25, 13.35, 0);
        rR.rotation.z = -0.2;
        stGroup.add(rL, rR);
      }

      // Grand Fantova budova silhouette on the right (+28 m -> local -28 m)
      const bldg = new THREE.Mesh(new THREE.BoxGeometry(16, 16, 92), facadeOchreMat);
      bldg.position.set(-28.0, 7.6, 0);
      const dome = new THREE.Mesh(new THREE.CylinderGeometry(7.5, 9.5, 8.5, 8), canopyRoofMat);
      dome.position.set(-28.0, 19.5, 0);
      stGroup.add(bldg, dome);

      group.add(stGroup);
      return;
    }

    // Standard platforms on active side(s) for all other stations & halts
    for (const side of sides) {
      if (side === -1) {
        appendStationRibbon(spline, s0, s1, -platOuter, -platInner, -2.5, 0.56, platPos);
        appendStationRibbon(spline, s0, s1, -platInner - 0.34, -platInner - 0.08, 0.56, 0.585, yellowPos);
      } else {
        appendStationRibbon(spline, s0, s1, platInner, platOuter, -2.5, 0.56, platPos);
        appendStationRibbon(spline, s0, s1, platInner + 0.08, platInner + 0.34, 0.56, 0.585, yellowPos);
      }
    }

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

    // Readable blue Czech SŽ station nameboards at both ends & middle
    for (const lz of [-halfLen * 0.55, 0, halfLen * 0.55]) {
      for (const side of sides) {
        const sx = side * (platOuter - 0.45);
        const boardFrame = new THREE.Mesh(new THREE.BoxGeometry(0.14, 0.72, 2.8), signWhiteMat);
        boardFrame.position.set(sx, 2.7, lz);
        const boardFace = new THREE.Mesh(new THREE.BoxGeometry(0.18, 0.62, 2.7), signMats);
        boardFace.position.set(sx, 2.7, lz);
        const leg1 = new THREE.Mesh(new THREE.BoxGeometry(0.1, 2.2, 0.1), steelMat);
        leg1.position.set(sx, 1.5, lz - 1.1);
        const leg2 = new THREE.Mesh(new THREE.BoxGeometry(0.1, 2.2, 0.1), steelMat);
        leg2.position.set(sx, 1.5, lz + 1.1);
        stGroup.add(boardFrame, boardFace, leg1, leg2);
      }
    }

    // 2. Station architecture by tier
    if (st.tier === 'major' || st.tier === 'station') {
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

/**
 * Renders additional island platforms heuristically placed in clear gaps between
 * parallel real-OSM station track curves (e.g. Praha hl.n. eastern platforms, Beroun, Radotín).
 */
export function buildYardPlatformsWorld(yardData: DetailedYardData): StationWorldHandle {
  const group = new THREE.Group();
  const platforms = yardData.platforms ?? [];
  const lampHeadMat = new THREE.MeshBasicMaterial({ color: '#cbd5e1' });

  if (platforms.length === 0) {
    return {
      group,
      setNightMode(isNight: boolean) {
        lampHeadMat.color.set(isNight ? '#ffea9c' : '#cbd5e1');
      },
    };
  }

  const concreteMat = new THREE.MeshLambertMaterial({ color: '#b4b9bf', flatShading: true });
  const yellowMat = new THREE.MeshLambertMaterial({ color: '#f2c52b', flatShading: true });
  const steelMat = new THREE.MeshLambertMaterial({ color: '#47525e', flatShading: true });
  const canopyRoofMat = new THREE.MeshLambertMaterial({ color: '#5c7c99', flatShading: true });
  const signBlueMat = new THREE.MeshLambertMaterial({ color: '#004b93', flatShading: true });
  const signWhiteMat = new THREE.MeshLambertMaterial({ color: '#f1f5f9', flatShading: true });

  const signCache = new Map<string, THREE.Material[]>();
  const getSignMats = (name: string) => {
    let mats = signCache.get(name);
    if (!mats) {
      mats = createStationSignMaterials(name, signBlueMat);
      signCache.set(name, mats);
    }
    return mats;
  };

  for (const pl of platforms) {
    const pg = new THREE.Group();
    pg.position.set(pl.x, pl.y, pl.z);
    pg.rotation.y = pl.yaw;

    // Concrete platform slab (+0.56 m above rail, extending down to -2.2 m)
    const slab = new THREE.Mesh(new THREE.BoxGeometry(pl.w, 2.76, pl.len), concreteMat);
    slab.position.set(0, -0.82, 0);
    pg.add(slab);

    // Yellow safety stripes along both edges
    for (const edgeSign of [-1, 1]) {
      const stripe = new THREE.Mesh(new THREE.BoxGeometry(0.26, 0.04, pl.len - 1.0), yellowMat);
      stripe.position.set(edgeSign * (pl.w * 0.5 - 0.22), 0.57, 0);
      pg.add(stripe);
    }

    // Platform canopy along central 55% of the island platform
    const canLen = pl.len * 0.55;
    const canW = Math.min(pl.w - 0.5, 4.4);
    const roof = new THREE.Mesh(new THREE.BoxGeometry(canW, 0.2, canLen), canopyRoofMat);
    roof.position.set(0, 4.05, 0);
    pg.add(roof);
    const nPosts = Math.max(3, Math.floor(canLen / 16));
    for (let i = 0; i < nPosts; i++) {
      const pz = -canLen * 0.45 + (i / Math.max(1, nPosts - 1)) * canLen * 0.9;
      const post = new THREE.Mesh(new THREE.BoxGeometry(0.22, 3.55, 0.22), steelMat);
      post.position.set(0, 2.28, pz);
      pg.add(post);
    }

    // Platform lamps & readable Czech SŽ station nameboards
    const halfLen = pl.len * 0.5;
    const nLamps = Math.max(4, Math.floor(pl.len / 34));
    for (let i = 0; i < nLamps; i++) {
      const lz = -halfLen + 14 + (i / Math.max(1, nLamps - 1)) * (pl.len - 28);
      const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.08, 0.1, 5.1, 6), steelMat);
      pole.position.set(0, 3.05, lz);
      const head = new THREE.Mesh(new THREE.BoxGeometry(0.55, 0.15, 0.26), lampHeadMat);
      head.position.set(0, 5.55, lz);
      pg.add(pole, head);
    }
    const signMats = getSignMats(pl.name);
    for (const lz of [-halfLen * 0.48, 0, halfLen * 0.48]) {
      const frame = new THREE.Mesh(new THREE.BoxGeometry(0.14, 0.72, 2.8), signWhiteMat);
      frame.position.set(0, 2.85, lz);
      const face = new THREE.Mesh(new THREE.BoxGeometry(0.18, 0.62, 2.7), signMats);
      face.position.set(0, 2.85, lz);
      pg.add(frame, face);
    }

    group.add(pg);
  }

  return {
    group,
    setNightMode(isNight: boolean) {
      lampHeadMat.color.set(isNight ? '#ffea9c' : '#cbd5e1');
    },
  };
}

