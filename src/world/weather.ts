import * as THREE from 'three';
import { metarToPreset, type ParsedMetar } from './metar';

const DEG_TO_RAD = Math.PI / 180;
const KT_TO_MPS = 0.514444;

export interface WeatherPreset {
  level: number;
  name: string;
  baseWindKt: number;
  gustKt: number;
  turbulence: number; // 0..1
  visibilityM: number;
  cloudDensity: number; // 0..1
  cloudBaseM: number;
  cloudDarkness: number; // 0 = bright white, 1 = storm dark grey
  rainIntensity: number; // 0..1
  lightningRate: number; // flashes per minute
}

export const WEATHER_PRESETS: WeatherPreset[] = [
  { level: 0, name: '0 — CAVOK', baseWindKt: 2, gustKt: 0, turbulence: 0.0, visibilityM: 55000, cloudDensity: 0.0, cloudBaseM: 2200, cloudDarkness: 0.0, rainIntensity: 0, lightningRate: 0 },
  { level: 1, name: '1 — Jasno, vánek', baseWindKt: 5, gustKt: 1, turbulence: 0.04, visibilityM: 38000, cloudDensity: 0.14, cloudBaseM: 2000, cloudDarkness: 0.05, rainIntensity: 0, lightningRate: 0 },
  { level: 2, name: '2 — Polojasno', baseWindKt: 8, gustKt: 3, turbulence: 0.10, visibilityM: 28000, cloudDensity: 0.30, cloudBaseM: 1750, cloudDarkness: 0.12, rainIntensity: 0, lightningRate: 0 },
  { level: 3, name: '3 — Oblačno', baseWindKt: 12, gustKt: 4, turbulence: 0.18, visibilityM: 19000, cloudDensity: 0.50, cloudBaseM: 1450, cloudDarkness: 0.24, rainIntensity: 0, lightningRate: 0 },
  { level: 4, name: '4 — Větrno', baseWindKt: 16, gustKt: 6, turbulence: 0.28, visibilityM: 14000, cloudDensity: 0.65, cloudBaseM: 1200, cloudDarkness: 0.36, rainIntensity: 0, lightningRate: 0 },
  { level: 5, name: '5 — Zataženo, silný vítr', baseWindKt: 20, gustKt: 8, turbulence: 0.40, visibilityM: 9500, cloudDensity: 0.80, cloudBaseM: 980, cloudDarkness: 0.52, rainIntensity: 0.1, lightningRate: 0 },
  { level: 6, name: '6 — Přeháňky', baseWindKt: 24, gustKt: 10, turbulence: 0.52, visibilityM: 6000, cloudDensity: 0.88, cloudBaseM: 820, cloudDarkness: 0.65, rainIntensity: 0.4, lightningRate: 0 },
  { level: 7, name: '7 — Hustý déšť', baseWindKt: 29, gustKt: 13, turbulence: 0.66, visibilityM: 3600, cloudDensity: 0.94, cloudBaseM: 680, cloudDarkness: 0.76, rainIntensity: 0.72, lightningRate: 0.5 },
  { level: 8, name: '8 — Bouřka', baseWindKt: 35, gustKt: 16, turbulence: 0.82, visibilityM: 2300, cloudDensity: 1.0, cloudBaseM: 580, cloudDarkness: 0.86, rainIntensity: 0.9, lightningRate: 4.0 },
  { level: 9, name: '9 — Pekelná bouře', baseWindKt: 42, gustKt: 20, turbulence: 1.0, visibilityM: 1450, cloudDensity: 1.0, cloudBaseM: 480, cloudDarkness: 0.95, rainIntensity: 1.0, lightningRate: 11.0 },
];

export interface WeatherState {
  level: number;
  /** Meteorological wind FROM direction (degrees true: 270 = blowing from West to East) */
  windFromDeg: number;
  /** Time of day in hours [0..24) */
  timeHours: number;
  /** Time progression speed: 0 = paused, 1 = realtime, 60 = 1 min/sec */
  timeScale: number;
  /** User-configurable maximum visibility ceiling in km (especially for CAVOK / clear skies, 15..140 km) */
  maxVisibilityKm: number;
  /** Barometric QNH pressure (hPa) */
  qnhHpa: number;
  /** Active live METAR report if synced */
  liveMetar: ParsedMetar | null;
}

