import type { TrainControlInputs } from '../physics/trainPhysics';

export type CameraMode = 'cab' | 'orbit' | 'trackside';

export interface TrainControlCallbacks {
  onPauseToggle: () => void;
  onReset: () => void;
  onNavMapToggle: () => void;
  onCameraCycle: () => void;
  onSkipWait: () => void;
  onClearSpad: () => void;
}

export class TrainControls {
  readonly state: TrainControlInputs = {
    lever: 0,
    reverser: 1,
    emergencyBrake: false,
    doorsOpen: true,
    pantographUp: true,
    headlights: 1,
    horn: false,
    arrEnabled: false,
    arrTargetKmh: 80,
  };

  /** External orbit camera spherical offsets controlled by mouse drag + wheel */
  orbitYaw = 0.52;
  orbitPitch = 0.24;
  orbitDist = 34;

  private readonly keys = new Set<string>();
  private readonly targetEl: HTMLElement;
  private readonly callbacks: TrainControlCallbacks;
  private dragging = false;
  private lastMouseX = 0;
  private lastMouseY = 0;
  private currentSpeedKmh = 0;
  private currentLineLimitKmh = 100;

  constructor(targetEl: HTMLElement, callbacks: TrainControlCallbacks) {
    this.targetEl = targetEl;
    this.callbacks = callbacks;
    this.bindEvents();
  }

  resetForService(doorsOpen = true): void {
    this.state.lever = 0;
    this.state.reverser = 1;
    this.state.emergencyBrake = false;
    this.state.doorsOpen = doorsOpen;
    this.state.pantographUp = true;
    this.state.headlights = 1;
    this.state.horn = false;
    this.state.arrEnabled = false;
    this.state.arrTargetKmh = 80;
  }

  toggleDoors(): void {
    if (this.currentSpeedKmh < 1.5 || this.state.doorsOpen) {
      this.state.doorsOpen = !this.state.doorsOpen;
    }
  }

  togglePantograph(): void {
    this.state.pantographUp = !this.state.pantographUp;
  }

  cycleHeadlights(): void {
    this.state.headlights = ((this.state.headlights + 1) % 3) as 0 | 1 | 2;
  }

  toggleArr(): void {
    this.state.arrEnabled = !this.state.arrEnabled;
    if (this.state.arrEnabled) {
      const snap = Math.max(20, Math.min(this.currentLineLimitKmh, Math.round(Math.max(this.currentSpeedKmh, 40) / 5) * 5));
      this.state.arrTargetKmh = snap;
      this.state.lever = 0;
    }
  }

  cycleReverser(): void {
    if (this.currentSpeedKmh > 1.2) return;
    this.state.reverser = this.state.reverser === 1 ? 0 : this.state.reverser === 0 ? -1 : 1;
  }

  toggleEmergencyBrake(): void {
    this.state.emergencyBrake = !this.state.emergencyBrake;
    if (this.state.emergencyBrake) {
      this.state.arrEnabled = false;
      this.state.lever = -1;
    } else {
      this.state.lever = 0;
      this.callbacks.onClearSpad();
    }
  }

  private bindEvents(): void {
    this.targetEl.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      this.dragging = true;
      this.lastMouseX = e.clientX;
      this.lastMouseY = e.clientY;
    });
    window.addEventListener('mousemove', (e) => {
      if (!this.dragging) return;
      const dx = e.clientX - this.lastMouseX;
      const dy = e.clientY - this.lastMouseY;
      this.lastMouseX = e.clientX;
      this.lastMouseY = e.clientY;
      this.orbitYaw -= dx * 0.0065;
      this.orbitPitch = Math.max(0.05, Math.min(1.25, this.orbitPitch + dy * 0.0055));
    });
    window.addEventListener('mouseup', () => {
      this.dragging = false;
    });
    this.targetEl.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        this.orbitDist = Math.max(10, Math.min(140, this.orbitDist * (1 + Math.sign(e.deltaY) * 0.1)));
      },
      { passive: false },
    );

    window.addEventListener('keydown', (e) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA') return;

      const code = e.code;
      this.keys.add(code);

      if (code === 'Space' || code === 'ArrowUp' || code === 'ArrowDown' || code === 'ArrowLeft' || code === 'ArrowRight') {
        e.preventDefault();
      }
      if (code === 'KeyH') {
        this.state.horn = true;
      }

      if (e.repeat) return;

      if (code === 'KeyX' || code === 'Digit0' || code === 'Numpad0') {
        this.state.lever = 0;
        this.state.arrEnabled = false;
      } else if (code === 'Space') {
        this.toggleEmergencyBrake();
      } else if (code === 'KeyO') {
        this.toggleDoors();
      } else if (code === 'KeyU') {
        this.togglePantograph();
      } else if (code === 'KeyL') {
        this.cycleHeadlights();
      } else if (code === 'KeyK') {
        this.toggleArr();
      } else if (code === 'KeyR') {
        this.cycleReverser();
      } else if (code === 'KeyC') {
        this.callbacks.onCameraCycle();
      } else if (code === 'KeyN') {
        this.callbacks.onNavMapToggle();
      } else if (code === 'KeyT') {
        this.callbacks.onSkipWait();
      } else if (code === 'KeyP') {
        this.callbacks.onPauseToggle();
      } else if (code === 'Backspace') {
        this.callbacks.onReset();
      } else if (this.state.arrEnabled && (code === 'KeyW' || code === 'ArrowUp')) {
        this.state.arrTargetKmh = Math.min(160, this.state.arrTargetKmh + 5);
      } else if (this.state.arrEnabled && (code === 'KeyS' || code === 'ArrowDown')) {
        this.state.arrTargetKmh = Math.max(10, this.state.arrTargetKmh - 5);
      }
    });

    window.addEventListener('keyup', (e) => {
      this.keys.delete(e.code);
      if (e.code === 'KeyH') {
        this.state.horn = false;
      }
    });

    window.addEventListener('blur', () => {
      this.keys.clear();
      this.state.horn = false;
      this.dragging = false;
    });
  }

  update(dt: number, speedKmh: number, lineLimitKmh: number): void {
    this.currentSpeedKmh = speedKmh;
    this.currentLineLimitKmh = lineLimitKmh;

    const up = this.keys.has('KeyW') || this.keys.has('ArrowUp');
    const down = this.keys.has('KeyS') || this.keys.has('ArrowDown');

    if (!this.state.arrEnabled) {
      if (up && !down) {
        if (this.state.emergencyBrake && speedKmh < 0.5) {
          this.state.emergencyBrake = false;
          this.callbacks.onClearSpad();
        }
        this.state.lever = Math.min(1, this.state.lever + dt * 0.95);
      } else if (down && !up) {
        this.state.lever = Math.max(-1, this.state.lever - dt * 1.05);
      }
    }

    // Orbit rotation via A/D or Left/Right arrow keys
    const left = this.keys.has('KeyA') || this.keys.has('ArrowLeft');
    const right = this.keys.has('KeyD') || this.keys.has('ArrowRight');
    if (left) this.orbitYaw += dt * 1.4;
    if (right) this.orbitYaw -= dt * 1.4;
  }
}
