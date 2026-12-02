import type { CoverData, InfraData, RegionMetadata, RouteData, StationData } from '../world/types';
import type { SignalAspect } from '../rail/timetable';

export interface RailMapCallbacks {
  onJumpToStation: (stationId: string) => void;
}

const ICO_CLOSE = `<svg class="ui-ico" viewBox="0 0 24 24"><path d="M18 6 6 18M6 6l12 12"/></svg>`;
const ICO_FOLLOW = `<svg class="ui-ico" viewBox="0 0 24 24"><path d="m3 11 19-9-9 19-2-8-8-2z"/></svg>`;
const ICO_TARGET = `<svg class="ui-ico" viewBox="0 0 24 24"><circle cx="12" cy="12" r="7"/><path d="M12 2v4M12 18v4M2 12h4M18 12h4"/></svg>`;
const ICO_FIT = `<svg class="ui-ico" viewBox="0 0 24 24"><path d="M8 3H5a2 2 0 0 0-2 2v3M21 8V5a2 2 0 0 0-2-2h-3M3 16v3a2 2 0 0 0 2 2h3M16 21h3a2 2 0 0 0 2-2v-3"/></svg>`;

/**
 * Interactive 2D Corridor Route Map (toggled with N):
 * - Displays Vltava & Berounka rivers, urban areas, main roads, Line 171 track, all 13 stations,
 *   live colored signal aspects, and real-time RegioPanter position.
 * - Click any station on the map to immediately start/jump there!
 */
export class RailMapPanel {
  private readonly drawer: HTMLElement;
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly baseCanvas: HTMLCanvasElement;
  private readonly baseCtx: CanvasRenderingContext2D;
  private readonly footerEl: HTMLElement;
  private readonly btnFollow: HTMLButtonElement;
  private readonly titleMainEl: HTMLElement;
  private readonly titleSubEl: HTMLElement;

  private route: RouteData;
  private readonly callbacks: RailMapCallbacks;
  private infra: InfraData | null = null;
  private cover: CoverData | null = null;

  open = false;
  private followTrain = true;
  private baseDirty = true;

  private viewX = 0;
  private viewZ = 0;
  private pxPerM = 0.015;
  private cssW = 420;
  private cssH = 420;
  private dpr = 1;

  private dragging = false;
  private dragStartX = 0;
  private dragStartY = 0;
  private dragOriginViewX = 0;
  private dragOriginViewZ = 0;

  private trainX = 0;
  private trainZ = 0;
  private trainHeadingDeg = 0;
  private hoveredStation: StationData | null = null;
  private lastDrawMs = 0;

  constructor(_meta: RegionMetadata, route: RouteData, callbacks: RailMapCallbacks) {
    this.route = route;
    this.callbacks = callbacks;

    document.getElementById('nav-drawer')?.remove();
    this.drawer = document.createElement('aside');
    this.drawer.id = 'nav-drawer';
    this.drawer.className = 'nav-drawer';
    this.drawer.innerHTML = `
      <div class="nav-header">
        <div class="nav-title">
          <strong id="nav-title-main"></strong>
          <span id="nav-title-sub" class="nav-sub"></span>
        </div>
        <div class="nav-actions">
          <button id="nav-btn-flw" class="bar-btn icon-btn active" title="Sledovat vlak">${ICO_FOLLOW}</button>
          <button id="nav-btn-center" class="bar-btn icon-btn" title="Vycentrovat na vlak">${ICO_TARGET}</button>
          <button id="nav-btn-all" class="bar-btn icon-btn" title="Celá trať">${ICO_FIT}</button>
          <button id="nav-close-btn" class="bar-btn icon-btn" title="Zavřít mapu [N]">${ICO_CLOSE}</button>
        </div>
      </div>
      <div class="nav-canvas-wrap">
        <canvas id="nav-canvas"></canvas>
      </div>
      <div id="nav-footer" class="nav-footer">Kliknutím na stanici přesunete vlak • Kolečko myši přibližuje</div>
    `;
    document.body.appendChild(this.drawer);

    this.canvas = this.drawer.querySelector('#nav-canvas') as HTMLCanvasElement;
    this.ctx = this.canvas.getContext('2d')!;
    this.baseCanvas = document.createElement('canvas');
    this.baseCtx = this.baseCanvas.getContext('2d')!;
    this.footerEl = this.drawer.querySelector('#nav-footer') as HTMLElement;
    this.btnFollow = this.drawer.querySelector('#nav-btn-flw') as HTMLButtonElement;
    this.titleMainEl = this.drawer.querySelector('#nav-title-main') as HTMLElement;
    this.titleSubEl = this.drawer.querySelector('#nav-title-sub') as HTMLElement;

    this.bindUi();
    this.resizeCanvas();
    this.setRoute(route);
  }

