import type { TrainControls } from './trainControls';

export function detectTouchDevice(): boolean {
  return (
    'ontouchstart' in window ||
    navigator.maxTouchPoints > 0 ||
    window.matchMedia('(pointer: coarse)').matches
  );
}

interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

export interface MobileTrainCallbacks {
  onEnableAudio: () => void;
  onModeChange: (enabled: boolean) => void;
  onCameraCycle: () => void;
  onStartPlay?: () => void;
}

/**
 * Ergonomic touch-screen landscape cab desk & PWA installer/fullscreen helper:
 * - Left thumb: stepped vertical Master Controller (-4..0..+4) with drag/tap, +/- buttons & 0 HOLD
 * - Right thumb: Doors, Hold-to-Honk, ARR, Headlights, Camera, and Emergency STOP
 * - Portrait rotate prompt + 1-tap fullscreen/audio/PWA start overlay on touch devices
 */
export class MobileTrainController {
  private readonly controls: TrainControls;
  private readonly callbacks: MobileTrainCallbacks;
  private readonly root: HTMLElement;
  private readonly rotateOverlay: HTMLElement;
  private readonly startOverlay: HTMLElement;

  private readonly leverTrack: HTMLElement;
  private readonly fillPos: HTMLElement;
  private readonly fillNeg: HTMLElement;
  private readonly leverKnob: HTMLElement;
  private readonly leverVal: HTMLElement;
  private readonly doorsBtn: HTMLButtonElement;
  private readonly arrBtn: HTMLButtonElement;
  private readonly lightsBtn: HTMLButtonElement;
  private readonly ebrakeBtn: HTMLButtonElement;
  private readonly installBtn: HTMLButtonElement;

  private deferredPrompt: BeforeInstallPromptEvent | null = null;
  private startDismissed = false;
  enabled = false;

  constructor(controls: TrainControls, callbacks: MobileTrainCallbacks) {
    this.controls = controls;
    this.callbacks = callbacks;

    document.getElementById('mobile-cockpit')?.remove();
    document.getElementById('mobile-rotate-overlay')?.remove();
    document.getElementById('mobile-start-overlay')?.remove();

    // 1. Main landscape cab desk overlay
    this.root = document.createElement('div');
    this.root.id = 'mobile-cockpit';
    this.root.className = 'mobile-cockpit hidden';
    this.root.innerHTML = `
      <div class="mob-side mob-left">
        <button id="mob-step-up" class="mob-btn mob-mini ok" title="Stupeň nahoru">+</button>
        <div id="mob-lever-track" class="mob-lever-track" role="slider" aria-label="Kontrolér tahu a brzdy" aria-valuemin="-4" aria-valuemax="4" aria-valuenow="0">
          <div class="mob-lever-ticks">
            <span>+4</span><span>+3</span><span>+2</span><span>+1</span>
            <span class="tick-zero">0</span>
            <span>−1</span><span>−2</span><span>−3</span><span>−4</span>
          </div>
          <div class="mob-lever-zero"></div>
          <div id="mob-fill-pos" class="mob-lever-fill-pos"></div>
          <div id="mob-fill-neg" class="mob-lever-fill-neg"></div>
          <div id="mob-lever-knob" class="mob-lever-knob"></div>
          <span id="mob-lever-val" class="mob-thr-val">0</span>
        </div>
        <button id="mob-hold" class="mob-btn mob-mini" title="Držet stávající rychlost">0 DRŽET</button>
        <button id="mob-step-dn" class="mob-btn mob-mini danger" title="Stupeň dolů">−</button>
      </div>
      <div class="mob-side mob-right">
        <button id="mob-doors" class="mob-btn">DVEŘE</button>
        <button id="mob-horn" class="mob-btn">HOUKAT</button>
        <button id="mob-arr" class="mob-btn">ARR</button>
        <button id="mob-lights" class="mob-btn">SVĚTLA</button>
        <button id="mob-cam" class="mob-btn">KAMERA</button>
        <button id="mob-ebrake" class="mob-btn mob-brake danger">STOP</button>
      </div>
    `;
    document.body.appendChild(this.root);

    // 2. Portrait-mode rotate prompt
    this.rotateOverlay = document.createElement('div');
    this.rotateOverlay.id = 'mobile-rotate-overlay';
    this.rotateOverlay.className = 'rotate-overlay';
    this.rotateOverlay.innerHTML = `
      <div class="rotate-card">
        <svg width="56" height="56" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
          <rect x="4" y="2" width="10" height="16" rx="2"/>
          <path d="M18 14v4a2 2 0 0 1-2 2h-4"/>
          <path d="m15 17 3-3 3 3"/>
        </svg>
        <strong>Otočte telefon na šířku</strong>
        <span>Kabina strojvedoucího je připravená pro ovládání dvěma palci na šířku.</span>
      </div>
    `;
    document.body.appendChild(this.rotateOverlay);

    // 3. One-tap mobile welcome / fullscreen / PWA install overlay
    const isStandalone =
      window.matchMedia('(display-mode: standalone)').matches ||
      Boolean((navigator as unknown as { standalone?: boolean }).standalone);
    const isIos = /iPad|iPhone|iPod/.test(navigator.userAgent);

    this.startOverlay = document.createElement('div');
    this.startOverlay.id = 'mobile-start-overlay';
    this.startOverlay.className = 'mobile-start-overlay hidden';
    this.startOverlay.innerHTML = `
      <div class="mobile-start-card">
        <img src="./icon-192.png" alt="CZ Rail 3D" width="58" height="58" style="margin:0 auto;border-radius:14px;" />
        <div class="mobile-start-title">CZ Rail 3D — Mobilní pult</div>
        <div class="mobile-start-sub">
          Vlevo tažením nebo tlačítky <b>+/−</b> ovládáte tah a brzdy (−4 až +4, <b>0</b> drží rychlost).
          Vpravo jsou dveře, houkačka, ARR, reflektory, kamera a rychlobrzda.
          Tažením po obrazu otáčíte venkovní kameru.
        </div>
        <div class="mobile-start-actions">
          <button id="mob-go-btn" class="bar-btn mob-go-btn">Spustit jízdu na celou obrazovku</button>
          <button id="mob-install-btn" class="bar-btn hidden">Nainstalovat aplikaci (PWA)</button>
          ${
            !isStandalone && isIos
              ? `<div style="font-size:11px;color:#94a3b8;">Tip pro iPhone/iPad: klepněte na <b>Sdílet → Přidat na plochu</b> pro celoobrazovkovou PWA aplikaci.</div>`
              : ''
          }
        </div>
      </div>
    `;
    document.body.appendChild(this.startOverlay);

    this.leverTrack = this.root.querySelector('#mob-lever-track') as HTMLElement;
    this.fillPos = this.root.querySelector('#mob-fill-pos') as HTMLElement;
    this.fillNeg = this.root.querySelector('#mob-fill-neg') as HTMLElement;
    this.leverKnob = this.root.querySelector('#mob-lever-knob') as HTMLElement;
    this.leverVal = this.root.querySelector('#mob-lever-val') as HTMLElement;
    this.doorsBtn = this.root.querySelector('#mob-doors') as HTMLButtonElement;
    this.arrBtn = this.root.querySelector('#mob-arr') as HTMLButtonElement;
    this.lightsBtn = this.root.querySelector('#mob-lights') as HTMLButtonElement;
    this.ebrakeBtn = this.root.querySelector('#mob-ebrake') as HTMLButtonElement;
    this.installBtn = this.startOverlay.querySelector('#mob-install-btn') as HTMLButtonElement;

    this.bindControls();
    this.bindPwaInstall();
  }

