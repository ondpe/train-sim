/**
 * Pure Web Audio API procedural soundscape for Škoda RegioPanter (zero external audio files):
 * - Characteristic IGBT electric traction inverter whine (harmonic sweep on acceleration & EDB braking)
 * - Speed-dependent steel wheel-on-rail rolling rumble (with tunnel resonance boost)
 * - Rhythmic double-bogie rail joint clacks every ~25 m
 * - Pneumatic air brake hiss on cylinder pressure change
 * - Authentic Czech two-tone electric train horn (370 Hz + 440 Hz)
 * - Door open/close warning chime & SPAD/overspeed vigilance beep
 */
export class TrainAudio {
  private ctx: AudioContext | null = null;
  private invOsc1: OscillatorNode | null = null;
  private invOsc2: OscillatorNode | null = null;
  private invGain: GainNode | null = null;
  private dieselOsc1: OscillatorNode | null = null;
  private dieselOsc2: OscillatorNode | null = null;
  private dieselFilter: BiquadFilterNode | null = null;
  private dieselGain: GainNode | null = null;
  private turboOsc: OscillatorNode | null = null;
  private turboGain: GainNode | null = null;
  private railFilter: BiquadFilterNode | null = null;
  private railGain: GainNode | null = null;
  private brakeGain: GainNode | null = null;
  private hornGain: GainNode | null = null;
  private alertOsc: OscillatorNode | null = null;
  private alertGain: GainNode | null = null;
  private noiseBuf: AudioBuffer | null = null;

  enabled = false;
  private lastJointBucket = 0;
  private lastBrakeCyl = 0;
  private wasDoorsOpen = false;

  toggle(): boolean {
    if (!this.ctx) this.init();
    this.enabled = !this.enabled;
    if (this.ctx && this.enabled && this.ctx.state === 'suspended') {
      this.ctx.resume();
    }
    if (!this.enabled) {
      if (this.invGain) this.invGain.gain.value = 0;
      if (this.dieselGain) this.dieselGain.gain.value = 0;
      if (this.turboGain) this.turboGain.gain.value = 0;
      if (this.railGain) this.railGain.gain.value = 0;
      if (this.brakeGain) this.brakeGain.gain.value = 0;
      if (this.hornGain) this.hornGain.gain.value = 0;
      if (this.alertGain) this.alertGain.gain.value = 0;
    }
    return this.enabled;
  }