  setRoute(route: RouteData): void {
    this.route = route;
    const isRepy = route.id === 'praha-repy';
    this.titleMainEl.textContent = isRepy ? 'Trať 122 • S65 Semmering' : 'Trať 171 • S7';
    this.titleSubEl.textContent = isRepy
      ? `Praha hl.n. – Praha-Řepy (${(route.lengthM / 1000).toFixed(1)} km • ${route.stations.length} stanic)`
      : `Praha hl.n. – Beroun (${(route.lengthM / 1000).toFixed(1)} km • ${route.stations.length} stanic)`;
    this.hoveredStation = null;
    this.fitRoute();
  }

  setInfraData(infra: InfraData): void {
    this.infra = infra;
    this.baseDirty = true;
  }

  setCoverData(cover: CoverData): void {
    this.cover = cover;
    this.baseDirty = true;
  }

  toggle(): boolean {
    this.open = !this.open;
    this.drawer.classList.toggle('open', this.open);
    if (this.open) {
      this.resizeCanvas();
      this.baseDirty = true;
      this.draw(() => 'green');
    }
    return this.open;
  }

  private fitRoute(): void {
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (const st of this.route.stations) {
      if (st.x < minX) minX = st.x;
      if (st.x > maxX) maxX = st.x;
      if (st.z < minZ) minZ = st.z;
      if (st.z > maxZ) maxZ = st.z;
    }
    this.viewX = (minX + maxX) * 0.5;
    this.viewZ = (minZ + maxZ) * 0.5;
    const spanX = Math.max(4000, maxX - minX + 4500);
    const spanZ = Math.max(4000, maxZ - minZ + 4500);
    this.pxPerM = Math.min(this.cssW / spanX, this.cssH / spanZ);
    this.baseDirty = true;
  }

  private worldToScreen(wx: number, wz: number): [number, number] {
    return [
      this.cssW * 0.5 + (wx - this.viewX) * this.pxPerM,
      this.cssH * 0.5 + (wz - this.viewZ) * this.pxPerM,
    ];
  }

  private resizeCanvas(): void {
    const rect = this.canvas.parentElement!.getBoundingClientRect();
    this.cssW = Math.max(240, Math.round(rect.width));
    this.cssH = Math.max(240, Math.round(rect.height));
    this.dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.canvas.width = Math.round(this.cssW * this.dpr);
    this.canvas.height = Math.round(this.cssH * this.dpr);
    this.baseCanvas.width = this.canvas.width;
    this.baseCanvas.height = this.canvas.height;
    this.baseDirty = true;
  }

  private findStationAt(sx: number, sy: number): StationData | null {
    let best: StationData | null = null;
    let bestD = 18;
    for (const st of this.route.stations) {
      const [px, py] = this.worldToScreen(st.x, st.z);
      const d = Math.hypot(px - sx, py - sy);
      if (d < bestD) {
        bestD = d;
        best = st;
      }
    }
    return best;
  }

