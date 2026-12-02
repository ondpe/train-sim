import type { TrainControlInputs, TrainTelemetry } from '../physics/trainPhysics';
import { formatClockHM, formatClockSec, type TimetableSnapshot } from '../rail/timetable';
import type { TrainSpec } from '../trains/types';

const SVG_NS = 'http://www.w3.org/2000/svg';

function el<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | number>,
  text?: string,
): SVGElementTagNameMap[K] {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    node.setAttribute(k, String(v));
  }
  if (text !== undefined) node.textContent = text;
  return node;
}

function polar(cx: number, cy: number, r: number, degFromTop: number): [number, number] {
  const rad = ((degFromTop - 90) * Math.PI) / 180;
  return [cx + r * Math.cos(rad), cy + r * Math.sin(rad)];
}

function arcPath(cx: number, cy: number, r: number, startDeg: number, endDeg: number): string {
  const [x1, y1] = polar(cx, cy, r, startDeg);
  const [x2, y2] = polar(cx, cy, r, endDeg);
  const large = endDeg - startDeg > 180 ? 1 : 0;
  return `M ${x1.toFixed(1)} ${y1.toFixed(1)} A ${r} ${r} 0 ${large} 1 ${x2.toFixed(1)} ${y2.toFixed(1)}`;
}

export interface DeskActionCallbacks {
  onToggleDoors: () => void;
  onTogglePantograph: () => void;
  onToggleArr: () => void;
  onCycleHeadlights: () => void;
  onToggleEmergencyBrake: () => void;
  onSkipWait: () => void;
}

/**
 * Pure SVG Train Driver's Desk (Pult strojvedoucího Škoda RegioPanter) + Timetable Panel:
 * - Tachometer (0–160 km/h) with live line speed limit marker & ARR target bug
 * - Traction / Brake effort gauge (kN)
 * - Brake pipe (HP) & Brake cylinder (BV) dual-needle manometer (bar)
 * - Cab Signal Repeater (Návěstní opakovač) + Line Voltage (kV) + Grade (‰)
 * - Interactive status badges & Timetable Card (Jízdní řád)
 */
export class TrainInstrumentPanel {
  private readonly container: HTMLElement;
  private readonly timetableEl: HTMLElement;
  private readonly callbacks: DeskActionCallbacks;
  private spec: TrainSpec;

  private spdNeedle!: SVGLineElement;
  private spdLimitMarker!: SVGLineElement;
  private spdArrBug!: SVGCircleElement;
  private spdText!: SVGTextElement;
  private spdLimitText!: SVGTextElement;

  private effNeedle!: SVGLineElement;
  private effText!: SVGTextElement;
  private effModeText!: SVGTextElement;

  private bpNeedle!: SVGLineElement;
  private bcNeedle!: SVGLineElement;
  private bpText!: SVGTextElement;

  private sigLampG!: SVGCircleElement;
  private sigLampY!: SVGCircleElement;
  private sigLampR!: SVGCircleElement;
  private sigDistText!: SVGTextElement;
  private sigVoltText!: SVGTextElement;
  private sigGradeText!: SVGTextElement;

  private statusEl!: HTMLElement;
  private lastStatusSig = '';
  private lastTimetableHtml = '';

  constructor(
    container: HTMLElement,
    timetableEl: HTMLElement,
    spec: TrainSpec,
    callbacks: DeskActionCallbacks,
  ) {
    this.container = container;
    this.timetableEl = timetableEl;
    this.spec = spec;
    this.callbacks = callbacks;
    this.render();
  }

  setTrain(spec: TrainSpec): void {
    this.spec = spec;
    this.render();
  }

  private render(): void {
    this.container.innerHTML = '';

    const status = document.createElement('div');
    status.className = 'status-strip';
    this.statusEl = status;
    this.container.appendChild(status);

    const row = document.createElement('div');
    row.className = 'dial-row';
    row.appendChild(this.buildSpeedometer());
    row.appendChild(this.buildEffortDial());
    row.appendChild(this.buildBrakeManometer());
    row.appendChild(this.buildSignalRepeater());
    this.container.appendChild(row);
  }