  private init(): void {
    const ctx = new AudioContext();
    this.ctx = ctx;

    // Shared white-noise buffer (2 seconds)
    const bufSize = ctx.sampleRate * 2;
    const noiseBuf = ctx.createBuffer(1, bufSize, ctx.sampleRate);
    const data = noiseBuf.getChannelData(0);
    for (let i = 0; i < bufSize; i++) data[i] = Math.random() * 2 - 1;
    this.noiseBuf = noiseBuf;

    // 1. Škoda RegioPanter IGBT traction inverter (dual harmonic oscillators + smooth bandpass)
    const invFilter = ctx.createBiquadFilter();
    invFilter.type = 'bandpass';
    invFilter.frequency.value = 650;
    invFilter.Q.value = 1.6;

    const invGain = ctx.createGain();
    invGain.gain.value = 0;

    const invOsc1 = ctx.createOscillator();
    invOsc1.type = 'triangle';
    invOsc1.frequency.value = 180;

    const invOsc2 = ctx.createOscillator();
    invOsc2.type = 'sine';
    invOsc2.frequency.value = 360;

    invOsc1.connect(invFilter);
    invOsc2.connect(invFilter);
    invFilter.connect(invGain);
    invGain.connect(ctx.destination);
    invOsc1.start();
    invOsc2.start();
    this.invOsc1 = invOsc1;
    this.invOsc2 = invOsc2;
    this.invGain = invGain;

    // 1b. PESA RegioFox 847 Rolls-Royce MTU 6-cylinder diesel + turbocharger spool
    const dieselFilter = ctx.createBiquadFilter();
    dieselFilter.type = 'lowpass';
    dieselFilter.frequency.value = 180;
    dieselFilter.Q.value = 1.8;

    const dieselGain = ctx.createGain();
    dieselGain.gain.value = 0;

    const dieselOsc1 = ctx.createOscillator();
    dieselOsc1.type = 'sawtooth';
    dieselOsc1.frequency.value = 37.5; // 6-cyl 4-stroke firing at 750 RPM = 37.5 Hz

    const dieselOsc2 = ctx.createOscillator();
    dieselOsc2.type = 'triangle';
    dieselOsc2.frequency.value = 75;

    dieselOsc1.connect(dieselFilter);
    dieselOsc2.connect(dieselFilter);
    dieselFilter.connect(dieselGain);
    dieselGain.connect(ctx.destination);
    dieselOsc1.start();
    dieselOsc2.start();
    this.dieselOsc1 = dieselOsc1;
    this.dieselOsc2 = dieselOsc2;
    this.dieselFilter = dieselFilter;
    this.dieselGain = dieselGain;

    const turboOsc = ctx.createOscillator();
    turboOsc.type = 'sine';
    turboOsc.frequency.value = 950;
    const turboGain = ctx.createGain();
    turboGain.gain.value = 0;
    turboOsc.connect(turboGain);
    turboGain.connect(ctx.destination);
    turboOsc.start();
    this.turboOsc = turboOsc;
    this.turboGain = turboGain;

    // 2. Wheel-on-rail rolling rumble
    const railSrc = ctx.createBufferSource();
    railSrc.buffer = noiseBuf;
    railSrc.loop = true;

    const railFilter = ctx.createBiquadFilter();
    railFilter.type = 'bandpass';
    railFilter.frequency.value = 220;
    railFilter.Q.value = 0.85;

    const railGain = ctx.createGain();
    railGain.gain.value = 0;
    railSrc.connect(railFilter);
    railFilter.connect(railGain);
    railGain.connect(ctx.destination);
    railSrc.start();
    this.railFilter = railFilter;
    this.railGain = railGain;

    // 3. Air brake release / application hiss
    const brakeSrc = ctx.createBufferSource();
    brakeSrc.buffer = noiseBuf;
    brakeSrc.loop = true;
    const brakeFilter = ctx.createBiquadFilter();
    brakeFilter.type = 'highpass';
    brakeFilter.frequency.value = 1600;
    const brakeGain = ctx.createGain();
    brakeGain.gain.value = 0;
    brakeSrc.connect(brakeFilter);
    brakeFilter.connect(brakeGain);
    brakeGain.connect(ctx.destination);
    brakeSrc.start();
    this.brakeGain = brakeGain;

    // 4. Czech two-tone train horn (houkačka)
    const hornFilter = ctx.createBiquadFilter();
    hornFilter.type = 'lowpass';
    hornFilter.frequency.value = 1150;
    const hornGain = ctx.createGain();
    hornGain.gain.value = 0;

    const hornOsc1 = ctx.createOscillator();
    hornOsc1.type = 'sawtooth';
    hornOsc1.frequency.value = 370; // F#4
    const hornOsc2 = ctx.createOscillator();
    hornOsc2.type = 'sawtooth';
    hornOsc2.frequency.value = 466; // A#4

    hornOsc1.connect(hornFilter);
    hornOsc2.connect(hornFilter);
    hornFilter.connect(hornGain);
    hornGain.connect(ctx.destination);
    hornOsc1.start();
    hornOsc2.start();
    this.hornGain = hornGain;

    // 5. Vigilance / SPAD / Overspeed cab beep
    const alertOsc = ctx.createOscillator();
    alertOsc.type = 'sine';
    alertOsc.frequency.value = 1320;
    const alertGain = ctx.createGain();
    alertGain.gain.value = 0;
    alertOsc.connect(alertGain);
    alertGain.connect(ctx.destination);
    alertOsc.start();
    this.alertOsc = alertOsc;
    this.alertGain = alertGain;
  }

  private playJointClack(speedKmh: number): void {
    if (!this.ctx || !this.noiseBuf) return;
    const ctx = this.ctx;
    const now = ctx.currentTime;
    const vol = Math.min(0.11, 0.015 + (speedKmh / 140) * 0.09);

    const axleGap = Math.max(0.045, Math.min(0.24, 2.5 / Math.max(3, speedKmh / 3.6)));
    for (const delay of [0, axleGap]) {
      const src = ctx.createBufferSource();
      src.buffer = this.noiseBuf;
      const filt = ctx.createBiquadFilter();
      filt.type = 'bandpass';
      filt.frequency.value = 320 + Math.random() * 110;
      filt.Q.value = 2.4;
      const g = ctx.createGain();
      g.gain.setValueAtTime(vol, now + delay);
      g.gain.exponentialRampToValueAtTime(0.001, now + delay + 0.055);
      src.connect(filt);
      filt.connect(g);
      g.connect(ctx.destination);
      src.start(now + delay, Math.random() * 1.2, 0.065);
    }
  }