export interface WindSample {
  x: number;
  y: number;
  z: number;
  speedKt: number;
  fromDeg: number;
}

interface CloudSeed {
  x: number;
  z: number;
  yOffset: number;
  sx: number;
  sy: number;
  sz: number;
  yaw: number;
  rank: number;
}

// Pre-allocated static sky palette constants (zero per-frame GC allocations)
const C_DAY_ZENITH = new THREE.Color('#2a6eb5');
const C_DAY_HORIZON = new THREE.Color('#cde3f5');
const C_DUSK_ZENITH = new THREE.Color('#2b3563');
const C_DUSK_HORIZON = new THREE.Color('#e68f5c');
const C_NIGHT_ZENITH = new THREE.Color('#070d1a');
const C_NIGHT_HORIZON = new THREE.Color('#131f33');
const C_STORM_SKY = new THREE.Color('#323c47');
const C_STORM_NIGHT = new THREE.Color('#0b1018');
const C_LIGHTNING_H = new THREE.Color('#dceaff');
const C_LIGHTNING_Z = new THREE.Color('#9ec4f5');
const C_SUN_DAY = new THREE.Color('#fff6e3');
const C_SUN_TWILIGHT = new THREE.Color('#ff9d57');
const C_GROUND_NIGHT = new THREE.Color('#141c24');
const C_GROUND_DAY = new THREE.Color('#5a6b48');

export class WeatherSystem {
  readonly state: WeatherState = {
    level: 1,
    windFromDeg: 250,
    timeHours: 8.0,
    timeScale: 1,
    maxVisibilityKm: 18,
    qnhHpa: 1013,
    liveMetar: null,
  };

  private metarOverride: WeatherPreset | null = null;
  private simTime = 0;
  private lightningFlash = 0;
  private nextLightningIn = 3;
  private readonly declRad: number;

  // Caching flags so sky vertex colors & clouds don't re-upload 60x/sec unnecessarily
  private skyDirty = true;
  private lastSkyHour = -999;
  private lastSkyDark = -1;
  private lastSkyFlash = -1;
  private cloudUpdateAccum = 1;

  private readonly scene: THREE.Scene;
  private readonly fog: THREE.FogExp2;
  private readonly sunLight: THREE.DirectionalLight;
  private readonly hemiLight: THREE.HemisphereLight;
  private readonly skyGeo: THREE.SphereGeometry;
  private readonly skyRadius: number;

  private readonly cloudMesh: THREE.InstancedMesh;
  private readonly cloudMat: THREE.MeshLambertMaterial;
  private readonly cloudSeeds: CloudSeed[] = [];
  private readonly cloudDummy = new THREE.Object3D();

  private readonly rainLines: THREE.LineSegments;
  private readonly rainMat: THREE.LineBasicMaterial;
  private readonly rainPos: Float32Array;
  private readonly rainDrops: { x: number; y: number; z: number; speed: number }[] = [];

  private readonly cHorizon = new THREE.Color();
  private readonly cZenith = new THREE.Color();
  private readonly cSun = new THREE.Color();
  private readonly cGroundHemi = new THREE.Color();
  private readonly cTmp = new THREE.Color();