  private createDialShell(title: string): { svg: SVGSVGElement; g: SVGGElement } {
    const svg = el('svg', { viewBox: '0 0 120 120', class: 'dial-svg' });
    svg.appendChild(el('circle', { cx: 60, cy: 60, r: 57, fill: '#11161d', stroke: '#3a4654', 'stroke-width': 3 }));
    svg.appendChild(el('circle', { cx: 60, cy: 60, r: 53, fill: '#0b0f14', stroke: '#232c37', 'stroke-width': 1 }));
    svg.appendChild(
      el('text', { x: 60, y: 23, fill: '#8ba0b5', 'font-size': 6.6, 'text-anchor': 'middle', 'font-weight': '700' }, title),
    );
    const g = el('g', {});
    svg.appendChild(g);
    return { svg, g };
  }

  private speedToDeg(kmh: number): number {
    const maxSpd = Math.max(160, this.spec.maxSpeedKmh);
    // 220 deg (bottom-left) clockwise to 500 deg (bottom-right) -> 280 deg sweep
    return 220 + (Math.max(0, Math.min(maxSpd, kmh)) / maxSpd) * 280;
  }

  private buildSpeedometer(): SVGSVGElement {
    const { svg, g } = this.createDialShell('RYCHLOST KM/H');
    const maxSpd = Math.max(160, this.spec.maxSpeedKmh);

    g.appendChild(
      el('path', {
        d: arcPath(60, 60, 46, 220, 500),
        fill: 'none',
        stroke: '#1e293b',
        'stroke-width': 4,
      }),
    );

    for (let v = 0; v <= maxSpd; v += 10) {
      const deg = this.speedToDeg(v);
      const major = v % 20 === 0;
      const [x1, y1] = polar(60, 60, major ? 40 : 44, deg);
      const [x2, y2] = polar(60, 60, 50, deg);
      g.appendChild(el('line', { x1, y1, x2, y2, stroke: '#dce6f2', 'stroke-width': major ? 1.5 : 0.8 }));
      if (major) {
        const [tx, ty] = polar(60, 60, 32, deg);
        g.appendChild(
          el('text', { x: tx, y: ty + 2.8, fill: '#d8e3ee', 'font-size': 7.5, 'text-anchor': 'middle' }, String(v)),
        );
      }
    }

    // Dynamic line speed limit marker (red tick)
    this.spdLimitMarker = el('line', {
      x1: 60,
      y1: 11,
      x2: 60,
      y2: 20,
      stroke: '#facc15',
      'stroke-width': 3.2,
      'stroke-linecap': 'round',
    });
    g.appendChild(this.spdLimitMarker);

    // Dynamic ARR cruise target bug (cyan dot)
    this.spdArrBug = el('circle', { cx: 60, cy: 13, r: 3.3, fill: '#38bdf8', opacity: 0 });
    g.appendChild(this.spdArrBug);

    this.spdText = el(
      'text',
      { x: 60, y: 86, fill: '#6df5a0', 'font-size': 14, 'font-weight': '700', 'text-anchor': 'middle', 'font-family': 'monospace' },
      '0',
    );
    this.spdLimitText = el(
      'text',
      { x: 60, y: 98, fill: '#facc15', 'font-size': 7.5, 'text-anchor': 'middle', 'font-family': 'monospace' },
      'MAX 120',
    );
    g.append(this.spdText, this.spdLimitText);

    this.spdNeedle = el('line', {
      x1: 60,
      y1: 66,
      x2: 60,
      y2: 18,
      stroke: '#ffffff',
      'stroke-width': 2.4,
      'stroke-linecap': 'round',
    });
    g.appendChild(this.spdNeedle);
    g.appendChild(el('circle', { cx: 60, cy: 60, r: 4.5, fill: '#475569', stroke: '#cbd5e1', 'stroke-width': 1 }));
    return svg;
  }

