import * as THREE from 'three';
import type { TrackSpline, TrackSample } from '../rail/trackSpline';
import type { SignalAspect } from '../rail/timetable';
import type { TrainSpec } from '../trains/types';

export interface TrainControlInputs {
  /** Discrete master controller notch: -4..-1 = brake, 0 = hold current speed, +1..+4 = traction */
  notch: number;
  /** Target speed (km/h) locked when entering notch 0 (speed hold) */
  holdSpeedKmh: number;
  /** Normalized lever value [-1..+1] derived from notch / 4 */
  lever: number;
  /** Reverser: 1 = forward (service direction), 0 = neutral, -1 = reverse */
  reverser: -1 | 0 | 1;
  /** Emergency brake active */
  emergencyBrake: boolean;
  /** Doors commanded open */
  doorsOpen: boolean;
  /** Pantograph commanded up */
  pantographUp: boolean;
  /** Headlights: 0 = off, 1 = low beam, 2 = high beam */
  headlights: 0 | 1 | 2;
  /** Horn currently pressed */
  horn: boolean;
  /** ARR (cruise control) enabled */
  arrEnabled: boolean;
  /** ARR target speed (km/h) */
  arrTargetKmh: number;
}

export interface CarPose {
  position: THREE.Vector3;
  quaternion: THREE.Quaternion;
  frontBogiePos: THREE.Vector3;
  rearBogiePos: THREE.Vector3;
  frontBogieQuat: THREE.Quaternion;
  rearBogieQuat: THREE.Quaternion;
}

export interface TrainTelemetry {
  s: number;
  km: number;
  speedMps: number;
  speedKmh: number;
  maxLineSpeedKmh: number;
  overspeed: boolean;
  gradePermille: number;
  tractiveEffortKn: number;
  brakeForceKn: number;
  /** Signed effort fraction for gauge (-1 full brake .. +1 full traction) */
  effortFrac: number;
  brakePipeBar: number;
  brakeCylBar: number;
  lineVoltageKv: number;
  propulsion: 'electric' | 'diesel';
  engineRpm: number;
  linePowered: boolean;
  wheelSlip: boolean;
  doorOpenFrac: number;
  pantographFrac: number;
  spadTripped: boolean;
  spadMessage: string;
  atBufferStop: boolean;
  inTunnel: boolean;
  onBridge: boolean;
  headingDeg: number;
  x: number;
  y: number;
  z: number;
  /** Distance traveled since start (m) for wheel/rail audio & odometer */
  odometerM: number;
}

const GRAVITY = 9.81;

export class TrainPhysics {
  spec: TrainSpec;
  readonly spline: TrackSpline;

  /** Arc-length of the train CENTER along route (m) */
  s = 200;
  /** Service direction along spline (+1 = Praha->Beroun/Řepy, -1 = return) */
  serviceDir: 1 | -1 = 1;
  /** Active track index (0 on single-track, 0/1 on double-track) */
  trackIndex: 0 | 1 = 0;

  /** Signed velocity along `serviceDir` (m/s, positive = moving in service direction) */
  speedMps = 0;
  odometerM = 0;

  // Dynamic subsystem states
  brakePipeBar = 5.0;
  brakeCylBar = 1.6;
  doorOpenFrac = 1.0;
  pantographFrac = 1.0;
  engineRpm = 750;
  wheelSlip = false;
  spadTripped = false;
  spadMessage = '';
  atBufferStop = false;

  // Last computed forces for telemetry
  tractiveEffortN = 0;
  brakeForceN = 0;
  lastSample: TrackSample;

  readonly carPoses: CarPose[] = [];
  readonly velocityWorld = new THREE.Vector3();

  private readonly tmpFwd = new THREE.Vector3();
  private readonly tmpUp = new THREE.Vector3();
  private readonly tmpRight = new THREE.Vector3();
  private readonly tmpMat = new THREE.Matrix4();
  private readonly tmpCantQ = new THREE.Quaternion();
  private prevFrontS = 0;
  private simTime = 0;