  constructor(
    scene: THREE.Scene,
    fog: THREE.FogExp2,
    sunLight: THREE.DirectionalLight,
    hemiLight: THREE.HemisphereLight,
    skyGeo: THREE.SphereGeometry,
    skyRadius: number,
  ) {
    this.scene = scene;
    this.fog = fog;
    this.sunLight = sunLight;
    this.hemiLight = hemiLight;
    this.skyGeo = skyGeo;
    this.skyRadius = skyRadius;

    // Compute solar declination once at startup (avoids allocating Date every frame)
    const now = new Date();
    const startOfYear = new Date(now.getFullYear(), 0, 0);
    const dayOfYear = Math.floor((now.getTime() - startOfYear.getTime()) / 86400000);
    this.declRad = 23.44 * DEG_TO_RAD * Math.sin(((2 * Math.PI) / 365) * (dayOfYear - 81));

    // 1. Low-poly cloud puffs (single InstancedMesh draw call)
    const cloudCount = 240;
    const puffGeo = new THREE.IcosahedronGeometry(1, 1);
    this.cloudMat = new THREE.MeshLambertMaterial({
      color: '#ffffff',
      flatShading: true,
      transparent: true,
      opacity: 0.92,
    });
    this.cloudMesh = new THREE.InstancedMesh(puffGeo, this.cloudMat, cloudCount);
    this.cloudMesh.frustumCulled = false;

    let seed = 1337;
    const rand = () => {
      seed = (seed * 16807) % 2147483647;
      return (seed - 1) / 2147483646;
    };
    for (let i = 0; i < cloudCount; i++) {
      const ang = rand() * Math.PI * 2;
      const dist = Math.sqrt(rand()) * 65000;
      this.cloudSeeds.push({
        x: Math.cos(ang) * dist,
        z: Math.sin(ang) * dist,
        yOffset: (rand() - 0.25) * 320,
        sx: 380 + rand() * 1400,
        sy: 85 + rand() * 210,
        sz: 340 + rand() * 1300,
        yaw: rand() * Math.PI * 2,
        rank: i / cloudCount,
      });
    }
    this.scene.add(this.cloudMesh);

    // 2. 3D rain streaks around cockpit camera
    const dropCount = 380;
    this.rainPos = new Float32Array(dropCount * 6);
    for (let i = 0; i < dropCount; i++) {
      this.rainDrops.push({
        x: (rand() - 0.5) * 52,
        y: (rand() - 0.5) * 30,
        z: (rand() - 0.5) * 52,
        speed: 14 + rand() * 10,
      });
    }
    const rainGeo = new THREE.BufferGeometry();
    rainGeo.setAttribute('position', new THREE.BufferAttribute(this.rainPos, 3));
    this.rainMat = new THREE.LineBasicMaterial({
      color: '#cfe3f5',
      transparent: true,
      opacity: 0,
      depthWrite: false,
    });
    this.rainLines = new THREE.LineSegments(rainGeo, this.rainMat);
    this.rainLines.frustumCulled = false;
    this.scene.add(this.rainLines);

    this.applyAtmosphereVisuals(new THREE.Vector3(0, 400, 0), new THREE.Vector3(), 0.016);
  }

  get preset(): WeatherPreset {
    if (this.metarOverride) return this.metarOverride;
    return WEATHER_PRESETS[Math.max(0, Math.min(9, Math.round(this.state.level)))];
  }

  /** Effective meteorological visibility in meters, honoring user's CAVOK / max visibility cap */
  getEffectiveVisibilityM(): number {
    const p = this.preset;
    const capM = this.state.maxVisibilityKm * 1000;
    if (!this.metarOverride && this.state.level === 0) {
      return capM;
    }
    if (this.metarOverride && (this.state.liveMetar?.raw.includes('CAVOK') || (this.state.liveMetar?.visibilityM ?? 0) >= 9999)) {
      return capM;
    }
    return Math.min(p.visibilityM, capM);
  }

  /** Recommended camera.far (m) matched to ground-level train visibility for sharp depth precision */
  getRecommendedFarM(): number {
    const effVis = this.getEffectiveVisibilityM();
    return Math.min(28000, Math.max(4500, effVis * 1.45));
  }

  getRainIntensity(): number {
    return this.preset.rainIntensity;
  }

  /** Smooth darkness factor [0 = bright day, 1 = deep night] based on solar elevation + storm cloud cover */
  getDarknessFactor(): number {
    const h = this.state.timeHours;
    const latRad = 49.99 * DEG_TO_RAD;
    const hourAngle = ((h - 12.2) / 12) * Math.PI;
    const sinElev =
      Math.sin(latRad) * Math.sin(this.declRad) +
      Math.cos(latRad) * Math.cos(this.declRad) * Math.cos(hourAngle);
    const sunElev = Math.asin(Math.max(-1, Math.min(1, sinElev)));
    const dayFactor = Math.max(0, Math.min(1, (sunElev + 0.06) / 0.36));
    const stormBoost = this.preset.cloudDarkness * 0.42;
    return Math.max(0, Math.min(1, (1 - dayFactor) + stormBoost * dayFactor));
  }

  isNight(): boolean {
    return this.getDarknessFactor() > 0.55;
  }

  setLevel(level: number): void {
    this.metarOverride = null;
    this.state.liveMetar = null;
    this.state.qnhHpa = 1013;
    this.state.level = Math.max(0, Math.min(9, Math.round(level)));
    this.skyDirty = true;
    this.cloudUpdateAccum = 1;
  }