  playDoorChime(): void {
    if (!this.enabled || !this.ctx) return;
    const ctx = this.ctx;
    const now = ctx.currentTime;
    for (let i = 0; i < 3; i++) {
      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.value = 1046;
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.045, now + i * 0.24);
      g.gain.exponentialRampToValueAtTime(0.001, now + i * 0.24 + 0.14);
      osc.connect(g);
      g.connect(ctx.destination);
      osc.start(now + i * 0.24);
      osc.stop(now + i * 0.24 + 0.16);
    }
  }

  update(params: {
    propulsion: 'electric' | 'diesel';
    engineRpm: number;
    speedKmh: number;
    effortFrac: number;
    linePowered: boolean;
    brakeCylBar: number;
    odometerM: number;
    horn: boolean;
    doorsOpen: boolean;
    inTunnel: boolean;
    alertActive: boolean;
  }): void {
    if (
      !this.enabled ||
      !this.ctx ||
      !this.invOsc1 ||
      !this.invOsc2 ||
      !this.invGain ||
      !this.dieselOsc1 ||
      !this.dieselOsc2 ||
      !this.dieselFilter ||
      !this.dieselGain ||
      !this.turboOsc ||
      !this.turboGain ||
      !this.railFilter ||
      !this.railGain ||
      !this.brakeGain ||
      !this.hornGain ||
      !this.alertGain ||
      !this.alertOsc
    ) {
      return;
    }

    const t = this.ctx.currentTime;
    const spd = Math.abs(params.speedKmh);
    const effMag = Math.abs(params.effortFrac);

    if (params.propulsion === 'diesel') {
      // Mute electric IGBT inverter; synthesize smooth MTU 6-cylinder diesel + turbo spool
      this.invGain.gain.setTargetAtTime(0, t, 0.06);
      const rpm = Math.max(700, Math.min(2200, params.engineRpm));
      const fireHz = (rpm / 60) * 3; // 6-cyl 4-stroke: 3 firings per rev (37.5 .. 105 Hz)
      const loadFrac = Math.max(0, params.effortFrac);
      const tunnelBoost = params.inTunnel ? 1.45 : 1.0;

      this.dieselOsc1.frequency.setTargetAtTime(fireHz, t, 0.08);
      this.dieselOsc2.frequency.setTargetAtTime(fireHz * 2.0, t, 0.08);
      this.dieselFilter.frequency.setTargetAtTime(160 + (rpm - 700) * 0.28 + loadFrac * 140, t, 0.08);
      this.dieselGain.gain.setTargetAtTime((0.022 + loadFrac * 0.048) * tunnelBoost, t, 0.08);

      const turboFrac = Math.max(0, (rpm - 1100) / 1000) * (0.3 + loadFrac * 0.7);
      this.turboOsc.frequency.setTargetAtTime(880 + turboFrac * 1250, t, 0.1);
      this.turboGain.gain.setTargetAtTime(turboFrac * 0.012, t, 0.1);
    } else {
      // Electric Škoda RegioPanter IGBT traction inverter
      this.dieselGain.gain.setTargetAtTime(0, t, 0.06);
      this.turboGain.gain.setTargetAtTime(0, t, 0.06);

      const invActive = params.linePowered && effMag > 0.04 && spd > 0.4;
      const baseFreq =
        spd < 18
          ? 145 + spd * 11
          : spd < 42
            ? 240 + (spd - 18) * 14
            : 440 + Math.min(480, (spd - 42) * 5.2);
      this.invOsc1.frequency.setTargetAtTime(baseFreq, t, 0.05);
      this.invOsc2.frequency.setTargetAtTime(baseFreq * 1.5, t, 0.05);
      const invVol = invActive ? (0.012 + effMag * 0.032) * Math.min(1, spd / 4) : 0;
      this.invGain.gain.setTargetAtTime(invVol, t, 0.07);
    }

    // 2. Rolling rail rumble (louder & deeper in tunnels)
    const tunnelMult = params.inTunnel ? 1.65 : 1.0;
    const railVol = Math.min(0.11, (spd / 130) * 0.075 * tunnelMult);
    this.railFilter.frequency.setTargetAtTime(params.inTunnel ? 185 + spd * 1.4 : 230 + spd * 2.4, t, 0.08);
    this.railGain.gain.setTargetAtTime(spd > 0.8 ? railVol : 0, t, 0.08);

    // 3. Rhythmic rail joint clacks every 25 m
    const jointBucket = Math.floor(params.odometerM / 25);
    if (jointBucket !== this.lastJointBucket && spd > 6) {
      this.lastJointBucket = jointBucket;
      this.playJointClack(spd);
    }

    // 4. Pneumatic brake hiss proportional to cylinder pressure change rate
    const dCyl = Math.abs(params.brakeCylBar - this.lastBrakeCyl);
    this.lastBrakeCyl = params.brakeCylBar;
    const hissVol = dCyl > 0.008 ? Math.min(0.06, dCyl * 0.85) : 0;
    this.brakeGain.gain.setTargetAtTime(hissVol, t, 0.04);

    // 5. Two-tone horn
    this.hornGain.gain.setTargetAtTime(params.horn ? 0.085 : 0, t, 0.025);

    // 6. Door chime trigger on state change
    if (params.doorsOpen !== this.wasDoorsOpen) {
      this.wasDoorsOpen = params.doorsOpen;
      this.playDoorChime();
    }

    // 7. SPAD / Overspeed warning chime
    this.alertOsc.frequency.setValueAtTime(Math.floor(t * 4) % 2 === 0 ? 1280 : 960, t);
    this.alertGain.gain.setTargetAtTime(params.alertActive ? 0.035 : 0, t, 0.02);
  }
}