  constructor(spec: TrainSpec, spline: TrackSpline) {
    this.spec = spec;
    this.spline = spline;
    this.lastSample = spline.sample(this.s, spline.laneOffset(this.trackIndex, this.s));
    this.allocateCarPoses();
  }

  private allocateCarPoses(): void {
    this.carPoses.length = 0;
    for (let i = 0; i < this.spec.cars.length; i++) {
      this.carPoses.push({
        position: new THREE.Vector3(),
        quaternion: new THREE.Quaternion(),
        frontBogiePos: new THREE.Vector3(),
        rearBogiePos: new THREE.Vector3(),
        frontBogieQuat: new THREE.Quaternion(),
        rearBogieQuat: new THREE.Quaternion(),
      });
    }
  }

  setTrainSpec(spec: TrainSpec): void {
    this.spec = spec;
    this.allocateCarPoses();
    this.updateCarPoses();
  }

  reset(s: number, dir: 1 | -1, trackIndex: 0 | 1, doorsOpen = true): void {
    const margin = this.spec.totalLengthM * 0.5 + 12;
    this.s = Math.max(margin, Math.min(this.spline.lengthM - margin, s));
    this.serviceDir = dir;
    this.trackIndex = trackIndex;
    this.speedMps = 0;
    this.odometerM = 0;
    this.brakePipeBar = 4.4;
    this.brakeCylBar = 1.8;
    this.doorOpenFrac = doorsOpen ? 1 : 0;
    this.pantographFrac = 1;
    this.wheelSlip = false;
    this.spadTripped = false;
    this.spadMessage = '';
    this.atBufferStop = false;
    this.tractiveEffortN = 0;
    this.brakeForceN = 0;
    this.prevFrontS = this.getFrontNoseS();
    this.lastSample = this.spline.sample(this.s, this.spline.laneOffset(this.trackIndex, this.s));
    this.updateCarPoses();
  }

  getFrontNoseS(): number {
    return this.s + this.serviceDir * (this.spec.totalLengthM * 0.5);
  }

  /** Clear SPAD emergency latch once train has come to a complete standstill */
  clearSpadIfStopped(): void {
    if (this.spadTripped && Math.abs(this.speedMps) < 0.1) {
      this.spadTripped = false;
      this.spadMessage = '';
    }
  }