  private buildEffortDial(): SVGSVGElement {
    const { svg, g } = this.createDialShell('TAH / BRZDA');
    // Left amber/red brake arc (-115..0 deg), Right green/cyan traction arc (0..+115 deg)
    g.appendChild(el('path', { d: arcPath(60, 60, 45, 245, 360), fill: 'none', stroke: '#ef4444', 'stroke-width': 4 }));
    g.appendChild(el('path', { d: arcPath(60, 60, 45, 0, 115), fill: 'none', stroke: '#22c55e', 'stroke-width': 4 }));

    for (let p = -100; p <= 100; p += 25) {
      const deg = (p / 100) * 115;
      const major = p % 50 === 0;
      const [x1, y1] = polar(60, 60, major ? 39 : 43, deg);
      const [x2, y2] = polar(60, 60, 49, deg);
      g.appendChild(el('line', { x1, y1, x2, y2, stroke: '#dce6f2', 'stroke-width': major ? 1.5 : 0.8 }));
    }
    g.appendChild(el('text', { x: 25, y: 78, fill: '#f87171', 'font-size': 7, 'font-weight': '700' }, 'BRZ'));
    g.appendChild(el('text', { x: 82, y: 78, fill: '#4ade80', 'font-size': 7, 'font-weight': '700' }, 'TAH'));

    this.effText = el(
      'text',
      { x: 60, y: 88, fill: '#e2ebf5', 'font-size': 11.5, 'font-weight': '700', 'text-anchor': 'middle', 'font-family': 'monospace' },
      '0 kN',
    );
    this.effModeText = el(
      'text',
      { x: 60, y: 100, fill: '#94a3b8', 'font-size': 7.2, 'text-anchor': 'middle', 'font-family': 'monospace' },
      'VÝBĚH',
    );
    g.append(this.effText, this.effModeText);

    this.effNeedle = el('line', {
      x1: 60,
      y1: 65,
      x2: 60,
      y2: 19,
      stroke: '#38bdf8',
      'stroke-width': 2.4,
      'stroke-linecap': 'round',
    });
    g.appendChild(this.effNeedle);
    g.appendChild(el('circle', { cx: 60, cy: 60, r: 4.2, fill: '#475569', stroke: '#cbd5e1', 'stroke-width': 1 }));
    return svg;
  }

  private buildBrakeManometer(): SVGSVGElement {
    const { svg, g } = this.createDialShell('BRZDY BAR');
    // 0..6 bar -> 225..495 deg
    const barToDeg = (bar: number) => 225 + (Math.max(0, Math.min(6, bar)) / 6) * 270;

    g.appendChild(el('path', { d: arcPath(60, 60, 46, barToDeg(4.6), barToDeg(5.3)), fill: 'none', stroke: '#22c55e', 'stroke-width': 3.5 }));
    g.appendChild(el('path', { d: arcPath(60, 60, 46, barToDeg(0), barToDeg(3.2)), fill: 'none', stroke: '#ef4444', 'stroke-width': 3.5 }));

    for (let b = 0; b <= 6; b++) {
      const deg = barToDeg(b);
      const [x1, y1] = polar(60, 60, 40, deg);
      const [x2, y2] = polar(60, 60, 49, deg);
      g.appendChild(el('line', { x1, y1, x2, y2, stroke: '#dce6f2', 'stroke-width': 1.4 }));
      const [tx, ty] = polar(60, 60, 32, deg);
      g.appendChild(el('text', { x: tx, y: ty + 2.8, fill: '#cbd5e1', 'font-size': 7.8, 'text-anchor': 'middle' }, String(b)));
    }

    this.bpText = el(
      'text',
      { x: 60, y: 92, fill: '#e2ebf5', 'font-size': 8.2, 'text-anchor': 'middle', 'font-family': 'monospace' },
      'HP 5.0 | BV 0.0',
    );
    g.appendChild(this.bpText);

    this.bcNeedle = el('line', { x1: 60, y1: 64, x2: 60, y2: 24, stroke: '#ef4444', 'stroke-width': 2.2, 'stroke-linecap': 'round' });
    this.bpNeedle = el('line', { x1: 60, y1: 64, x2: 60, y2: 19, stroke: '#facc15', 'stroke-width': 2.0, 'stroke-linecap': 'round' });
    g.append(this.bcNeedle, this.bpNeedle);
    g.appendChild(el('circle', { cx: 60, cy: 60, r: 4.2, fill: '#475569', stroke: '#cbd5e1', 'stroke-width': 1 }));
    return svg;
  }

