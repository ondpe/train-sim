import type { TrainSpec } from '../trains/types';
import type { ServicePreset } from '../rail/timetable';
import type { CameraMode } from '../input/trainControls';
import type { BuildingMode } from '../world/types';
import type { ParsedMetar } from '../world/metar';
import type { PerformanceStats } from '../world/terrainMesh';
import { WEATHER_PRESETS, type WeatherState } from '../world/weather';
import type { SeasonId } from '../world/terrainShader';

export interface TopBarCallbacks {
  onTrainChange: (id: string) => void;
  onServiceChange: (serviceId: string) => void;
  onCameraCycle: () => void;
  onNavMapToggle: () => void;
  onAudioToggle: () => boolean;
  onReset: () => void;
  onWeatherChange: (patch: Partial<WeatherState>) => void;
  onSeasonChange: (season: SeasonId) => void;
  onLoadLiveMetar: () => Promise<ParsedMetar>;
  onBuildingModeChange: (mode: BuildingMode) => void;
  onMobileToggle: () => boolean;
}

const ICO_TRAIN = `<svg class="ui-ico" viewBox="0 0 24 24"><rect x="4" y="3" width="16" height="15" rx="3"/><path d="M4 11h16M12 3v8M8 15h.01M16 15h.01M7 21l2-3M17 21l-2-3"/></svg>`;
const ICO_ROUTE = `<svg class="ui-ico" viewBox="0 0 24 24"><circle cx="6" cy="19" r="3"/><path d="M9 19h8.5a3.5 3.5 0 0 0 0-7h-11a3.5 3.5 0 0 1 0-7H15"/><circle cx="18" cy="5" r="3"/></svg>`;
const ICO_CAM = `<svg class="ui-ico" viewBox="0 0 24 24"><path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z"/><circle cx="12" cy="13" r="3"/></svg>`;
const ICO_MAP = `<svg class="ui-ico" viewBox="0 0 24 24"><polygon points="3 6 9 3 15 6 21 3 21 18 15 21 9 18 3 21"/><line x1="9" y1="3" x2="9" y2="18"/><line x1="15" y1="6" x2="15" y2="21"/></svg>`;
const ICO_WX = `<svg class="ui-ico" viewBox="0 0 24 24"><path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"/></svg>`;
const ICO_MOBILE = `<svg class="ui-ico" viewBox="0 0 24 24"><rect x="2" y="6" width="20" height="12" rx="2"/><line x1="18" y1="12" x2="18.01" y2="12"/></svg>`;
const ICO_VOL_ON = `<svg class="ui-ico" viewBox="0 0 24 24"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>`;
const ICO_VOL_OFF = `<svg class="ui-ico" viewBox="0 0 24 24"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="22" y1="9" x2="16" y2="15"/><line x1="16" y1="9" x2="22" y2="15"/></svg>`;
const ICO_RESET = `<svg class="ui-ico" viewBox="0 0 24 24"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/></svg>`;
const ICO_HELP = `<svg class="ui-ico" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>`;
const ICO_CLOSE = `<svg class="ui-ico" viewBox="0 0 24 24"><path d="M18 6 6 18M6 6l12 12"/></svg>`;
const ICO_LIVE = `<svg class="ui-ico" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M2 12h20M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg>`;
const ICO_CHEV_UP = `<svg class="ui-ico" viewBox="0 0 24 24"><path d="m18 15-6-6-6 6"/></svg>`;
const ICO_MENU = `<svg class="ui-ico" viewBox="0 0 24 24"><line x1="4" y1="6" x2="20" y2="6"/><line x1="4" y1="12" x2="20" y2="12"/><line x1="4" y1="18" x2="20" y2="18"/></svg>`;

function formatTime(hours: number): string {
  const totalMin = Math.floor((((hours % 24) + 24) % 24) * 60);
  const hh = String(Math.floor(totalMin / 60)).padStart(2, '0');
  const mm = String(totalMin % 60).padStart(2, '0');
  return `${hh}:${mm}`;
}