  step(
    dt: number,
    inputs: TrainControlInputs,
    rainIntensity: number,
    signalLookup: (signalId: string) => SignalAspect,
  ): void {
    this.simTime += dt;
    const sp = this.spec;
    const latOff = this.spline.laneOffset(this.trackIndex, this.s);
    const sample = this.spline.sample(this.s, latOff);
    this.lastSample = sample;

    // 1. Animate doors & pantograph (doors only open when nearly stationary)
    const allowDoors = Math.abs(this.speedMps) < 0.35;
    const doorTarget = inputs.doorsOpen && allowDoors ? 1 : 0;
    const doorRate = 1 / 2.2;
    if (this.doorOpenFrac < doorTarget) this.doorOpenFrac = Math.min(1, this.doorOpenFrac + dt * doorRate);
    else if (this.doorOpenFrac > doorTarget) this.doorOpenFrac = Math.max(0, this.doorOpenFrac - dt * doorRate);

    const isDiesel = sp.propulsion === 'diesel';
    const pantoTarget = isDiesel ? 0 : inputs.pantographUp ? 1 : 0;
    const pantoRate = 1 / 2.5;
    if (this.pantographFrac < pantoTarget) this.pantographFrac = Math.min(1, this.pantographFrac + dt * pantoRate);
    else if (this.pantographFrac > pantoTarget) this.pantographFrac = Math.max(0, this.pantographFrac - dt * pantoRate);

    const linePowered = isDiesel || (this.spline.isElectrifiedAt(this.s) && this.pantographFrac > 0.92);
    const doorsInterlock = this.doorOpenFrac > 0.02;

    // 2. Determine commanded traction & brake (discrete notches -4..+4, notch 0 = hold current speed!)
    let cmdTraction = 0; // 0..1
    let cmdBrake = 0;    // 0..1

    const emergency = inputs.emergencyBrake || this.spadTripped;
    const speedHoldActive =
      !emergency &&
      inputs.reverser !== 0 &&
      !doorsInterlock &&
      linePowered &&
      (inputs.arrEnabled || (inputs.notch === 0 && inputs.holdSpeedKmh >= 1.5));

    if (emergency) {
      cmdBrake = 1.0;
    } else if (speedHoldActive) {
      const targetKmh = inputs.arrEnabled ? inputs.arrTargetKmh : inputs.holdSpeedKmh;
      const targetMps = Math.min(targetKmh, sp.maxSpeedKmh) / 3.6;
      const signedTarget = targetMps * inputs.reverser;
      const err = signedTarget - this.speedMps;
      // Smooth PI-like proportional speed hold (gentle traction uphill, gentle EDB/retarder downhill)
      if (err > 0.08) {
        cmdTraction = Math.min(0.85, err * 0.45);
      } else if (err < -0.12) {
        cmdBrake = Math.min(0.75, -err * 0.40);
      }
    } else {
      if (inputs.notch > 0) cmdTraction = Math.min(1, inputs.notch / 4);
      else if (inputs.notch < 0) cmdBrake = Math.min(1, -inputs.notch / 4);
    }

    // Interlocks: no traction if doors open, reverser neutral, or electric unit unpowered
    if (doorsInterlock || inputs.reverser === 0 || !linePowered) {
      cmdTraction = 0;
    }
    // Holding brake when standing still with doors open, notch 0 at rest, or zero traction
    const holdingBrake = Math.abs(this.speedMps) < 0.08 && cmdTraction < 0.02;

    // Simulate MTU diesel engine RPM (750 idle .. 2100 full load) for RegioFox 847
    if (isDiesel) {
      const speedFrac = Math.min(1, Math.abs(this.speedMps) / (sp.maxSpeedKmh / 3.6));
      const targetRpm = 750 + cmdTraction * 1180 + speedFrac * 240;
      this.engineRpm += (targetRpm - this.engineRpm) * Math.min(1, dt * 2.8);
    } else {
      this.engineRpm = 0;
    }

    // 3. Pneumatic brake pipe & cylinder dynamics (realistic ~1.8s lag)
    const targetPipe = emergency ? 0.0 : holdingBrake ? 4.4 : 5.0 - cmdBrake * 1.5;
    const targetCyl = emergency ? 3.8 : holdingBrake ? 1.8 : cmdBrake * 3.4;
    const pipeRate = targetPipe < this.brakePipeBar ? 1.8 : 1.15;
    const cylRate = targetCyl > this.brakeCylBar ? 2.4 : 1.8;
    this.brakePipeBar += (targetPipe - this.brakePipeBar) * Math.min(1, dt * pipeRate);
    this.brakeCylBar += (targetCyl - this.brakeCylBar) * Math.min(1, dt * cylRate);

    // 4. Tractive force (hyperbolic curve + rain adhesion limit)
    const absV = Math.abs(this.speedMps);
    const maxV = sp.maxSpeedKmh / 3.6;
    let rawTrac = 0;
    if (cmdTraction > 0 && absV < maxV + 0.5) {
      const speedClamp = Math.max(0.5, absV);
      const maxAtV = Math.min(sp.maxTractiveForceN, sp.maxPowerW / speedClamp);
      const gov = absV > maxV - 1.5 ? Math.max(0, (maxV + 0.3 - absV) / 1.8) : 1;
      rawTrac = maxAtV * cmdTraction * gov;
    }

    // Rail-wheel adhesion coefficient: dry ~0.30, heavy rain ~0.16
    const mu = 0.30 - rainIntensity * 0.14;
    const adhesionLimitN = mu * sp.massKg * sp.drivenMassFraction * GRAVITY;
    this.wheelSlip = rawTrac > adhesionLimitN * 0.98 && absV > 0.2;
    const effTracN = this.wheelSlip ? adhesionLimitN * 0.86 : Math.min(rawTrac, adhesionLimitN);
    this.tractiveEffortN = effTracN * inputs.reverser;

    // 5. Braking force (blended EDB / hydrodynamic retarder + pneumatic friction brake)
    let brakeMagN = 0;
    if (emergency) {
      brakeMagN = sp.emergencyBrakeN * (0.45 + 0.55 * Math.min(1, this.brakeCylBar / 3.5));
    } else if (holdingBrake) {
      brakeMagN = sp.maxPneumaticBrakeN * 0.45;
    } else if (cmdBrake > 0.005) {
      const edbFade = linePowered ? Math.min(1, absV / 2.2) : 0;
      const edbN = sp.maxEdbForceN * cmdBrake * edbFade;
      const pneuBlend = Math.max(0, cmdBrake - (linePowered ? 0.35 * edbFade : 0)) / (linePowered ? 0.65 : 1.0);
      const pneuN = sp.maxPneumaticBrakeN * Math.min(1, this.brakeCylBar / 3.4) * Math.max(pneuBlend, 1 - edbFade);
      brakeMagN = Math.min(sp.maxPneumaticBrakeN * 1.15, edbN + pneuN);
    }
    this.brakeForceN = brakeMagN;

    // 6. Resistive forces (Davis rolling + aero, curve resistance, and exact track grade!)
    const davisN = sp.davisA + sp.davisB * absV + sp.davisC * absV * absV;
    const radiusM = Math.abs(sample.curvature) > 1e-5 ? 1 / Math.abs(sample.curvature) : 99999;
    const curveN = radiusM < 1500 ? sp.massKg * GRAVITY * (0.65 / Math.max(120, radiusM)) : 0;

    // Signed grade along serviceDir (positive = uphill)
    const gradeAlongDir = sample.grade * this.serviceDir;
    const gradeForceN = -sp.massKg * GRAVITY * gradeAlongDir;

    // Net force integration
    const mEff = sp.massKg * (1 + sp.rotationalFactor);
    let netForceN = this.tractiveEffortN + gradeForceN;

    if (absV > 0.03) {
      const signV = Math.sign(this.speedMps);
      const resistTotal = davisN + curveN + brakeMagN;
      netForceN -= signV * resistTotal;
      const nextV = this.speedMps + (netForceN / mEff) * dt;
      // Prevent braking/resistance from reversing train through zero
      if (Math.sign(nextV) !== signV && Math.abs(this.tractiveEffortN) < brakeMagN + davisN) {
        this.speedMps = 0;
      } else {
        this.speedMps = nextV;
      }
    } else {
      // Static breakaway check
      const breakaway = Math.max(0, Math.abs(netForceN) - (davisN * 1.3 + brakeMagN));
      if (breakaway > 10 && !holdingBrake) {
        this.speedMps += (Math.sign(netForceN) * breakaway / mEff) * dt;
      } else {
        this.speedMps = 0;
      }
    }

    // Advance arc-length s
    const ds = this.speedMps * dt;
    this.s += ds * this.serviceDir;
    this.odometerM += Math.abs(ds);

    // Buffer stop clamp at Praha hl.n. & Beroun ends
    const margin = sp.totalLengthM * 0.5 + 8;
    this.atBufferStop = false;
    if (this.s < margin) {
      this.s = margin;
      if (this.speedMps * this.serviceDir < 0) this.speedMps = 0;
      this.atBufferStop = true;
    } else if (this.s > this.spline.lengthM - margin) {
      this.s = this.spline.lengthM - margin;
      if (this.speedMps * this.serviceDir > 0) this.speedMps = 0;
      this.atBufferStop = true;
    }

    // 7. SPAD (Signal Passed At Danger) check on active track
    const currFrontS = this.getFrontNoseS();
    if (!this.spadTripped && this.speedMps > 0.5) {
      for (const sig of this.spline.route.signals) {
        if (sig.dir !== this.serviceDir || sig.trackIndex !== this.trackIndex) continue;
        if (sig.kind !== 'departure') continue;
        const crossed =
          this.serviceDir === 1
            ? this.prevFrontS < sig.s && currFrontS >= sig.s
            : this.prevFrontS > sig.s && currFrontS <= sig.s;
        if (crossed && signalLookup(sig.id) === 'red') {
          this.spadTripped = true;
          this.spadMessage = `Projetí návěstidla ${sig.id} v poloze STŮJ! Zásah rychlobrzdy.`;
          break;
        }
      }
    }
    this.prevFrontS = currFrontS;

    // World velocity vector (for weather rain streaks)
    const worldSpeed = this.speedMps * this.serviceDir;
    this.velocityWorld.set(sample.tx * worldSpeed, sample.ty * worldSpeed, sample.tz * worldSpeed);

    // 8. Update articulated multi-car bogie poses
    this.updateCarPoses();
  }

