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
 * Clean touch-screen cab desk overlay for phones & tablets:
 * - Left: vertical combined Traction / Brake master controller slider (+100% .. 0 .. -100%)
 * - Right: quick buttons for Doors, Horn, ARR, Camera, Emergency Brake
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
          <span class="mob-lbl">TAH / BRZDA</span>
          <input id="mob-lever" class="mob-vslider" type="range" min="-100" max="100" step="2" value="0" />
          <span id="mob-lever-val" class="mob-val">0%</span>
        </div>
        <button id="mob-coast" class="mob-btn">Výběh</button>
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
      this.controls.state.arrEnabled = false;
      this.controls.state.lever = Number(this.leverInput.value) / 100;
    });

    (this.root.querySelector('#mob-coast') as HTMLButtonElement).addEventListener('click', () => {
      this.controls.state.arrEnabled = false;
      this.controls.state.lever = 0;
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
    const pct = Math.round(this.controls.state.lever * 100);
    if (document.activeElement !== this.leverInput) {
      this.leverInput.value = String(pct);
    }
    this.leverLabel.textContent = pct > 0 ? `+${pct}%` : `${pct}%`;
    this.doorsBtn.classList.toggle('active', this.controls.state.doorsOpen);
    this.arrBtn.classList.toggle('active', this.controls.state.arrEnabled);
  }
}
