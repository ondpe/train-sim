import * as THREE from 'three';
import type { CarPose } from '../physics/trainPhysics';
import type { TrainCarSpec, TrainSpec } from '../trains/types';

interface AnimatedDoor {
  leftLeaf: THREE.Mesh;
  rightLeaf: THREE.Mesh;
  baseZ: number;
  side: -1 | 1;
}

interface AnimatedPantograph {
  lowerArm: THREE.Mesh;
  upperArm: THREE.Mesh;
  collectorHead: THREE.Group;
}

/**
 * Textureless low-poly 3D model of Škoda RegioPanter (řada 640 3-car & řada 650 2-car) in ČD Najbrt livery:
 * - Aerodynamic beveled cab noses with black windshield mask & LED headlight/taillight clusters
 * - Crisp flat-shaded Najbrt color bands (light grey-white, royal blue lower band, bright cyan stripe)
 * - Animated sliding plug doors (O), animated roof pantographs (U), articulated bogies & gangway bellows
 * - Clean cab interior frame with animated windshield wiper for first-person driver view
 */
export class TrainVisualModel {
  readonly group = new THREE.Group();

  private spec: TrainSpec;
  private carGroups: THREE.Group[] = [];
  private frontBogies: THREE.Group[] = [];
  private rearBogies: THREE.Group[] = [];
  private doors: AnimatedDoor[] = [];
  private pantographs: AnimatedPantograph[] = [];

  private frontLightMat!: THREE.MeshBasicMaterial;
  private rearLightMat!: THREE.MeshBasicMaterial;
  private headlightSpot!: THREE.SpotLight;
  private headlightFill!: THREE.SpotLight;
  private headlightTarget!: THREE.Object3D;
  private beamConesGroup!: THREE.Group;
  private beamConeMat!: THREE.MeshBasicMaterial;

  private cabFrameGroup!: THREE.Group;
  private wiperPivot!: THREE.Group;
  private wiperPhase = 0;

  constructor(spec: TrainSpec) {
    this.spec = spec;
    this.rebuild(spec);
  }