  private updateCarPoses(): void {
    const cars = this.spec.cars;
    const gapM = 0.65; // inter-car gangway gap
    let totalLen = 0;
    for (let i = 0; i < cars.length; i++) totalLen += cars[i].lengthM + (i > 0 ? gapM : 0);

    let cursorFromFront = 0;

    for (let i = 0; i < cars.length; i++) {
      const car = cars[i];
      const carCenterOffsetFromConsistCenter = totalLen * 0.5 - (cursorFromFront + car.lengthM * 0.5);
      cursorFromFront += car.lengthM + gapM;

      const carS = this.s + this.serviceDir * carCenterOffsetFromConsistCenter;
      const frontBogieS = carS + this.serviceDir * car.bogieOffsetM;
      const rearBogieS = carS - this.serviceDir * car.bogieOffsetM;

      const smpFront = this.spline.sample(frontBogieS, this.spline.laneOffset(this.trackIndex, frontBogieS));
      const smpRear = this.spline.sample(rearBogieS, this.spline.laneOffset(this.trackIndex, rearBogieS));
      const smpMid = this.spline.sample(carS, this.spline.laneOffset(this.trackIndex, carS));

      const pose = this.carPoses[i];
      pose.frontBogiePos.set(smpFront.x, smpFront.y, smpFront.z);
      pose.rearBogiePos.set(smpRear.x, smpRear.y, smpRear.z);
      pose.position.copy(pose.frontBogiePos).add(pose.rearBogiePos).multiplyScalar(0.5);

      // Forward direction from rear bogie toward front bogie (Three.js -Z is local forward)
      this.tmpFwd.subVectors(pose.frontBogiePos, pose.rearBogiePos).normalize();
      this.tmpUp.set(0, 1, 0);
      this.tmpRight.crossVectors(this.tmpFwd, this.tmpUp).normalize();
      this.tmpUp.crossVectors(this.tmpRight, this.tmpFwd).normalize();

      // Basis matrix where local -Z = forward, +X = right, +Y = up
      this.tmpMat.makeBasis(this.tmpRight, this.tmpUp, this.tmpFwd.clone().negate());
      pose.quaternion.setFromRotationMatrix(this.tmpMat);

      // Apply subtle track cant (superelevation) + soft speed-dependent lateral sway
      const cant = smpMid.cantRad * this.serviceDir;
      const sway = Math.sin(this.simTime * 3.1 + i * 1.4) * Math.min(0.005, Math.abs(this.speedMps) * 0.00018);
      this.tmpCantQ.setFromAxisAngle(new THREE.Vector3(0, 0, -1), cant + sway);
      pose.quaternion.multiply(this.tmpCantQ);

      // Orient bogies directly to local rail tangents
      this.orientBogie(smpFront, pose.frontBogieQuat);
      this.orientBogie(smpRear, pose.rearBogieQuat);
    }
  }