  private buildSignalRepeater(): SVGSVGElement {
    const { svg, g } = this.createDialShell('NÁVĚST / TRAŤ');

    // Mini signal head inside dial
    g.appendChild(el('rect', { x: 24, y: 31, width: 22, height: 54, rx: 6, fill: '#18202a', stroke: '#475569', 'stroke-width': 1.2 }));
    this.sigLampY = el('circle', { cx: 35, cy: 43, r: 5.2, fill: '#222b35' });
    this.sigLampG = el('circle', { cx: 35, cy: 58, r: 5.2, fill: '#222b35' });
    this.sigLampR = el('circle', { cx: 35, cy: 73, r: 5.2, fill: '#222b35' });
    g.append(this.sigLampY, this.sigLampG, this.sigLampR);

    this.sigDistText = el('text', { x: 77, y: 46, fill: '#e2ebf5', 'font-size': 9.5, 'font-weight': '700', 'text-anchor': 'middle', 'font-family': 'monospace' }, '--- m');
    this.sigVoltText = el('text', { x: 77, y: 64, fill: '#38bdf8', 'font-size': 9.2, 'font-weight': '700', 'text-anchor': 'middle', 'font-family': 'monospace' }, '3.0 kV');
    this.sigGradeText = el('text', { x: 77, y: 80, fill: '#cbd5e1', 'font-size': 8.5, 'text-anchor': 'middle', 'font-family': 'monospace' }, '0.0 ‰');
    g.append(this.sigDistText, this.sigVoltText, this.sigGradeText);

    return svg;
  }