  private bindControls(): void {
    // Master controller vertical drag/tap (-4 at bottom .. +4 at top)
    let activePointerId: number | null = null;
    const applyPointerY = (clientY: number) => {
      const rect = this.leverTrack.getBoundingClientRect();
      if (rect.height < 10) return;
      const fracFromBottom = Math.max(0, Math.min(1, (rect.bottom - clientY) / rect.height));
      const notch = Math.round(fracFromBottom * 8) - 4; // -4..+4
      this.controls.setNotch(notch);
      this.syncUi();
    };

    this.leverTrack.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      this.callbacks.onEnableAudio();
      activePointerId = e.pointerId;
      this.leverTrack.setPointerCapture(e.pointerId);
      applyPointerY(e.clientY);
    });
    this.leverTrack.addEventListener('pointermove', (e) => {
      if (activePointerId !== e.pointerId) return;
      e.preventDefault();
      applyPointerY(e.clientY);
    });
    const endDrag = (e: PointerEvent) => {
      if (activePointerId === e.pointerId) activePointerId = null;
    };
    this.leverTrack.addEventListener('pointerup', endDrag);
    this.leverTrack.addEventListener('pointercancel', endDrag);

    (this.root.querySelector('#mob-step-up') as HTMLButtonElement).addEventListener('click', () => {
      this.callbacks.onEnableAudio();
      this.controls.stepNotch(1);
      this.syncUi();
    });
    (this.root.querySelector('#mob-step-dn') as HTMLButtonElement).addEventListener('click', () => {
      this.callbacks.onEnableAudio();
      this.controls.stepNotch(-1);
      this.syncUi();
    });
    (this.root.querySelector('#mob-hold') as HTMLButtonElement).addEventListener('click', () => {
      this.callbacks.onEnableAudio();
      this.controls.setNotch(0);
      this.syncUi();
    });

    this.doorsBtn.addEventListener('click', () => {
      this.callbacks.onEnableAudio();
      this.controls.toggleDoors();
      this.syncUi();
    });

    const hornBtn = this.root.querySelector('#mob-horn') as HTMLButtonElement;
    hornBtn.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      this.callbacks.onEnableAudio();
      hornBtn.setPointerCapture(e.pointerId);
      this.controls.state.horn = true;
      hornBtn.classList.add('active');
    });
    const releaseHorn = () => {
      this.controls.state.horn = false;
      hornBtn.classList.remove('active');
    };
    hornBtn.addEventListener('pointerup', releaseHorn);
    hornBtn.addEventListener('pointercancel', releaseHorn);

    this.arrBtn.addEventListener('click', () => {
      this.callbacks.onEnableAudio();
      this.controls.toggleArr();
      this.syncUi();
    });

    this.lightsBtn.addEventListener('click', () => {
      this.callbacks.onEnableAudio();
      this.controls.cycleHeadlights();
      this.syncUi();
    });

    (this.root.querySelector('#mob-cam') as HTMLButtonElement).addEventListener('click', () => {
      this.callbacks.onEnableAudio();
      this.callbacks.onCameraCycle();
    });

    this.ebrakeBtn.addEventListener('click', () => {
      this.callbacks.onEnableAudio();
      this.controls.toggleEmergencyBrake();
      this.syncUi();
    });

    (this.startOverlay.querySelector('#mob-go-btn') as HTMLButtonElement).addEventListener('click', () => {
      this.startDismissed = true;
      this.startOverlay.classList.add('hidden');
      this.callbacks.onEnableAudio();
      this.callbacks.onStartPlay?.();
      // Best-effort fullscreen + landscape lock on supported Android/Chrome browsers
      const docEl = document.documentElement;
      if (!document.fullscreenElement && docEl.requestFullscreen) {
        docEl.requestFullscreen().catch(() => {});
      }
      const orient = screen.orientation as unknown as { lock?: (o: string) => Promise<void> } | undefined;
      if (orient?.lock) {
        orient.lock('landscape').catch(() => {});
      }
    });
  }

  private bindPwaInstall(): void {
    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      this.deferredPrompt = e as BeforeInstallPromptEvent;
      this.installBtn.classList.remove('hidden');
    });

    window.addEventListener('appinstalled', () => {
      this.deferredPrompt = null;
      this.installBtn.classList.add('hidden');
    });

    this.installBtn.addEventListener('click', async () => {
      if (!this.deferredPrompt) return;
      await this.deferredPrompt.prompt();
      await this.deferredPrompt.userChoice;
      this.deferredPrompt = null;
      this.installBtn.classList.add('hidden');
    });
  }

  toggle(): boolean {
    this.setEnabled(!this.enabled);
    return this.enabled;
  }

  setEnabled(on: boolean, showWelcome = false): void {
    this.enabled = on;
    document.body.classList.toggle('mobile-mode', on);
    this.root.classList.toggle('hidden', !on);
    if (on && showWelcome && !this.startDismissed) {
      this.startOverlay.classList.remove('hidden');
    } else if (!on) {
      this.startOverlay.classList.add('hidden');
    }
    this.callbacks.onModeChange(on);
    if (on) this.syncUi();
  }

  syncUi(): void {
    if (!this.enabled) return;
    const st = this.controls.state;
    const n = st.notch; // -4..+4
    const pctFromBottom = ((n + 4) / 8) * 100; // 0..100%

    this.leverTrack.setAttribute('aria-valuenow', String(n));
    this.leverKnob.style.bottom = `calc(${pctFromBottom}% - 11px)`;

    if (n > 0) {
      this.fillPos.style.height = `${(n / 4) * 50}%`;
      this.fillNeg.style.height = '0%';
    } else if (n < 0) {
      this.fillPos.style.height = '0%';
      this.fillNeg.style.height = `${(-n / 4) * 50}%`;
    } else {
      this.fillPos.style.height = '0%';
      this.fillNeg.style.height = '0%';
    }

    if (st.arrEnabled) {
      this.leverVal.textContent = `ARR ${st.arrTargetKmh}`;
    } else if (n === 0) {
      this.leverVal.textContent = st.holdSpeedKmh > 0 ? `0·${st.holdSpeedKmh}` : '0';
    } else {
      this.leverVal.textContent = n > 0 ? `+${n}` : `−${-n}`;
    }

    this.doorsBtn.classList.toggle('active', st.doorsOpen);
    this.doorsBtn.textContent = st.doorsOpen ? 'DVEŘE ●' : 'DVEŘE';
    this.arrBtn.classList.toggle('active', st.arrEnabled);
    this.arrBtn.textContent = st.arrEnabled ? `ARR ${st.arrTargetKmh}` : 'ARR';
    this.lightsBtn.classList.toggle('active', st.headlights > 0);
    this.lightsBtn.textContent = st.headlights === 2 ? 'DÁLKOVÁ' : st.headlights === 1 ? 'TLUMENÁ' : 'SVĚTLA';
    this.ebrakeBtn.classList.toggle('active', st.emergencyBrake);
    this.ebrakeBtn.classList.toggle('blink', st.emergencyBrake);
  }
}