  private orientBogie(smp: TrackSample, outQuat: THREE.Quaternion): void {
    this.tmpFwd.set(smp.tx * this.serviceDir, smp.ty * this.serviceDir, smp.tz * this.serviceDir).normalize();
    this.tmpUp.set(0, 1, 0);
    this.tmpRight.crossVectors(this.tmpFwd, this.tmpUp).normalize();
    this.tmpUp.crossVectors(this.tmpRight, this.tmpFwd).normalize();
    this.tmpMat.makeBasis(this.tmpRight, this.tmpUp, this.tmpFwd.clone().negate());
    outQuat.setFromRotationMatrix(this.tmpMat);
  }

  /** Compute driver's cab camera world position & quaternion (front car nose) */
  getCabEyePose(outPos: THREE.Vector3, outQuat: THREE.Quaternion): void {
    const frontCar = this.spec.cars[0];
    const pose = this.carPoses[0];
    // Driver sits ~1.5 m behind the very tip of the nose, at cabEyeHeightM above rail
    const localEye = new THREE.Vector3(0, this.spec.cabEyeHeightM, -(frontCar.lengthM * 0.5 - 2.1));
    // Subtle realistic rail vibration proportional to speed
    const vibAmp = Math.min(0.012, Math.abs(this.speedMps) * 0.00032);
    localEye.y += Math.sin(this.simTime * 19.5) * vibAmp;
    localEye.x += Math.cos(this.simTime * 11.3) * vibAmp * 0.6;

    outPos.copy(localEye).applyQuaternion(pose.quaternion).add(pose.position);
    outQuat.copy(pose.quaternion);
  }

