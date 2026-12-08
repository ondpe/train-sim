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

/**
 * Stepped discrete train master controller (-4..+4):
 * - W / ↑: step up +1 notch
 * - S / ↓: step down -1 notch
 * - Number keys 1..9: 1=-4 (full brake) .. 4=-1 (light brake), 5=0 (HOLD current speed), 6=+1 .. 9=+4 (full traction)
 * - 0 / X: jump directly to notch 0 (HOLD current speed)
 */
export class TrainControls {
  readonly state: TrainControlInputs = {
    notch: 0,
    holdSpeedKmh: 0,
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

  /** Cab look-around angular offsets controlled by right-mouse drag */
  cabYaw = 0;
  cabPitch = 0;

  private readonly keys = new Set<string>();
  private readonly targetEl: HTMLElement;
  private readonly callbacks: TrainControlCallbacks;
  private dragButton: -1 | 0 | 2 = -1;
  private lastMouseX = 0;
  private lastMouseY = 0;
  private lastRmbDownMs = 0;
  private rmbMovedPx = 0;
  private currentSpeedKmh = 0;
  private currentLineLimitKmh = 100;

  constructor(targetEl: HTMLElement, callbacks: TrainControlCallbacks) {
    this.targetEl = targetEl;
    this.callbacks = callbacks;
    this.bindEvents();
  }

  resetCabLook(): void {
    this.cabYaw = 0;
    this.cabPitch = 0;
  }

  resetForService(doorsOpen = true): void {
    this.state.notch = 0;
    this.state.holdSpeedKmh = 0;
    this.state.lever = 0;
    this.state.reverser = 1;
    this.state.emergencyBrake = false;
    this.state.doorsOpen = doorsOpen;
    this.state.pantographUp = true;
    this.state.headlights = 1;
    this.state.horn = false;
    this.state.arrEnabled = false;
    this.state.arrTargetKmh = 80;
    this.resetCabLook();
  }

  /** Set discrete controller notch in [-4..+4]; notch 0 locks & holds current speed */
  setNotch(nextNotch: number): void {
    const clamped = Math.max(-4, Math.min(4, Math.round(nextNotch)));
    if (clamped > 0 && this.state.emergencyBrake && this.currentSpeedKmh < 0.5) {
      this.state.emergencyBrake = false;
      this.callbacks.onClearSpad();
    }
    this.state.arrEnabled = false;
    this.state.notch = clamped;
    this.state.lever = clamped / 4;
    if (clamped === 0) {
      // Lock current speed so notch 0 holds speed smoothly (or 0 if standing still)
      this.state.holdSpeedKmh = this.currentSpeedKmh < 1.5 ? 0 : Math.round(this.currentSpeedKmh);
    }
  }

  stepNotch(delta: -1 | 1): void {
    if (this.state.arrEnabled) {
      this.state.arrTargetKmh = Math.max(10, Math.min(160, this.state.arrTargetKmh + delta * 5));
      return;
    }
    this.setNotch(this.state.notch + delta);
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
      this.state.notch = 0;
      this.state.lever = 0;
      this.state.holdSpeedKmh = snap;
    } else {
      this.setNotch(0);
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
      this.state.notch = -4;
      this.state.lever = -1;
    } else {
      this.setNotch(0);
      this.callbacks.onClearSpad();
    }
  }