  setMaxVisibilityKm(km: number): void {
    this.state.maxVisibilityKm = Math.max(4, Math.min(35, Math.round(km)));
    this.skyDirty = true;
  }

  applyLiveMetar(metar: ParsedMetar, pragueTimeHours: number): void {
    this.metarOverride = metarToPreset(metar, 364);
    this.state.liveMetar = metar;
    this.state.level = metar.estimatedLevel;
    this.state.windFromDeg = metar.windFromDeg;
    this.state.qnhHpa = metar.qnhHpa;
    this.state.timeHours = ((pragueTimeHours % 24) + 24) % 24;
    this.state.timeScale = 1;
    this.skyDirty = true;
    this.cloudUpdateAccum = 1;
  }

  setWindFromDeg(deg: number): void {
    this.state.windFromDeg = ((deg % 360) + 360) % 360;
    this.cloudUpdateAccum = 1;
  }

  setTimeHours(hours: number): void {
    this.state.timeHours = ((hours % 24) + 24) % 24;
    this.skyDirty = true;
  }

  sampleWind(x: number, y: number, z: number, aglM: number): WindSample {
    const p = this.preset;
    const shear = 0.68 + 0.32 * Math.min(1, Math.max(0, aglM) / 80);

    const gustWave =
      0.5 +
      0.32 * Math.sin(this.simTime * 0.42 + x * 0.0003) +
      0.18 * Math.sin(this.simTime * 1.13 + z * 0.0004);
    const speedKt = (p.baseWindKt + p.gustKt * gustWave) * shear;
    const speedMps = speedKt * KT_TO_MPS;

    const dirJitter = p.turbulence * 12 * Math.sin(this.simTime * 0.27);
    const fromDeg = ((this.state.windFromDeg + dirJitter) % 360 + 360) % 360;
    const fromRad = fromDeg * DEG_TO_RAD;

    let wx = -Math.sin(fromRad) * speedMps;
    let wz = Math.cos(fromRad) * speedMps;
    let wy = 0;

    if (p.turbulence > 0.01) {
      const turbScale = p.turbulence * (0.3 + 0.7 * Math.min(1, aglM / 35));
      const t = this.simTime;
      wx += turbScale * 3.8 * (Math.sin(t * 1.9 + y * 0.03) * 0.6 + Math.cos(t * 3.1 + z * 0.01) * 0.4);
      wz += turbScale * 3.8 * (Math.cos(t * 1.7 + x * 0.01) * 0.6 + Math.sin(t * 2.8 + y * 0.03) * 0.4);
      wy += turbScale * 3.4 * (Math.sin(t * 2.3 + x * 0.008 + z * 0.008) * 0.7 + Math.cos(t * 4.1) * 0.3);
    }

    return { x: wx, y: wy, z: wz, speedKt, fromDeg };
  }

  update(dt: number, cameraPos: THREE.Vector3, aircraftVel: THREE.Vector3): void {
    this.simTime += dt;
    if (this.state.timeScale > 0) {
      this.state.timeHours = (this.state.timeHours + (dt * this.state.timeScale) / 3600) % 24;
    }

    const p = this.preset;
    this.lightningFlash = Math.max(0, this.lightningFlash - dt * 5.2);
    if (p.lightningRate > 0) {
      this.nextLightningIn -= dt;
      if (this.nextLightningIn <= 0) {
        this.lightningFlash = 0.75 + Math.random() * 0.45;
        const meanInterval = 60 / p.lightningRate;
        this.nextLightningIn = meanInterval * (0.35 + Math.random() * 1.3);
      }
    } else {
      this.nextLightningIn = 3;
    }

    this.applyAtmosphereVisuals(cameraPos, aircraftVel, dt);
  }