  getTelemetry(): TrainTelemetry {
    const smp = this.lastSample;
    const speedKmh = Math.abs(this.speedMps) * 3.6;
    const maxLineSpeedKmh = Math.min(this.spec.maxSpeedKmh, smp.maxSpeedKmh);
    const gradePermille = smp.grade * this.serviceDir * 1000;
    const isDiesel = this.spec.propulsion === 'diesel';
    const catenaryHere = this.spline.isElectrifiedAt(this.s);
    const linePowered = isDiesel || (catenaryHere && this.pantographFrac > 0.92);
    const lineVoltageKv = !isDiesel && catenaryHere && this.pantographFrac > 0.92 ? this.spec.lineVoltageKv : 0;

    let effortFrac = 0;
    if (this.tractiveEffortN !== 0) {
      effortFrac = Math.min(1, Math.abs(this.tractiveEffortN) / this.spec.maxTractiveForceN);
    } else if (this.brakeForceN > 100) {
      effortFrac = -Math.min(1, this.brakeForceN / this.spec.maxPneumaticBrakeN);
    }

    return {
      s: this.s,
      km: this.s / 1000,
      speedMps: this.speedMps,
      speedKmh,
      maxLineSpeedKmh,
      overspeed: speedKmh > maxLineSpeedKmh + 5,
      gradePermille,
      tractiveEffortKn: Math.abs(this.tractiveEffortN) / 1000,
      brakeForceKn: this.brakeForceN / 1000,
      effortFrac,
      brakePipeBar: this.brakePipeBar,
      brakeCylBar: this.brakeCylBar,
      lineVoltageKv,
      propulsion: this.spec.propulsion,
      engineRpm: isDiesel ? this.engineRpm : 0,
      linePowered,
      wheelSlip: this.wheelSlip,
      doorOpenFrac: this.doorOpenFrac,
      pantographFrac: this.pantographFrac,
      spadTripped: this.spadTripped,
      spadMessage: this.spadMessage,
      atBufferStop: this.atBufferStop,
      inTunnel: smp.structure === 'tunnel',
      onBridge: smp.structure === 'bridge',
      headingDeg: this.spline.getHeadingDeg(this.s, this.serviceDir),
      x: smp.x,
      y: smp.y,
      z: smp.z,
      odometerM: this.odometerM,
    };
  }
}
