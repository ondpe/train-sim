import type { TrainControls } from './trainControls';

export function detectTouchDevice(): boolean {
  return (
    'ontouchstart' in window ||
    navigator.maxTouchPoints > 0 ||
    window.matchMedia('(pointer: coarse)').matches
  );
}

export interface MobileTrainCallbacks {
  onEnableAudio: () => void;
  onModeChange: (enabled: boolean) => void;
  onCameraCycle: () => void;
}

/**
 * Clean touch-screen cab desk overlay with stepped notches (-4..+4, 0 = HOLD speed)
 */
export class MobileTrainController {
  private readonly controls: TrainControls;
  private readonly callbacks: MobileTrainCallbacks;
  private readonly root: HTMLElement;
  private readonly leverInput: HTMLInputElement;
  private readonly leverLabel: HTMLElement;
  private readonly doorsBtn: HTMLButtonElement;
  private readonly arrBtn: HTMLButtonElement;
  enabled = false;

  constructor(controls: TrainControls, callbacks: MobileTrainCallbacks) {
    this.controls = controls;
    this.callbacks = callbacks;

    document.getElementById('mobile-cockpit')?.remove();
    this.root = document.createElement('div');
    this.root.id = 'mobile-cockpit';
    this.root.className = 'mobile-cockpit hidden';
    this.root.innerHTML = `
      <div class="mob-panel mob-left">
        <div class="mob-slider-wrap">
          <span class="mob-lbl">STUPEŇ (-4..+4)</span>
          <input id="mob-lever" class="mob-vslider" type="range" min="-4" max="4" step="1" value="0" />
          <span id="mob-lever-val" class="mob-val">0 HOLD</span>
        </div>
        <button id="mob-hold" class="mob-btn">0 Držet</button>
      </div>
      <div class="mob-panel mob-right">
        <button id="mob-doors" class="mob-btn">Dveře</button>
        <button id="mob-horn" class="mob-btn">Houkačka</button>
        <button id="mob-arr" class="mob-btn">ARR</button>
        <button id="mob-cam" class="mob-btn">Kamera</button>
        <button id="mob-ebrake" class="mob-btn mob-danger">STOP</button>
      </div>
    `;
    document.body.appendChild(this.root);

    this.leverInput = this.root.querySelector('#mob-lever') as HTMLInputElement;
    this.leverLabel = this.root.querySelector('#mob-lever-val') as HTMLElement;
    this.doorsBtn = this.root.querySelector('#mob-doors') as HTMLButtonElement;
    this.arrBtn = this.root.querySelector('#mob-arr') as HTMLButtonElement;

    this.leverInput.addEventListener('input', () => {
      this.callbacks.onEnableAudio();
      this.controls.setNotch(Number(this.leverInput.value));
    });

    (this.root.querySelector('#mob-hold') as HTMLButtonElement).addEventListener('click', () => {
      this.controls.setNotch(0);
    });

    this.doorsBtn.addEventListener('click', () => {
      this.callbacks.onEnableAudio();
      this.controls.toggleDoors();
    });

    const hornBtn = this.root.querySelector('#mob-horn') as HTMLButtonElement;
    hornBtn.addEventListener('pointerdown', () => {
      this.callbacks.onEnableAudio();
      this.controls.state.horn = true;
    });
    hornBtn.addEventListener('pointerup', () => {
      this.controls.state.horn = false;
    });
    hornBtn.addEventListener('pointerleave', () => {
      this.controls.state.horn = false;
    });

    this.arrBtn.addEventListener('click', () => this.controls.toggleArr());
    (this.root.querySelector('#mob-cam') as HTMLButtonElement).addEventListener('click', () =>
      this.callbacks.onCameraCycle(),
    );
    (this.root.querySelector('#mob-ebrake') as HTMLButtonElement).addEventListener('click', () =>
      this.controls.toggleEmergencyBrake(),
    );
  }

  toggle(): boolean {
    this.setEnabled(!this.enabled);
    return this.enabled;
  }

  setEnabled(on: boolean): void {
    this.enabled = on;
    this.root.classList.toggle('hidden', !on);
    this.callbacks.onModeChange(on);
  }

  syncUi(): void {
    if (!this.enabled) return;
    const n = this.controls.state.notch;
    if (document.activeElement !== this.leverInput) {
      this.leverInput.value = String(n);
    }
    this.leverLabel.textContent = n === 0 ? `0 (${this.controls.state.holdSpeedKmh})` : n > 0 ? `+${n}` : String(n);
    this.doorsBtn.classList.toggle('active', this.controls.state.doorsOpen);
    this.arrBtn.classList.toggle('active', this.controls.state.arrEnabled);
  }
}