export function buildTopBar(
  container: HTMLElement,
  trainList: TrainSpec[],
  services: ServicePreset[],
  initialWeather: WeatherState,
  callbacks: TopBarCallbacks,
): {
  setPauseBanner: (paused: boolean) => void;
  setNavMapActive: (open: boolean) => void;
  setMobileActive: (on: boolean) => void;
  setAudioActive: (on: boolean) => void;
  setCameraLabel: (mode: CameraMode) => void;
  setTrainValue: (trainId: string) => void;
  setServiceValue: (serviceId: string) => void;
  setTopBarCollapsed: (collapsed: boolean) => void;
  setSeasonActive: (season: SeasonId) => void;
  updateWeatherLabel: (state: WeatherState, perf?: PerformanceStats) => void;
} {
  container.innerHTML = `
    <div class="bar-group">
      <span class="brand" title="Český 3D vlakový simulátor — Tratě 171 & 122 (Praha–Beroun / Praha–Řepy)">CZ RAIL</span>
      <label class="bar-field" title="Železniční jednotka (RegioPanter / RegioFox)">
        ${ICO_TRAIN}
        <select id="sel-train"></select>
      </label>
      <label class="bar-field" title="Trať a jízdní řád">
        ${ICO_ROUTE}
        <select id="sel-service"></select>
      </label>
    </div>
    <div class="bar-group">
      <button id="btn-cam" class="bar-btn wx-btn" title="Přepnout kameru [C]">${ICO_CAM}<span id="btn-cam-txt">Kabina</span></button>
      <button id="btn-nav" class="bar-btn icon-btn" title="Traťová mapa [N]">${ICO_MAP}</button>
      <button id="btn-weather" class="bar-btn wx-btn" title="Počasí, čas dne a výkon">${ICO_WX}<span id="btn-weather-txt">${initialWeather.level} · ${formatTime(initialWeather.timeHours)}</span></button>
      <button id="btn-mobile" class="bar-btn icon-btn" title="Dotykový pult">${ICO_MOBILE}</button>
      <button id="btn-audio" class="bar-btn icon-btn" title="Zvuky vlaku">${ICO_VOL_OFF}</button>
      <button id="btn-reset" class="bar-btn icon-btn" title="Restartovat spoj [Backspace]">${ICO_RESET}</button>
      <button id="btn-help" class="bar-btn icon-btn" title="Ovládání">${ICO_HELP}</button>
      <button id="btn-hide-bar" class="bar-btn icon-btn" title="Schovat horní lištu">${ICO_CHEV_UP}</button>
    </div>
  `;

  document.getElementById('top-bar-reveal')?.remove();
  const revealBtn = document.createElement('button');
  revealBtn.id = 'top-bar-reveal';
  revealBtn.className = 'top-bar-reveal hidden';
  revealBtn.title = 'Zobrazit horní lištu';
  revealBtn.innerHTML = `${ICO_MENU}<span>Menu</span>`;
  document.body.appendChild(revealBtn);

  const setTopBarCollapsed = (collapsed: boolean) => {
    document.body.classList.toggle('topbar-collapsed', collapsed);
    revealBtn.classList.toggle('hidden', !collapsed);
  };
  (container.querySelector('#btn-hide-bar') as HTMLButtonElement).addEventListener('click', () => {
    setTopBarCollapsed(true);
  });
  revealBtn.addEventListener('click', () => {
    setTopBarCollapsed(false);
  });

  document.getElementById('pause-banner')?.remove();
  document.getElementById('help-modal')?.remove();
  document.getElementById('weather-modal')?.remove();

  const pauseBanner = document.createElement('div');
  pauseBanner.id = 'pause-banner';
  pauseBanner.className = 'pause-banner hidden';
  pauseBanner.textContent = 'PAUZA [P]';
  document.body.appendChild(pauseBanner);

  const helpModal = document.createElement('div');
  helpModal.id = 'help-modal';
  helpModal.className = 'help-modal hidden';
  helpModal.innerHTML = `
    <div class="help-card">
      <div class="help-header">
        <strong>Ovládání — RegioPanter & RegioFox</strong>
        <button id="btn-help-close" class="bar-btn icon-btn" title="Zavřít [Esc]">${ICO_CLOSE}</button>
      </div>
      <div class="help-grid">
        <div><b>↑ / ↓</b> nebo <b>W / S</b></div><div>Přepínání stupňů tahu a brzdy (−4 .. 0 .. +4)</div>
        <div><b>6 – 9</b></div><div>Přímé stupně tahu (+1 až +4 plný tah)</div>
        <div><b>5</b> nebo <b>0 / X</b></div><div>Stupeň 0 — udržování stávající rychlosti</div>
        <div><b>4 – 1</b></div><div>Přímé stupně brzdy (−1 jemná až −4 plná)</div>
        <div><b>Mezerník</b></div><div>Rychlobrzda / uvolnění po zásahu SPAD</div>
        <div><b>O</b></div><div>Otevřít / zavřít dveře (u nástupiště)</div>
        <div><b>H</b></div><div>Dvoutónová houkačka</div>
        <div><b>K</b></div><div>ARR tempomat (↑/↓ mění cílovou rychlost po 5 km/h)</div>
        <div><b>U / L</b></div><div>Sběrač (pantograf) / Reflektory</div>
        <div><b>R</b></div><div>Změna směru jízdy (jen při stání)</div>
        <div><b>C</b></div><div>Přepnout kameru (Kabina / Venkovní / Traťová)</div>
        <div><b>Pravé tlač. myši</b></div><div>Rozhlížení v kabině i venku (dvojklik / střední tlač. = vycentrovat)</div>
        <div><b>Myš / A / D</b></div><div>Otáčení a zoom venkovní kamery</div>
        <div><b>T</b></div><div>Přeskočit čekání na plánovaný odjezd ve stanici</div>
        <div><b>N</b></div><div>Traťová mapa (klik na stanici přesune vlak)</div>
        <div><b>P / Backspace</b></div><div>Pauza / Restartovat spoj</div>
      </div>
    </div>
  `;
  document.body.appendChild(helpModal);

  const weatherModal = document.createElement('div');
  weatherModal.id = 'weather-modal';
  weatherModal.className = 'help-modal hidden';
  const initPreset = WEATHER_PRESETS[initialWeather.level] ?? WEATHER_PRESETS[1];
  weatherModal.innerHTML = `
    <div class="help-card weather-card">
      <div class="help-header">
        <strong>Počasí, čas & výkon</strong>
        <button id="btn-weather-close" class="bar-btn icon-btn" title="Zavřít [Esc]">${ICO_CLOSE}</button>
      </div>

      <div class="wx-section wx-live-box">
        <div class="wx-row">
          <button id="btn-live-metar" class="bar-btn wx-live-btn" title="Načíst reálné počasí Praha">${ICO_LIVE}<span>Živé počasí Praha</span></button>
          <span id="wx-live-status" class="wx-sub">Ruční</span>
        </div>
        <div id="wx-metar-raw" class="wx-metar-raw hidden"></div>
      </div>

      <div class="wx-section">
        <div class="wx-row">
          <label for="wx-level"><b>Počasí (0–9, déšť ovlivňuje adhezi)</b></label>
          <span id="wx-level-label" class="wx-val">${initPreset.name}</span>
        </div>
        <input id="wx-level" type="range" min="0" max="9" step="1" value="${initialWeather.level}" />
        <div class="wx-chips">
          <button class="bar-btn" data-wx="0">0 Jasno</button>
          <button class="bar-btn" data-wx="3">3 Oblačno</button>
          <button class="bar-btn" data-wx="6">6 Déšť</button>
          <button class="bar-btn" data-wx="8">8 Bouřka</button>
        </div>
      </div>

      <div class="wx-section">
        <div class="wx-row">
          <label for="wx-vis"><b>Dohlednost</b></label>
          <span id="wx-vis-label" class="wx-val">${initialWeather.maxVisibilityKm} km</span>
        </div>
        <input id="wx-vis" type="range" min="4" max="35" step="1" value="${initialWeather.maxVisibilityKm}" />
        <div class="wx-row" style="margin-top:4px;">
          <span><b>3D budovy</b></span>
          <div class="wx-chips">
            <button class="bar-btn active" data-bldg="auto">Auto</button>
            <button class="bar-btn" data-bldg="off">Vyp</button>
            <button class="bar-btn" data-bldg="high">Vše</button>
          </div>
        </div>
        <div id="wx-perf-status" class="wx-sub"></div>
      </div>

      <div class="wx-section">
        <div class="wx-row">
          <span><b>Roční období</b></span>
          <div class="wx-chips">
            <button class="bar-btn" data-season="spring">Jaro</button>
            <button class="bar-btn active" data-season="summer">Léto</button>
            <button class="bar-btn" data-season="autumn">Podzim</button>
            <button class="bar-btn" data-season="winter">Zima</button>
          </div>
        </div>
      </div>

      <div class="wx-section">
        <div class="wx-row">
          <label for="wx-time"><b>Denní doba</b></label>
          <span id="wx-time-label" class="wx-val">${formatTime(initialWeather.timeHours)}</span>
        </div>
        <input id="wx-time" type="range" min="0" max="23.9" step="0.1" value="${initialWeather.timeHours.toFixed(1)}" />
        <div class="wx-chips">
          <button class="bar-btn" data-time="6.2">Úsvit</button>
          <button class="bar-btn" data-time="13.0">Poledne</button>
          <button class="bar-btn" data-time="19.4">Západ</button>
          <button class="bar-btn" data-time="22.5">Noc</button>
        </div>
      </div>
    </div>
  `;
  document.body.appendChild(weatherModal);

  const selTrain = container.querySelector('#sel-train') as HTMLSelectElement;
  for (const t of trainList) {
    const opt = document.createElement('option');
    opt.value = t.id;
    opt.textContent = t.name;
    selTrain.appendChild(opt);
  }
  selTrain.addEventListener('change', () => {
    selTrain.blur();
    callbacks.onTrainChange(selTrain.value);
  });

  const selService = container.querySelector('#sel-service') as HTMLSelectElement;
  const groupMap = new Map<string, HTMLOptGroupElement>();
  for (const s of services) {
    let grp = groupMap.get(s.routeLabel);
    if (!grp) {
      grp = document.createElement('optgroup');
      grp.label = s.routeLabel;
      groupMap.set(s.routeLabel, grp);
      selService.appendChild(grp);
    }
    const opt = document.createElement('option');
    opt.value = s.id;
    opt.textContent = s.label;
    grp.appendChild(opt);
  }
  selService.addEventListener('change', () => {
    selService.blur();
    callbacks.onServiceChange(selService.value);
  });

  const btnCam = container.querySelector('#btn-cam') as HTMLButtonElement;
  const btnCamTxt = container.querySelector('#btn-cam-txt') as HTMLElement;
  btnCam.addEventListener('click', () => {
    btnCam.blur();
    callbacks.onCameraCycle();
  });

  const btnNav = container.querySelector('#btn-nav') as HTMLButtonElement;
  btnNav.addEventListener('click', () => {
    btnNav.blur();
    callbacks.onNavMapToggle();
  });

  const btnMobile = container.querySelector('#btn-mobile') as HTMLButtonElement;
  btnMobile.addEventListener('click', () => {
    btnMobile.blur();
    const on = callbacks.onMobileToggle();
    btnMobile.classList.toggle('active', on);
  });

  const btnAudio = container.querySelector('#btn-audio') as HTMLButtonElement;
  btnAudio.addEventListener('click', () => {
    btnAudio.blur();
    const on = callbacks.onAudioToggle();
    btnAudio.innerHTML = on ? ICO_VOL_ON : ICO_VOL_OFF;
    btnAudio.classList.toggle('active', on);
  });

  const btnReset = container.querySelector('#btn-reset') as HTMLButtonElement;
  btnReset.addEventListener('click', () => {
    btnReset.blur();
    callbacks.onReset();
  });

  const btnHelp = container.querySelector('#btn-help') as HTMLButtonElement;
  btnHelp.addEventListener('click', () => {
    btnHelp.blur();
    weatherModal.classList.add('hidden');
    helpModal.classList.toggle('hidden');
  });
  helpModal.querySelector('#btn-help-close')?.addEventListener('click', () => helpModal.classList.add('hidden'));
  helpModal.addEventListener('click', (e) => {
    if (e.target === helpModal) helpModal.classList.add('hidden');
  });

  const btnWeather = container.querySelector('#btn-weather') as HTMLButtonElement;
  const btnWeatherTxt = container.querySelector('#btn-weather-txt') as HTMLElement;
  btnWeather.addEventListener('click', () => {
    btnWeather.blur();
    helpModal.classList.add('hidden');
    weatherModal.classList.toggle('hidden');
  });
  weatherModal.querySelector('#btn-weather-close')?.addEventListener('click', () => weatherModal.classList.add('hidden'));
  weatherModal.addEventListener('click', (e) => {
    if (e.target === weatherModal) weatherModal.classList.add('hidden');
  });

  window.addEventListener('keydown', (e) => {
    if (e.code === 'Escape') {
      helpModal.classList.add('hidden');
      weatherModal.classList.add('hidden');
    }
  });

  const wxLevelInput = weatherModal.querySelector('#wx-level') as HTMLInputElement;
  const wxLevelLabel = weatherModal.querySelector('#wx-level-label') as HTMLElement;
  const wxVisInput = weatherModal.querySelector('#wx-vis') as HTMLInputElement;
  const wxVisLabel = weatherModal.querySelector('#wx-vis-label') as HTMLElement;
  const wxTimeInput = weatherModal.querySelector('#wx-time') as HTMLInputElement;
  const wxTimeLabel = weatherModal.querySelector('#wx-time-label') as HTMLElement;
  const wxPerfStatus = weatherModal.querySelector('#wx-perf-status') as HTMLElement;
  const btnLiveMetar = weatherModal.querySelector('#btn-live-metar') as HTMLButtonElement;
  const wxLiveStatus = weatherModal.querySelector('#wx-live-status') as HTMLElement;
  const wxMetarRaw = weatherModal.querySelector('#wx-metar-raw') as HTMLElement;

  wxLevelInput.addEventListener('input', () => {
    callbacks.onWeatherChange({ level: Number(wxLevelInput.value) });
  });
  wxVisInput.addEventListener('input', () => {
    callbacks.onWeatherChange({ maxVisibilityKm: Number(wxVisInput.value) });
  });
  wxTimeInput.addEventListener('input', () => {
    callbacks.onWeatherChange({ timeHours: Number(wxTimeInput.value) });
  });

  weatherModal.querySelectorAll('[data-wx]').forEach((b) => {
    b.addEventListener('click', () => {
      const lvl = Number((b as HTMLElement).dataset.wx);
      wxLevelInput.value = String(lvl);
      callbacks.onWeatherChange({ level: lvl });
    });
  });
  weatherModal.querySelectorAll('[data-time]').forEach((b) => {
    b.addEventListener('click', () => {
      const t = Number((b as HTMLElement).dataset.time);
      wxTimeInput.value = t.toFixed(1);
      callbacks.onWeatherChange({ timeHours: t });
    });
  });
  const bldgBtns = [...weatherModal.querySelectorAll('[data-bldg]')] as HTMLButtonElement[];
  bldgBtns.forEach((b) => {
    b.addEventListener('click', () => {
      const mode = (b.dataset.bldg as BuildingMode) || 'auto';
      bldgBtns.forEach((x) => x.classList.toggle('active', x === b));
      callbacks.onBuildingModeChange(mode);
    });
  });

  const seasonBtns = [...weatherModal.querySelectorAll('[data-season]')] as HTMLButtonElement[];
  const setSeasonActive = (season: SeasonId) => {
    seasonBtns.forEach((x) => x.classList.toggle('active', x.dataset.season === season));
  };
  seasonBtns.forEach((b) => {
    b.addEventListener('click', () => {
      const season = (b.dataset.season as SeasonId) || 'summer';
      setSeasonActive(season);
      callbacks.onSeasonChange(season);
    });
  });

  btnLiveMetar.addEventListener('click', async () => {
    btnLiveMetar.disabled = true;
    wxLiveStatus.textContent = 'Načítám…';
    try {
      const metar = await callbacks.onLoadLiveMetar();
      wxLiveStatus.textContent = `Živě (${metar.icao})`;
      wxMetarRaw.textContent = metar.raw;
      wxMetarRaw.classList.remove('hidden');
    } catch {
      wxLiveStatus.textContent = 'Nedostupné';
    } finally {
      btnLiveMetar.disabled = false;
    }
  });

  return {
    setPauseBanner(paused: boolean) {
      pauseBanner.classList.toggle('hidden', !paused);
    },
    setNavMapActive(open: boolean) {
      btnNav.classList.toggle('active', open);
    },
    setMobileActive(on: boolean) {
      btnMobile.classList.toggle('active', on);
    },
    setAudioActive(on: boolean) {
      btnAudio.innerHTML = on ? ICO_VOL_ON : ICO_VOL_OFF;
      btnAudio.classList.toggle('active', on);
    },
    setCameraLabel(mode: CameraMode) {
      btnCamTxt.textContent = mode === 'cab' ? 'Kabina' : mode === 'orbit' ? 'Venkovní' : 'Trať';
    },
    setTrainValue(trainId: string) {
      selTrain.value = trainId;
    },
    setServiceValue(serviceId: string) {
      selService.value = serviceId;
    },
    setTopBarCollapsed,
    setSeasonActive,
    updateWeatherLabel(state: WeatherState, perf?: PerformanceStats) {
      const preset = WEATHER_PRESETS[state.level] ?? WEATHER_PRESETS[0];
      btnWeatherTxt.textContent = `${state.level} · ${formatTime(state.timeHours)}`;
      wxLevelLabel.textContent = preset.name;
      wxVisLabel.textContent = `${state.maxVisibilityKm} km`;
      wxTimeLabel.textContent = formatTime(state.timeHours);
      if (perf) {
        wxPerfStatus.textContent = `${perf.fps} FPS • 3D budovy: ${perf.activeBuildings.toLocaleString('cs-CZ')} / ${perf.totalBuildings.toLocaleString('cs-CZ')}`;
      }
    },
  };
}