  private bindUi(): void {
    window.addEventListener('resize', () => {
      if (this.open) this.resizeCanvas();
    });

    this.drawer.querySelector('#nav-close-btn')?.addEventListener('click', () => this.toggle());
    this.btnFollow.addEventListener('click', () => {
      this.followTrain = !this.followTrain;
      this.btnFollow.classList.toggle('active', this.followTrain);
    });
    this.drawer.querySelector('#nav-btn-center')?.addEventListener('click', () => {
      this.viewX = this.trainX;
      this.viewZ = this.trainZ;
      this.pxPerM = Math.max(this.pxPerM, 0.055);
      this.baseDirty = true;
    });
    this.drawer.querySelector('#nav-btn-all')?.addEventListener('click', () => {
      this.followTrain = false;
      this.btnFollow.classList.remove('active');
      this.fitRoute();
    });

    this.canvas.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      this.dragging = true;
      this.dragStartX = e.clientX;
      this.dragStartY = e.clientY;
      this.dragOriginViewX = this.viewX;
      this.dragOriginViewZ = this.viewZ;
    });

    window.addEventListener('mousemove', (e) => {
      if (!this.open) return;
      const rect = this.canvas.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;

      if (this.dragging) {
        const dx = e.clientX - this.dragStartX;
        const dy = e.clientY - this.dragStartY;
        if (Math.hypot(dx, dy) > 4) {
          this.followTrain = false;
          this.btnFollow.classList.remove('active');
          this.viewX = this.dragOriginViewX - dx / this.pxPerM;
          this.viewZ = this.dragOriginViewZ - dy / this.pxPerM;
          this.baseDirty = true;
        }
        return;
      }

      if (sx >= 0 && sx <= this.cssW && sy >= 0 && sy <= this.cssH) {
        this.hoveredStation = this.findStationAt(sx, sy);
        this.canvas.style.cursor = this.hoveredStation ? 'pointer' : 'grab';
        if (this.hoveredStation) {
          this.footerEl.textContent = `Kliknutím přesunete vlak do stanice ${this.hoveredStation.name} (km ${this.hoveredStation.km.toFixed(1)})`;
        } else {
          this.footerEl.textContent = 'Kliknutím na stanici přesunete vlak • Kolečko myši přibližuje';
        }
      }
    });

    window.addEventListener('mouseup', (e) => {
      if (!this.dragging) return;
      const moved = Math.hypot(e.clientX - this.dragStartX, e.clientY - this.dragStartY);
      this.dragging = false;
      if (moved < 5) {
        const rect = this.canvas.getBoundingClientRect();
        const hit = this.findStationAt(e.clientX - rect.left, e.clientY - rect.top);
        if (hit) {
          this.callbacks.onJumpToStation(hit.id);
        }
      }
    });

    this.canvas.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        const factor = e.deltaY < 0 ? 1.22 : 1 / 1.22;
        this.pxPerM = Math.max(0.008, Math.min(0.45, this.pxPerM * factor));
        this.baseDirty = true;
      },
      { passive: false },
    );
  }

  private redrawBase(): void {
    const ctx = this.baseCtx;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.fillStyle = '#0e1722';
    ctx.fillRect(0, 0, this.cssW, this.cssH);

    // 1. Forests & urban footprints
    if (this.cover) {
      ctx.fillStyle = 'rgba(46, 92, 54, 0.35)';
      for (const poly of this.cover.forest) {
        ctx.beginPath();
        for (let i = 0; i < poly.length; i += 2) {
          const [x, y] = this.worldToScreen(poly[i], poly[i + 1]);
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.closePath();
        ctx.fill();
      }
      ctx.fillStyle = 'rgba(176, 152, 134, 0.22)';
      for (const poly of this.cover.urban) {
        ctx.beginPath();
        for (let i = 0; i < poly.length; i += 2) {
          const [x, y] = this.worldToScreen(poly[i], poly[i + 1]);
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.closePath();
        ctx.fill();
      }
    }

    // 2. Water (Vltava & Berounka) + main roads
    if (this.infra) {
      ctx.fillStyle = 'rgba(46, 126, 186, 0.72)';
      for (const poly of this.infra.water) {
        ctx.beginPath();
        for (let i = 0; i < poly.length; i += 2) {
          const [x, y] = this.worldToScreen(poly[i], poly[i + 1]);
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.closePath();
        ctx.fill();
      }
      ctx.strokeStyle = 'rgba(56, 146, 208, 0.55)';
      ctx.lineWidth = 1.2;
      for (const ww of this.infra.waterways) {
        ctx.beginPath();
        for (let i = 0; i < ww.length; i += 2) {
          const [x, y] = this.worldToScreen(ww[i], ww[i + 1]);
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.stroke();
      }
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.25)';
      ctx.lineWidth = 1;
      for (const rd of this.infra.roads) {
        if (rd.c !== 'm' && rd.c !== 't' && rd.c !== 'p') continue;
        ctx.beginPath();
        for (let i = 0; i < rd.p.length; i += 2) {
          const [x, y] = this.worldToScreen(rd.p[i], rd.p[i + 1]);
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.stroke();
      }
    }

    // 3. Line 171 Praha hl.n. – Beroun track centerline
    ctx.strokeStyle = '#38bdf8';
    ctx.lineWidth = 2.8;
    ctx.beginPath();
    const pts = this.route.points;
    for (let i = 0; i < pts.length; i += 2) {
      const [x, y] = this.worldToScreen(pts[i].x, pts[i].z);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();

    // 4. All 13 Stations
    ctx.font = '600 10.5px system-ui, sans-serif';
    for (const st of this.route.stations) {
      const [x, y] = this.worldToScreen(st.x, st.z);
      const r = st.tier === 'major' ? 5.5 : st.tier === 'station' ? 4.2 : 3.2;
      ctx.fillStyle = st.tier === 'major' ? '#facc15' : '#e2e8f0';
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = '#0b111a';
      ctx.lineWidth = 1.5;
      ctx.stroke();

      ctx.fillStyle = '#e6eef7';
      ctx.fillText(st.name, x + 7, y + 3.5);
    }

    this.baseDirty = false;
  }

  updateTrain(x: number, z: number, headingDeg: number, getAspect: (id: string) => SignalAspect): void {
    this.trainX = x;
    this.trainZ = z;
    this.trainHeadingDeg = headingDeg;
    if (!this.open) return;

    const now = performance.now();
    if (now - this.lastDrawMs < 45) return;
    this.lastDrawMs = now;

    if (this.followTrain) {
      const d = Math.hypot(this.viewX - x, this.viewZ - z);
      if (d > 40) {
        this.viewX = x;
        this.viewZ = z;
        this.baseDirty = true;
      }
    }
    this.draw(getAspect);
  }

  private draw(getAspect: (id: string) => SignalAspect): void {
    if (this.baseDirty) this.redrawBase();
    const ctx = this.ctx;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.drawImage(this.baseCanvas, 0, 0, this.cssW, this.cssH);

    // Highlight hovered station
    if (this.hoveredStation) {
      const [hx, hy] = this.worldToScreen(this.hoveredStation.x, this.hoveredStation.z);
      ctx.strokeStyle = '#6df5a0';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(hx, hy, 10, 0, Math.PI * 2);
      ctx.stroke();
    }

    // Live colored departure signals on map when zoomed in
    if (this.pxPerM > 0.025) {
      for (const sig of this.route.signals) {
        if (sig.kind !== 'departure') continue;
        // Lookup nearest point
        const st = this.route.stations.find((s) => s.id === sig.stationId);
        if (!st) continue;
        const [sx, sy] = this.worldToScreen(st.x, st.z);
        const asp = getAspect(sig.id);
        ctx.fillStyle = asp === 'green' ? '#22ff77' : asp === 'yellow' ? '#ffd026' : '#ff3030';
        ctx.beginPath();
        ctx.arc(sx + sig.dir * 8, sy - 6, 2.8, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    // Live RegioPanter train marker
    const [tx, ty] = this.worldToScreen(this.trainX, this.trainZ);
    const rad = (this.trainHeadingDeg * Math.PI) / 180;
    ctx.save();
    ctx.translate(tx, ty);
    ctx.rotate(rad);
    ctx.fillStyle = '#00a2e8';
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.moveTo(0, -9);
    ctx.lineTo(5.5, 6);
    ctx.lineTo(0, 3);
    ctx.lineTo(-5.5, 6);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }
}