  rebuild(spec: TrainSpec): void {
    this.spec = spec;
    this.group.clear();
    this.carGroups = [];
    this.frontBogies = [];
    this.rearBogies = [];
    this.doors = [];
    this.pantographs = [];

    const liv = spec.livery;
    const matLight = new THREE.MeshLambertMaterial({ color: liv.bodyLight, flatShading: true });
    const matBlue = new THREE.MeshLambertMaterial({ color: liv.bodyBlue, flatShading: true });
    const matCyan = new THREE.MeshLambertMaterial({ color: liv.accentCyan, flatShading: true });
    const matRoof = new THREE.MeshLambertMaterial({ color: liv.roofGrey, flatShading: true });
    const matWindow = new THREE.MeshLambertMaterial({ color: liv.windowDark, flatShading: true });
    const matBogie = new THREE.MeshLambertMaterial({ color: liv.bogieDark, flatShading: true });
    const matBellow = new THREE.MeshLambertMaterial({ color: '#242930', flatShading: true });
    const matPanto = new THREE.MeshLambertMaterial({ color: '#b92b27', flatShading: true });
    const matDoor = new THREE.MeshLambertMaterial({ color: '#c9d4e0', flatShading: true });
    const matWheel = new THREE.MeshLambertMaterial({ color: '#4d5661', flatShading: true });
    const matDisplay = new THREE.MeshBasicMaterial({ color: '#f59e0b' });

    this.frontLightMat = new THREE.MeshBasicMaterial({ color: '#fff9e6' });
    this.rearLightMat = new THREE.MeshBasicMaterial({ color: '#ff2b2b' });

    const makeBogie = (): THREE.Group => {
      const bg = new THREE.Group();
      const frame = new THREE.Mesh(new THREE.BoxGeometry(2.1, 0.34, 2.7), matBogie);
      frame.position.set(0, 0.52, 0);
      bg.add(frame);
      const wheelGeo = new THREE.CylinderGeometry(0.42, 0.42, 0.14, 10);
      wheelGeo.rotateZ(Math.PI * 0.5);
      for (const wz of [-0.95, 0.95]) {
        const axle = new THREE.Mesh(new THREE.CylinderGeometry(0.08, 0.08, 1.75, 6), matBogie);
        axle.rotation.z = Math.PI * 0.5;
        axle.position.set(0, 0.42, wz);
        const wL = new THREE.Mesh(wheelGeo, matWheel);
        wL.position.set(-0.74, 0.42, wz);
        const wR = new THREE.Mesh(wheelGeo, matWheel);
        wR.position.set(0.74, 0.42, wz);
        bg.add(axle, wL, wR);
      }
      return bg;
    };

    const buildCar = (car: TrainCarSpec, index: number): THREE.Group => {
      const cg = new THREE.Group();
      const W = car.widthM;
      const H = car.heightM;
      const L = car.lengthM;
      const isFront = car.role === 'head_front';
      const isRear = car.role === 'head_rear';
      const noseLen = isFront || isRear ? 3.2 : 0;
      const mainLen = L - noseLen;
      // Offset main box slightly away from nose end (local -Z is front)
      const mainCenterZ = isFront ? noseLen * 0.5 : isRear ? -noseLen * 0.5 : 0;

      // 1. Lower royal-blue Najbrt skirt band (y: 0.55 .. 1.48)
      const lowerBody = new THREE.Mesh(new THREE.BoxGeometry(W, 0.94, mainLen), matBlue);
      lowerBody.position.set(0, 1.02, mainCenterZ);
      cg.add(lowerBody);

      // 2. Bright cyan Najbrt accent stripe (y: 1.48 .. 1.76)
      const cyanStripe = new THREE.Mesh(new THREE.BoxGeometry(W + 0.02, 0.28, mainLen + 0.02), matCyan);
      cyanStripe.position.set(0, 1.62, mainCenterZ);
      cg.add(cyanStripe);

      // 3. Upper light grey-white body (y: 1.76 .. 3.55)
      const upperBody = new THREE.Mesh(new THREE.BoxGeometry(W, 1.8, mainLen), matLight);
      upperBody.position.set(0, 2.66, mainCenterZ);
      cg.add(upperBody);

      // 4. Continuous dark recessed passenger window band along both sides
      const winBand = new THREE.Mesh(new THREE.BoxGeometry(W + 0.04, 0.96, mainLen - 0.8), matWindow);
      winBand.position.set(0, 2.58, mainCenterZ);
      cg.add(winBand);

      const isFox = spec.noseStyle === 'fox';
      const matFoxAccent = new THREE.MeshLambertMaterial({ color: '#f97316', flatShading: true });
      const matExhaust = new THREE.MeshLambertMaterial({ color: '#333a44', flatShading: true });

      // 5. Rounded beveled roof fairing + roof HVAC / diesel radiator pods
      const roof = new THREE.Mesh(new THREE.BoxGeometry(W - 0.34, 0.36, mainLen), matRoof);
      roof.position.set(0, H - 0.22, mainCenterZ);
      cg.add(roof);

      if (isFox) {
        // RegioFox 847: low-profile roof HVAC + Rolls-Royce MTU diesel cooler block & twin exhaust stacks
        const cooler = new THREE.Mesh(new THREE.BoxGeometry(2.05, 0.38, 4.2), matRoof);
        cooler.position.set(0, H + 0.1, mainCenterZ - mainLen * 0.16);
        const grille = new THREE.Mesh(new THREE.BoxGeometry(1.7, 0.06, 3.6), matExhaust);
        grille.position.set(0, H + 0.3, mainCenterZ - mainLen * 0.16);
        const hvac = new THREE.Mesh(new THREE.BoxGeometry(1.8, 0.3, 2.8), matRoof);
        hvac.position.set(0, H + 0.06, mainCenterZ + mainLen * 0.24);
        const pipeL = new THREE.Mesh(new THREE.CylinderGeometry(0.11, 0.13, 0.42, 6), matExhaust);
        pipeL.position.set(-0.52, H + 0.28, mainCenterZ + mainLen * 0.04);
        const pipeR = new THREE.Mesh(new THREE.CylinderGeometry(0.11, 0.13, 0.42, 6), matExhaust);
        pipeR.position.set(0.52, H + 0.28, mainCenterZ + mainLen * 0.04);
        cg.add(cooler, grille, hvac, pipeL, pipeR);
      } else {
        for (const pz of [-mainLen * 0.26, mainLen * 0.26]) {
          const hvac = new THREE.Mesh(new THREE.BoxGeometry(1.85, 0.34, 3.4), matRoof);
          hvac.position.set(0, H + 0.08, mainCenterZ + pz);
          cg.add(hvac);
        }
      }

      // 6. Animated sliding plug doors on both sides of the car
      for (const dz of car.doorPositionsM) {
        for (const side of [-1, 1] as const) {
          const frame = new THREE.Mesh(new THREE.BoxGeometry(0.06, 2.05, 1.56), matWindow);
          frame.position.set(side * (W * 0.5 + 0.01), 1.82, dz);
          cg.add(frame);

          const leftLeaf = new THREE.Mesh(new THREE.BoxGeometry(0.08, 1.98, 0.72), matDoor);
          leftLeaf.position.set(side * (W * 0.5 + 0.04), 1.82, dz - 0.37);
          const rightLeaf = new THREE.Mesh(new THREE.BoxGeometry(0.08, 1.98, 0.72), matDoor);
          rightLeaf.position.set(side * (W * 0.5 + 0.04), 1.82, dz + 0.37);
          cg.add(leftLeaf, rightLeaf);

          this.doors.push({ leftLeaf, rightLeaf, baseZ: dz, side });
        }
      }

      // 7. Aerodynamic Cab Nose (Škoda RegioPanter vs PESA RegioFox 847 tapered shark-nose)
      if (isFront || isRear) {
        const dirSign = isFront ? -1 : 1; // -1 means nose points toward -Z
        const noseBaseZ = dirSign * (L * 0.5 - noseLen);
        const noseGroup = new THREE.Group();
        noseGroup.position.set(0, 0, noseBaseZ);
        if (isRear) noseGroup.rotation.y = Math.PI; // Flip identically for rear cab!

        const lightMat = isFront ? this.frontLightMat : this.rearLightMat;

        if (isFox) {
          // PESA Link II / ČD 847 RegioFox: aggressively raked tapered shark-nose with dark visor mask & fox-orange flash
          const skirt = new THREE.Mesh(new THREE.BoxGeometry(W - 0.16, 0.42, noseLen * 0.96), matBogie);
          skirt.position.set(0, 0.66, -noseLen * 0.48);
          const noseLower = new THREE.Mesh(new THREE.BoxGeometry(W - 0.22, 0.88, noseLen * 0.94), matBlue);
          noseLower.position.set(0, 1.24, -noseLen * 0.46);
          const noseTip = new THREE.Mesh(new THREE.BoxGeometry(W - 0.62, 0.78, noseLen * 0.42), matBlue);
          noseTip.position.set(0, 1.24, -noseLen * 0.94);
          const coupler = new THREE.Mesh(new THREE.BoxGeometry(0.46, 0.32, 0.85), matBogie);
          coupler.position.set(0, 0.86, -noseLen - 0.28);

          // Signature sweeping cyan + subtle fox-orange side cheek flash
          const noseCyan = new THREE.Mesh(new THREE.BoxGeometry(W - 0.14, 0.24, noseLen * 0.82), matCyan);
          noseCyan.position.set(0, 1.72, -noseLen * 0.42);
          const foxFlash = new THREE.Mesh(new THREE.BoxGeometry(W - 0.08, 0.11, noseLen * 0.68), matFoxAccent);
          foxFlash.position.set(0, 1.88, -noseLen * 0.35);

          // Tapered upper cab + sweeping black PESA visor mask & sharply raked windshield
          const cabCore = new THREE.Mesh(new THREE.BoxGeometry(W - 0.24, 1.56, noseLen * 0.54), matLight);
          cabCore.position.set(0, 2.58, -noseLen * 0.27);
          const visorMask = new THREE.Mesh(new THREE.BoxGeometry(W - 0.34, 1.65, 0.26), matWindow);
          visorMask.position.set(0, 2.48, -noseLen * 0.78);
          visorMask.rotation.x = -0.46;
          const cabRoof = new THREE.Mesh(new THREE.BoxGeometry(W - 0.5, 0.34, noseLen * 0.56), matRoof);
          cabRoof.position.set(0, H - 0.22, -noseLen * 0.28);

          // Destination LED strip + angled chevron LED headlights
          const destBar = new THREE.Mesh(new THREE.BoxGeometry(1.38, 0.19, 0.08), matDisplay);
          destBar.position.set(0, 3.24, -noseLen * 0.62);
          destBar.rotation.x = -0.44;

          const lampGeo = new THREE.BoxGeometry(0.42, 0.14, 0.14);
          const hlL = new THREE.Mesh(lampGeo, lightMat);
          hlL.position.set(-0.84, 1.56, -noseLen * 1.02);
          hlL.rotation.z = -0.22;
          const hlR = new THREE.Mesh(lampGeo, lightMat);
          hlR.position.set(0.84, 1.56, -noseLen * 1.02);
          hlR.rotation.z = 0.22;
          const hlTop = new THREE.Mesh(new THREE.BoxGeometry(0.28, 0.14, 0.1), lightMat);
          hlTop.position.set(0, 3.52, -noseLen * 0.52);

          noseGroup.add(
            skirt,
            noseLower,
            noseTip,
            coupler,
            noseCyan,
            foxFlash,
            cabCore,
            visorMask,
            cabRoof,
            destBar,
            hlL,
            hlR,
            hlTop,
          );
        } else {
          // Škoda RegioPanter beveled cab nose
          const noseLower = new THREE.Mesh(new THREE.BoxGeometry(W - 0.14, 1.05, noseLen * 0.92), matBlue);
          noseLower.position.set(0, 1.08, -noseLen * 0.45);
          const coupler = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.35, 0.9), matBogie);
          coupler.position.set(0, 0.88, -noseLen - 0.2);

          const noseCyan = new THREE.Mesh(new THREE.BoxGeometry(W - 0.1, 0.28, noseLen * 0.86), matCyan);
          noseCyan.position.set(0, 1.66, -noseLen * 0.42);

          const cabCore = new THREE.Mesh(new THREE.BoxGeometry(W - 0.16, 1.68, noseLen * 0.62), matLight);
          cabCore.position.set(0, 2.6, -noseLen * 0.31);

          const windshield = new THREE.Mesh(new THREE.BoxGeometry(W - 0.32, 1.35, 0.22), matWindow);
          windshield.position.set(0, 2.7, -noseLen * 0.72);
          windshield.rotation.x = -0.34;

          const cabRoof = new THREE.Mesh(new THREE.BoxGeometry(W - 0.42, 0.36, noseLen * 0.64), matRoof);
          cabRoof.position.set(0, H - 0.22, -noseLen * 0.32);

          const destBar = new THREE.Mesh(new THREE.BoxGeometry(1.45, 0.2, 0.08), matDisplay);
          destBar.position.set(0, 3.36, -noseLen * 0.64);
          destBar.rotation.x = -0.32;

          const lampGeo = new THREE.BoxGeometry(0.38, 0.18, 0.12);
          const hlL = new THREE.Mesh(lampGeo, lightMat);
          hlL.position.set(-0.92, 1.48, -noseLen * 0.91);
          const hlR = new THREE.Mesh(lampGeo, lightMat);
          hlR.position.set(0.92, 1.48, -noseLen * 0.91);
          const hlTop = new THREE.Mesh(new THREE.BoxGeometry(0.26, 0.16, 0.1), lightMat);
          hlTop.position.set(0, 3.6, -noseLen * 0.56);

          noseGroup.add(noseLower, coupler, noseCyan, cabCore, windshield, cabRoof, destBar, hlL, hlR, hlTop);
        }

        cg.add(noseGroup);
      }