  update(telemetry: TrainTelemetry, inputs: TrainControlInputs, tt: TimetableSnapshot): void {
    // 1. Speedometer
    const spdDeg = this.speedToDeg(telemetry.speedKmh);
    this.spdNeedle.setAttribute('transform', `rotate(${spdDeg.toFixed(1)} 60 60)`);
    this.spdText.textContent = String(Math.round(telemetry.speedKmh));
    this.spdText.setAttribute('fill', telemetry.overspeed ? '#f87171' : '#6df5a0');

    const limDeg = this.speedToDeg(telemetry.maxLineSpeedKmh);
    this.spdLimitMarker.setAttribute('transform', `rotate(${limDeg.toFixed(1)} 60 60)`);
    this.spdLimitText.textContent = `MAX ${telemetry.maxLineSpeedKmh}`;

    const holdBugKmh = inputs.arrEnabled
      ? inputs.arrTargetKmh
      : inputs.notch === 0 && inputs.holdSpeedKmh >= 2
        ? inputs.holdSpeedKmh
        : 0;
    if (holdBugKmh > 0) {
      const arrDeg = this.speedToDeg(holdBugKmh);
      const [ax, ay] = polar(60, 60, 46, arrDeg);
      this.spdArrBug.setAttribute('cx', ax.toFixed(1));
      this.spdArrBug.setAttribute('cy', ay.toFixed(1));
      this.spdArrBug.setAttribute('opacity', '1');
    } else {
      this.spdArrBug.setAttribute('opacity', '0');
    }

    // 2. Effort dial (shows discrete notch -4..+4 and 0 = speed hold!)
    const effDeg = telemetry.effortFrac * 115;
    this.effNeedle.setAttribute('transform', `rotate(${effDeg.toFixed(1)} 60 60)`);
    const kn = telemetry.effortFrac >= 0 ? telemetry.tractiveEffortKn : telemetry.brakeForceKn;
    this.effText.textContent = `${Math.round(kn)} kN`;
    if (inputs.emergencyBrake || telemetry.spadTripped) {
      this.effModeText.textContent = 'RYCHLOBRZDA';
      this.effModeText.setAttribute('fill', '#f87171');
    } else if (inputs.arrEnabled) {
      this.effModeText.textContent = `ARR ${inputs.arrTargetKmh}`;
      this.effModeText.setAttribute('fill', '#38bdf8');
    } else if (inputs.notch > 0) {
      this.effModeText.textContent = `TAH +${inputs.notch}`;
      this.effModeText.setAttribute('fill', '#4ade80');
    } else if (inputs.notch < 0) {
      this.effModeText.textContent = `BRZDA ${inputs.notch}`;
      this.effModeText.setAttribute('fill', '#fbbf24');
    } else if (inputs.holdSpeedKmh >= 2) {
      this.effModeText.textContent = `0 • DRŽÍ ${inputs.holdSpeedKmh}`;
      this.effModeText.setAttribute('fill', '#38bdf8');
    } else {
      this.effModeText.textContent = '0 • STOJÍ';
      this.effModeText.setAttribute('fill', '#94a3b8');
    }

    // 3. Brake pressures
    const barToDeg = (bar: number) => 225 + (Math.max(0, Math.min(6, bar)) / 6) * 270;
    this.bpNeedle.setAttribute('transform', `rotate(${barToDeg(telemetry.brakePipeBar).toFixed(1)} 60 60)`);
    this.bcNeedle.setAttribute('transform', `rotate(${barToDeg(telemetry.brakeCylBar).toFixed(1)} 60 60)`);
    this.bpText.textContent = `HP ${telemetry.brakePipeBar.toFixed(1)} | BV ${telemetry.brakeCylBar.toFixed(1)}`;

    // 4. Signal Repeater & Voltage/Grade
    const asp = tt.nextSignal?.aspect ?? 'green';
    this.sigLampG.setAttribute('fill', asp === 'green' ? '#22ff77' : '#222b35');
    this.sigLampY.setAttribute('fill', asp === 'yellow' ? '#ffd026' : '#222b35');
    this.sigLampR.setAttribute('fill', asp === 'red' ? '#ff3030' : '#222b35');
    this.sigDistText.textContent = tt.nextSignal
      ? tt.nextSignal.distM >= 1000
        ? `${(tt.nextSignal.distM / 1000).toFixed(1)} km`
        : `${Math.round(tt.nextSignal.distM)} m`
      : '---';
    if (telemetry.propulsion === 'diesel') {
      this.sigVoltText.textContent = `${Math.round(telemetry.engineRpm)} RPM`;
      this.sigVoltText.setAttribute('fill', '#fbbf24');
    } else {
      this.sigVoltText.textContent = telemetry.lineVoltageKv > 0.5 ? `${telemetry.lineVoltageKv.toFixed(1)} kV` : '0.0 kV';
      this.sigVoltText.setAttribute('fill', telemetry.lineVoltageKv > 0.5 ? '#38bdf8' : '#f87171');
    }
    const gSign = telemetry.gradePermille > 0.2 ? '+' : '';
    this.sigGradeText.textContent = `${gSign}${telemetry.gradePermille.toFixed(1)} ‰`;

    // 5. Interactive status strip badges
    const rpmBucket = Math.round(telemetry.engineRpm / 50);
    const statusSig = [
      telemetry.propulsion,
      telemetry.linePowered ? 1 : 0,
      rpmBucket,
      inputs.notch,
      inputs.holdSpeedKmh,
      inputs.reverser,
      inputs.doorsOpen ? 1 : 0,
      Math.round(telemetry.doorOpenFrac * 10),
      inputs.pantographUp ? 1 : 0,
      inputs.arrEnabled ? inputs.arrTargetKmh : 0,
      inputs.headlights,
      inputs.emergencyBrake ? 1 : 0,
      telemetry.wheelSlip ? 1 : 0,
      telemetry.spadTripped ? 1 : 0,
      telemetry.overspeed ? 1 : 0,
      Math.round(telemetry.km * 10),
    ].join('|');

    if (statusSig !== this.lastStatusSig) {
      this.lastStatusSig = statusSig;
      const revTxt = inputs.reverser === 1 ? 'VPŘED' : inputs.reverser === -1 ? 'VZAD' : 'NEUTRÁL';
      const hlTxt = inputs.headlights === 2 ? 'DÁLK' : inputs.headlights === 1 ? 'TLUM' : 'VYP';
      const notchTxt =
        inputs.notch > 0
          ? `ST. +${inputs.notch}`
          : inputs.notch < 0
            ? `ST. ${inputs.notch}`
            : inputs.holdSpeedKmh >= 2
              ? `ST. 0 (DRŽÍ ${inputs.holdSpeedKmh})`
              : 'ST. 0';
      const notchCls = inputs.notch > 0 ? 'ok' : inputs.notch < 0 ? 'warn' : 'info';
      const powerBadge =
        telemetry.propulsion === 'diesel'
          ? `<span class="badge ok">MTU ${Math.round(telemetry.engineRpm / 50) * 50} RPM</span>`
          : `<button class="badge clickable ${inputs.pantographUp ? 'ok' : 'danger'}" data-act="panto">SBĚRAČ ${inputs.pantographUp ? 'NAHOŘE' : 'DOLE'} [U]</button>`;
      const noCatenaryBadge =
        telemetry.propulsion === 'electric' && inputs.pantographUp && !telemetry.linePowered
          ? `<span class="badge danger blink">BEZ TROLEJE</span>`
          : '';
      this.statusEl.innerHTML = `
        <span class="badge info">km ${telemetry.km.toFixed(1)}</span>
        <span class="badge ${notchCls}">${notchTxt}</span>
        <span class="badge ${inputs.reverser === 0 ? 'warn' : 'ok'}">SMĚR ${revTxt}</span>
        <button class="badge clickable ${inputs.doorsOpen ? 'warn' : 'ok'}" data-act="doors">DVEŘE ${inputs.doorsOpen ? 'OTEVŘ.' : 'ZAVŘ.'} [O]</button>
        ${powerBadge}
        ${noCatenaryBadge}
        <button class="badge clickable ${inputs.arrEnabled ? 'info' : 'muted'}" data-act="arr">ARR ${inputs.arrEnabled ? `${inputs.arrTargetKmh}` : 'VYP'} [K]</button>
        <button class="badge clickable ${inputs.headlights > 0 ? 'ok' : 'muted'}" data-act="lights">SVĚTLA ${hlTxt} [L]</button>
        ${inputs.emergencyBrake || telemetry.spadTripped ? `<button class="badge clickable danger blink" data-act="ebrake">${telemetry.spadTripped ? 'SPAD — STŮJ!' : 'RYCHLOBRZDA'} [Space]</button>` : ''}
        ${telemetry.wheelSlip ? `<span class="badge warn blink">PROKLUZ</span>` : ''}
        ${telemetry.overspeed ? `<span class="badge danger blink">PŘEKROČENÍ RYCHLOSTI</span>` : ''}
      `;
      this.statusEl.querySelectorAll('[data-act]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const act = (btn as HTMLElement).dataset.act;
          if (act === 'doors') this.callbacks.onToggleDoors();
          else if (act === 'panto') this.callbacks.onTogglePantograph();
          else if (act === 'arr') this.callbacks.onToggleArr();
          else if (act === 'lights') this.callbacks.onCycleHeadlights();
          else if (act === 'ebrake') this.callbacks.onToggleEmergencyBrake();
        });
      });
    }

    // 6. Timetable Card (Jízdní řád)
    const delayMin = Math.floor(tt.delaySec / 60);
    const delayRemSec = Math.floor(tt.delaySec % 60);
    const delayStr = tt.delaySec >= 5 ? `+${delayMin}:${String(delayRemSec).padStart(2, '0')}` : 'VČAS';
    const delayCls = tt.delaySec >= 60 ? 'danger' : tt.delaySec >= 15 ? 'warn' : 'ok';

    const startIdx = Math.max(0, tt.currentStopIndex);
    const visibleStops = tt.stops.slice(startIdx, startIdx + 5);
    const rowsHtml = visibleStops
      .map((st, idx) => {
        const isCurrent = idx === 0;
        const distM = isCurrent ? tt.distToNextStopM : 0;
        const distTxt = isCurrent
          ? st.arrived
            ? 'u peronu'
            : distM >= 1000
              ? `${(distM / 1000).toFixed(1)} km`
              : `${Math.round(distM)} m`
          : `km ${st.station.km.toFixed(1)}`;
        return `
          <div class="tt-row ${isCurrent ? 'current' : ''}">
            <span class="tt-name">${st.station.name}</span>
            <span class="tt-dist">${distTxt}</span>
            <span class="tt-time">${formatClockHM(st.depSec)}</span>
          </div>
        `;
      })
      .join('');

    const showSkip = tt.activeStop?.arrived && tt.waitForDepSec > 4 && !tt.completed;
    const isCollapsed = this.timetableEl.classList.contains('tt-collapsed');
    let nextHtml: string;
    if (isCollapsed) {
      const nextName = tt.activeStop?.station.name ?? '';
      nextHtml = `
        <button id="btn-tt-toggle" class="tt-pill-btn" title="Rozbalit jízdní řád">
          <span class="tt-code">${tt.service.code}</span>
          <span class="tt-clock">${formatClockHM(tt.clockSec)}</span>
          <span class="tt-pill-next">${nextName}</span>
          <span class="tt-pill-arrow">▾</span>
        </button>
      `;
    } else {
      nextHtml = `
        <div class="tt-head">
          <span class="tt-code">${tt.service.code}</span>
          <span class="tt-clock">${formatClockSec(tt.clockSec)}</span>
          <span class="badge ${delayCls}">${delayStr}</span>
          <button id="btn-tt-toggle" class="tt-min-btn" title="Schovat jízdní řád">−</button>
        </div>
        <div class="tt-hint ${tt.canDepart ? 'go' : ''}">${tt.driverHint}</div>
        ${
          tt.activeStop?.arrived && !tt.boardingDone && !tt.completed
            ? `<div class="tt-bar"><div class="tt-bar-fill" style="width:${Math.round(tt.boardingProgress * 100)}%"></div></div>`
            : ''
        }
        ${showSkip ? `<button id="btn-tt-skip" class="bar-btn tt-skip-btn">⏭ Přeskočit čekání na odjezd [T]</button>` : ''}
        <div class="tt-list">${rowsHtml}</div>
      `;
    }

    if (nextHtml !== this.lastTimetableHtml) {
      this.lastTimetableHtml = nextHtml;
      this.timetableEl.innerHTML = nextHtml;
      this.timetableEl.querySelector('#btn-tt-skip')?.addEventListener('click', () => {
        this.callbacks.onSkipWait();
      });
      this.timetableEl.querySelector('#btn-tt-toggle')?.addEventListener('click', () => {
        this.setTimetableCollapsed(!this.timetableEl.classList.contains('tt-collapsed'));
      });
    }
  }

  setTimetableCollapsed(collapsed: boolean): void {
    this.timetableEl.classList.toggle('tt-collapsed', collapsed);
    this.lastTimetableHtml = '';
  }
}