  private bindEvents(): void {
    this.targetEl.addEventListener('contextmenu', (e) => {
      e.preventDefault();
    });
    this.targetEl.addEventListener('mousedown', (e) => {
      if (e.button === 1) {
        e.preventDefault();
        this.resetCabLook();
        return;
      }
      if (e.button !== 0 && e.button !== 2) return;
      if (e.button === 2) {
        e.preventDefault();
        const now = performance.now();
        if (now - this.lastRmbDownMs < 320 && this.rmbMovedPx < 6) {
          this.resetCabLook();
        }
        this.lastRmbDownMs = now;
        this.rmbMovedPx = 0;
      }
      this.dragButton = e.button as 0 | 2;
      this.lastMouseX = e.clientX;
      this.lastMouseY = e.clientY;
    });
    window.addEventListener('mousemove', (e) => {
      if (this.dragButton === -1) return;
      const dx = e.clientX - this.lastMouseX;
      const dy = e.clientY - this.lastMouseY;
      this.lastMouseX = e.clientX;
      this.lastMouseY = e.clientY;

      if (this.dragButton === 2) {
        this.rmbMovedPx += Math.hypot(dx, dy);
        // Right-mouse drag rotates cab look-around AND external orbit camera
        this.cabYaw = Math.max(-1.85, Math.min(1.85, this.cabYaw - dx * 0.0055));
        this.cabPitch = Math.max(-0.55, Math.min(0.65, this.cabPitch - dy * 0.0045));
        this.orbitYaw -= dx * 0.0065;
        this.orbitPitch = Math.max(0.05, Math.min(1.25, this.orbitPitch + dy * 0.0055));
      } else {
        this.orbitYaw -= dx * 0.0065;
        this.orbitPitch = Math.max(0.05, Math.min(1.25, this.orbitPitch + dy * 0.0055));
      }
    });
    window.addEventListener('mouseup', () => {
      this.dragButton = -1;
    });
    this.targetEl.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        this.orbitDist = Math.max(10, Math.min(140, this.orbitDist * (1 + Math.sign(e.deltaY) * 0.1)));
      },
      { passive: false },
    );

    // Touch orbit (1-finger drag) and pinch-to-zoom (2 fingers) on the 3D viewport
    let touchMode: 'none' | 'drag' | 'pinch' = 'none';
    let lastTouchX = 0;
    let lastTouchY = 0;
    let lastPinchDist = 0;

    this.targetEl.addEventListener(
      'touchstart',
      (e) => {
        if (e.touches.length === 1) {
          touchMode = 'drag';
          lastTouchX = e.touches[0].clientX;
          lastTouchY = e.touches[0].clientY;
        } else if (e.touches.length === 2) {
          touchMode = 'pinch';
          lastPinchDist = Math.hypot(
            e.touches[0].clientX - e.touches[1].clientX,
            e.touches[0].clientY - e.touches[1].clientY,
          );
        }
      },
      { passive: true },
    );

    this.targetEl.addEventListener(
      'touchmove',
      (e) => {
        if (touchMode === 'drag' && e.touches.length === 1) {
          const dx = e.touches[0].clientX - lastTouchX;
          const dy = e.touches[0].clientY - lastTouchY;
          lastTouchX = e.touches[0].clientX;
          lastTouchY = e.touches[0].clientY;
          this.orbitYaw -= dx * 0.0075;
          this.orbitPitch = Math.max(0.05, Math.min(1.25, this.orbitPitch + dy * 0.006));
        } else if (touchMode === 'pinch' && e.touches.length === 2) {
          const dist = Math.hypot(
            e.touches[0].clientX - e.touches[1].clientX,
            e.touches[0].clientY - e.touches[1].clientY,
          );
          if (lastPinchDist > 10 && dist > 10) {
            const ratio = lastPinchDist / dist;
            this.orbitDist = Math.max(10, Math.min(140, this.orbitDist * ratio));
          }
          lastPinchDist = dist;
        }
      },
      { passive: true },
    );

    this.targetEl.addEventListener(
      'touchend',
      (e) => {
        if (e.touches.length === 1) {
          touchMode = 'drag';
          lastTouchX = e.touches[0].clientX;
          lastTouchY = e.touches[0].clientY;
        } else {
          touchMode = 'none';
        }
      },
      { passive: true },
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

      // Discrete step up / down via W/S or ArrowUp/ArrowDown
      if (code === 'KeyW' || code === 'ArrowUp') {
        this.stepNotch(1);
        return;
      }
      if (code === 'KeyS' || code === 'ArrowDown') {
        this.stepNotch(-1);
        return;
      }

      // Number keys 1..9: 5 = hold speed (0), 6..9 = traction (+1..+4), 4..1 = brakes (-1..-4)
      const digitMatch = /^(?:Digit|Numpad)([1-9])$/.exec(code);
      if (digitMatch) {
        const n = Number(digitMatch[1]);
        this.setNotch(n - 5);
        return;
      }

      // 0 / X: Hold current speed (notch 0)
      if (code === 'KeyX' || code === 'Digit0' || code === 'Numpad0') {
        this.setNotch(0);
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
      this.dragButton = -1;
    });
  }

  update(dt: number, speedKmh: number, lineLimitKmh: number): void {
    this.currentSpeedKmh = speedKmh;
    this.currentLineLimitKmh = lineLimitKmh;

    // Orbit rotation via A/D or Left/Right arrow keys
    const left = this.keys.has('KeyA') || this.keys.has('ArrowLeft');
    const right = this.keys.has('KeyD') || this.keys.has('ArrowRight');
    if (left) this.orbitYaw += dt * 1.4;
    if (right) this.orbitYaw -= dt * 1.4;
  }
}