  private applyAtmosphereVisuals(cameraPos: THREE.Vector3, aircraftVel: THREE.Vector3, dt: number): void {
    const p = this.preset;
    const h = this.state.timeHours;
    const stormDark = p.cloudDarkness;

    // Only recompute sky vertex colors & lighting when sun angle, weather, or lightning actually changed
    const needSkyUpdate =
      this.skyDirty ||
      Math.abs(h - this.lastSkyHour) > 0.004 ||
      Math.abs(stormDark - this.lastSkyDark) > 0.001 ||
      Math.abs(this.lightningFlash - this.lastSkyFlash) > 0.005;

    let dayFactor = 1;
    let twilightFactor = 0;

    if (needSkyUpdate) {
      this.skyDirty = false;
      this.lastSkyHour = h;
      this.lastSkyDark = stormDark;
      this.lastSkyFlash = this.lightningFlash;

      const latRad = 49.82 * DEG_TO_RAD;
      const hourAngle = ((h - 12.2) / 12) * Math.PI;
      const sinElev =
        Math.sin(latRad) * Math.sin(this.declRad) +
        Math.cos(latRad) * Math.cos(this.declRad) * Math.cos(hourAngle);
      const sunElev = Math.asin(Math.max(-1, Math.min(1, sinElev)));
      const sunAz = ((h - 6) / 12) * Math.PI;

      const sunDirX = Math.cos(sunElev) * Math.cos(sunAz);
      const sunDirY = Math.sin(sunElev);
      const sunDirZ = Math.cos(sunElev) * Math.sin(sunAz);

      dayFactor = Math.max(0, Math.min(1, (sunElev + 0.06) / 0.36));
      twilightFactor = Math.max(0, 1 - Math.abs(sunElev - 0.04) / 0.22);

      this.cZenith.copy(C_NIGHT_ZENITH).lerp(C_DAY_ZENITH, dayFactor);
      this.cHorizon.copy(C_NIGHT_HORIZON).lerp(C_DAY_HORIZON, dayFactor);
      if (twilightFactor > 0) {
        this.cZenith.lerp(C_DUSK_ZENITH, twilightFactor * 0.55);
        this.cHorizon.lerp(C_DUSK_HORIZON, twilightFactor * 0.72);
      }

      this.cTmp.copy(C_STORM_NIGHT).lerp(C_STORM_SKY, 0.25 + 0.75 * dayFactor);
      this.cZenith.lerp(this.cTmp, stormDark * 0.88);
      this.cHorizon.lerp(this.cTmp, stormDark * 0.85);

      if (this.lightningFlash > 0.01) {
        this.cHorizon.lerp(C_LIGHTNING_H, Math.min(0.85, this.lightningFlash * 0.7));
        this.cZenith.lerp(C_LIGHTNING_Z, Math.min(0.8, this.lightningFlash * 0.55));
      }

      const pos = this.skyGeo.attributes.position;
      const colAttr = this.skyGeo.attributes.color as THREE.BufferAttribute;
      const arr = colAttr.array as Float32Array;
      for (let i = 0; i < pos.count; i++) {
        const t = Math.max(0, Math.min(1, pos.getY(i) / this.skyRadius));
        this.cTmp.copy(this.cHorizon).lerp(this.cZenith, Math.pow(t, 0.55));
        arr[i * 3] = this.cTmp.r;
        arr[i * 3 + 1] = this.cTmp.g;
        arr[i * 3 + 2] = this.cTmp.b;
      }
      colAttr.needsUpdate = true;

      this.scene.background = this.cHorizon;
      this.fog.color.copy(this.cHorizon);
      const effVisM = this.getEffectiveVisibilityM();
      this.fog.density = Math.max(0.000009, 2.35 / effVisM);

      if (sunDirY > -0.05) {
        this.sunLight.position.set(sunDirX * 40000, Math.max(2500, sunDirY * 40000), sunDirZ * 40000);
        this.cSun.copy(C_SUN_DAY).lerp(C_SUN_TWILIGHT, twilightFactor * 0.75);
        this.sunLight.color.copy(this.cSun);
        this.sunLight.intensity = (0.25 + 1.15 * dayFactor) * (1 - stormDark * 0.65) + this.lightningFlash * 2.2;
      } else {
        this.sunLight.position.set(-15000, 26000, -18000);
        this.sunLight.color.set('#7fa2d6');
        this.sunLight.intensity = 0.22 * (1 - stormDark * 0.5) + this.lightningFlash * 2.6;
      }

      this.hemiLight.color.copy(this.cZenith).lerp(this.cHorizon, 0.5);
      this.cGroundHemi.copy(C_GROUND_NIGHT).lerp(C_GROUND_DAY, dayFactor * (1 - stormDark * 0.5));
      this.hemiLight.groundColor.copy(this.cGroundHemi);
      this.hemiLight.intensity = 0.22 + 0.65 * dayFactor * (1 - stormDark * 0.35) + this.lightningFlash * 1.1;

      const cloudBright = 0.96 - stormDark * 0.55;
      const nightDim = 0.22 + 0.78 * dayFactor;
      const cVal = Math.min(1, cloudBright * nightDim + this.lightningFlash * 0.5);
      this.cloudMat.color.setRGB(cVal, cVal * (1 - twilightFactor * 0.12), cVal * (1 - twilightFactor * 0.22));
    }

    // Clouds (throttled to ~10 Hz instead of 60 Hz matrix uploads)
    const showClouds = p.cloudDensity > 0.01;
    this.cloudMesh.visible = showClouds;
    if (showClouds) {
      this.cloudUpdateAccum += dt;
      if (this.cloudUpdateAccum >= 0.1) {
        this.cloudUpdateAccum = 0;
        const fromRad = this.state.windFromDeg * DEG_TO_RAD;
        const driftX = -Math.sin(fromRad) * p.baseWindKt * KT_TO_MPS * this.simTime * 0.6;
        const driftZ = Math.cos(fromRad) * p.baseWindKt * KT_TO_MPS * this.simTime * 0.6;
        const span = 120000;
        const halfSpan = span * 0.5;

        for (let i = 0; i < this.cloudSeeds.length; i++) {
          const c = this.cloudSeeds[i];
          if (c.rank > p.cloudDensity) {
            this.cloudDummy.scale.set(0, 0, 0);
            this.cloudDummy.updateMatrix();
            this.cloudMesh.setMatrixAt(i, this.cloudDummy.matrix);
            continue;
          }
          const wx = (((c.x + driftX - cameraPos.x + halfSpan) % span) + span) % span - halfSpan + cameraPos.x;
          const wz = (((c.z + driftZ - cameraPos.z + halfSpan) % span) + span) % span - halfSpan + cameraPos.z;
          const wy = p.cloudBaseM + c.yOffset;
          this.cloudDummy.position.set(wx, wy, wz);
          this.cloudDummy.rotation.set(0, c.yaw, 0);
          this.cloudDummy.scale.set(c.sx, c.sy, c.sz);
          this.cloudDummy.updateMatrix();
          this.cloudMesh.setMatrixAt(i, this.cloudDummy.matrix);
        }
        this.cloudMesh.instanceMatrix.needsUpdate = true;
      }
    }

    // 3D Rain streaks around cockpit
    this.rainLines.visible = p.rainIntensity > 0.05;
    if (this.rainLines.visible) {
      this.rainMat.opacity = Math.min(0.65, p.rainIntensity * 0.55);
      const fromRad = this.state.windFromDeg * DEG_TO_RAD;
      const wMps = p.baseWindKt * KT_TO_MPS;
      const relVx = -Math.sin(fromRad) * wMps - aircraftVel.x * 0.35;
      const relVz = Math.cos(fromRad) * wMps - aircraftVel.z * 0.35;
      const activeCount = Math.floor(this.rainDrops.length * p.rainIntensity);

      for (let i = 0; i < this.rainDrops.length; i++) {
        const d = this.rainDrops[i];
        const o = i * 6;
        if (i >= activeCount) {
          this.rainPos[o] = this.rainPos[o + 3] = 0;
          this.rainPos[o + 1] = this.rainPos[o + 4] = -99999;
          this.rainPos[o + 2] = this.rainPos[o + 5] = 0;
          continue;
        }
        d.x += relVx * dt;
        d.y -= d.speed * dt;
        d.z += relVz * dt;

        if (d.x > 26) d.x -= 52;
        if (d.x < -26) d.x += 52;
        if (d.z > 26) d.z -= 52;
        if (d.z < -26) d.z += 52;
        if (d.y < -15) d.y += 30;
        if (d.y > 15) d.y -= 30;

        const wx = cameraPos.x + d.x;
        const wy = cameraPos.y + d.y;
        const wz = cameraPos.z + d.z;
        const streakT = 0.032;
        this.rainPos[o] = wx;
        this.rainPos[o + 1] = wy;
        this.rainPos[o + 2] = wz;
        this.rainPos[o + 3] = wx - relVx * streakT;
        this.rainPos[o + 4] = wy + d.speed * streakT;
        this.rainPos[o + 5] = wz - relVz * streakT;
      }
      (this.rainLines.geometry.attributes.position as THREE.BufferAttribute).needsUpdate = true;
    }
  }
}