      // 8. Articulated gangway bellows (mezivozový měch) on inner ends
      if (index < spec.cars.length - 1) {
        const bellow = new THREE.Mesh(new THREE.BoxGeometry(2.35, 2.95, 0.85), matBellow);
        bellow.position.set(0, 2.15, L * 0.5 + 0.32);
        cg.add(bellow);
      }

      // 9. Animated single-arm pantograph on roof (only for electric units with hasPantograph)
      if (car.hasPantograph) {
        const pantoBaseZ = isFront ? L * 0.22 : -L * 0.22;
        const pGroup = new THREE.Group();
        pGroup.position.set(0, H + 0.05, pantoBaseZ);

        const baseFrame = new THREE.Mesh(new THREE.BoxGeometry(1.25, 0.14, 1.5), matBogie);
        pGroup.add(baseFrame);

        const lowerArm = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.08, 1.85), matPanto);
        lowerArm.position.set(0, 0.45, 0);
        const upperArm = new THREE.Mesh(new THREE.BoxGeometry(0.07, 0.07, 1.85), matPanto);
        upperArm.position.set(0, 1.15, 0);

        const collectorHead = new THREE.Group();
        const strip1 = new THREE.Mesh(new THREE.BoxGeometry(1.65, 0.06, 0.08), matRoof);
        strip1.position.set(0, 0, -0.14);
        const strip2 = new THREE.Mesh(new THREE.BoxGeometry(1.65, 0.06, 0.08), matRoof);
        strip2.position.set(0, 0, 0.14);
        collectorHead.add(strip1, strip2);
        collectorHead.position.set(0, 1.5, 0);

        pGroup.add(lowerArm, upperArm, collectorHead);
        cg.add(pGroup);
        this.pantographs.push({ lowerArm, upperArm, collectorHead });
      }

      return cg;
    };

    for (let i = 0; i < spec.cars.length; i++) {
      const cg = buildCar(spec.cars[i], i);
      const fb = makeBogie();
      const rb = makeBogie();
      this.carGroups.push(cg);
      this.frontBogies.push(fb);
      this.rearBogies.push(rb);
      this.group.add(cg, fb, rb);
    }

    // Dual-beam locomotive headlight rig (illuminates outdoor rails, embankments, masts & tunnels!)
    const frontCar = spec.cars[0];
    const noseTipZ = -(frontCar.lengthM * 0.5 + 0.25);

    // Long-range main headlight beam (low decay = 0.28 so it illuminates track & scenery up to 340 m outdoors!)
    this.headlightSpot = new THREE.SpotLight('#fff6de', 0, 360, Math.PI * 0.2, 0.55, 0.28);
    this.headlightSpot.position.set(0, 1.85, noseTipZ);

    // Wide close-range fill light for near sleepers, platforms & tunnel walls
    this.headlightFill = new THREE.SpotLight('#fff3d4', 0, 95, Math.PI * 0.34, 0.65, 0.55);
    this.headlightFill.position.set(0, 1.65, noseTipZ);

    this.headlightTarget = new THREE.Object3D();
    this.headlightTarget.position.set(0, 0.3, noseTipZ - 85);
    this.headlightSpot.target = this.headlightTarget;
    this.headlightFill.target = this.headlightTarget;

    // Subtle additive translucent low-poly beam cones (adds crisp visual feedback outdoors & at dusk/night/fog)
    this.beamConesGroup = new THREE.Group();
    this.beamConeMat = new THREE.MeshBasicMaterial({
      color: '#fff6d6',
      transparent: true,
      opacity: 0,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
    });
    const coneLen = 46;
    const coneGeo = new THREE.ConeGeometry(4.2, coneLen, 10, 1, true);
    coneGeo.rotateX(Math.PI * 0.5);
    coneGeo.translate(0, 0, -coneLen * 0.5);
    for (const bx of [-0.9, 0.9]) {
      const cone = new THREE.Mesh(coneGeo, this.beamConeMat);
      cone.position.set(bx, 1.48, noseTipZ);
      cone.rotation.x = -0.025;
      this.beamConesGroup.add(cone);
    }

    this.carGroups[0].add(this.headlightSpot, this.headlightFill, this.headlightTarget, this.beamConesGroup);

    // Subtle first-person Cab Interior Frame (windshield pillars, desk top, rain wiper)
    this.cabFrameGroup = new THREE.Group();
    const pillarMat = new THREE.MeshLambertMaterial({ color: '#1b222c', flatShading: true });
    const deskMat = new THREE.MeshLambertMaterial({ color: '#27313d', flatShading: true });
    const cabZ = -(frontCar.lengthM * 0.5 - 1.35);

    const pillarL = new THREE.Mesh(new THREE.BoxGeometry(0.11, 1.45, 0.14), pillarMat);
    pillarL.position.set(-1.12, 2.95, cabZ);
    pillarL.rotation.x = -0.32;
    const pillarR = new THREE.Mesh(new THREE.BoxGeometry(0.11, 1.45, 0.14), pillarMat);
    pillarR.position.set(1.12, 2.95, cabZ);
    pillarR.rotation.x = -0.32;
    const header = new THREE.Mesh(new THREE.BoxGeometry(2.38, 0.26, 0.28), pillarMat);
    header.position.set(0, 3.55, cabZ + 0.22);
    const deskTop = new THREE.Mesh(new THREE.BoxGeometry(2.34, 0.26, 0.72), deskMat);
    deskTop.position.set(0, 2.18, cabZ + 0.1);

    // Animated windshield wiper
    this.wiperPivot = new THREE.Group();
    this.wiperPivot.position.set(0, 2.34, cabZ - 0.08);
    const wiperBlade = new THREE.Mesh(new THREE.BoxGeometry(0.035, 0.88, 0.03), pillarMat);
    wiperBlade.position.set(0, 0.44, 0);
    this.wiperPivot.add(wiperBlade);
    this.wiperPivot.rotation.x = -0.32;

    this.cabFrameGroup.add(pillarL, pillarR, header, deskTop, this.wiperPivot);
    this.carGroups[0].add(this.cabFrameGroup);
  }

  setCabViewMode(isCabView: boolean): void {
    for (let i = 0; i < this.carGroups[0].children.length; i++) {
      const ch = this.carGroups[0].children[i];
      if (
        ch === this.cabFrameGroup ||
        ch === this.headlightSpot ||
        ch === this.headlightFill ||
        ch === this.headlightTarget ||
        ch === this.beamConesGroup
      ) {
        continue;
      }
      ch.visible = !isCabView;
    }
    this.cabFrameGroup.visible = isCabView;
  }

  update(
    poses: CarPose[],
    doorOpenFrac: number,
    pantographFrac: number,
    headlights: 0 | 1 | 2,
    darknessFactor: number,
    inTunnel: boolean,
    rainIntensity: number,
    dt: number,
  ): void {
    // 1. Sync every car & bogie to physics poses
    for (let i = 0; i < poses.length && i < this.carGroups.length; i++) {
      const p = poses[i];
      this.carGroups[i].position.copy(p.position);
      this.carGroups[i].quaternion.copy(p.quaternion);

      this.frontBogies[i].position.copy(p.frontBogiePos);
      this.frontBogies[i].quaternion.copy(p.frontBogieQuat);
      this.rearBogies[i].position.copy(p.rearBogiePos);
      this.rearBogies[i].quaternion.copy(p.rearBogieQuat);
    }

    // 2. Animate sliding doors
    const slideM = doorOpenFrac * 0.62;
    const popOutM = Math.min(1, doorOpenFrac * 3) * 0.06;
    const halfW = this.spec.cars[0].widthM * 0.5;
    for (let i = 0; i < this.doors.length; i++) {
      const d = this.doors[i];
      const x = d.side * (halfW + 0.04 + popOutM);
      d.leftLeaf.position.set(x, 1.82, d.baseZ - 0.37 - slideM);
      d.rightLeaf.position.set(x, 1.82, d.baseZ + 0.37 + slideM);
    }

    // 3. Animate pantographs (0 = folded at roof ~4.25m, 1 = touching 5.5m overhead wire)
    const liftH = 0.22 + pantographFrac * 1.28;
    const armTilt = 0.12 + pantographFrac * 0.56;
    for (let i = 0; i < this.pantographs.length; i++) {
      const p = this.pantographs[i];
      p.lowerArm.position.y = liftH * 0.28;
      p.lowerArm.rotation.x = armTilt;
      p.upperArm.position.y = liftH * 0.72;
      p.upperArm.rotation.x = -armTilt;
      p.collectorHead.position.y = liftH;
    }

    // 4. Headlights: active BOTH outdoors (daylight/dusk/night/rain) AND inside tunnels!
    this.frontLightMat.color.set(headlights === 0 ? '#5b6470' : headlights === 2 ? '#ffffff' : '#fff3c4');
    this.rearLightMat.color.set(headlights === 0 ? '#4d2828' : '#ff2424');

    if (headlights === 0) {
      this.headlightSpot.intensity = 0;
      this.headlightFill.intensity = 0;
      this.beamConesGroup.visible = false;
    } else {
      const isHigh = headlights === 2;
      const effDark = inTunnel ? 1.0 : darknessFactor;
      // Low beam: medium reach & softer beam; High beam: long-range 360 m throw!
      this.headlightSpot.distance = isHigh ? 360 : 185;
      this.headlightSpot.angle = isHigh ? Math.PI * 0.22 : Math.PI * 0.16;
      const mainBase = isHigh ? 24 : 11;
      const mainNightBoost = isHigh ? 32 : 16;
      const fillBase = isHigh ? 14 : 7;
      const fillNightBoost = isHigh ? 18 : 10;

      // In tunnels walls are close (~5 m), keep intensity balanced so tunnel interior looks crisp
      const tunnelDamp = inTunnel ? 0.65 : 1.0;
      this.headlightSpot.intensity = (mainBase + mainNightBoost * effDark) * tunnelDamp;
      this.headlightFill.intensity = (fillBase + fillNightBoost * effDark) * tunnelDamp;

      // Translucent volumetric beam cones visible in dusk, night, rain, or tunnel
      const coneAlpha = Math.max(0, (effDark * 0.75 + rainIntensity * 0.35 - 0.12)) * (isHigh ? 0.13 : 0.065);
      this.beamConesGroup.visible = coneAlpha > 0.008;
      if (this.beamConesGroup.visible) {
        this.beamConeMat.opacity = Math.min(0.16, coneAlpha);
        this.beamConesGroup.scale.set(isHigh ? 1.15 : 0.85, isHigh ? 1.15 : 0.85, isHigh ? 1.35 : 0.8);
      }
    }

    // 5. Windshield wiper sweep when raining; parked flat along bottom edge when dry
    if (rainIntensity > 0.12) {
      this.wiperPivot.visible = true;
      this.wiperPhase += dt * (2.6 + rainIntensity * 2.8);
      this.wiperPivot.rotation.z = Math.sin(this.wiperPhase) * 0.72;
    } else {
      this.wiperPivot.rotation.z += (-1.52 - this.wiperPivot.rotation.z) * Math.min(1, dt * 8);
      this.wiperPivot.visible = Math.abs(this.wiperPivot.rotation.z + 1.52) > 0.04;
    }
  }
}
