import type { RouteData, SignalPlacement, StationData } from '../world/types';

export type SignalAspect = 'green' | 'yellow' | 'red';

export interface ServicePreset {
  id: string;
  routeId: string;
  routeLabel: string;
  code: string;
  label: string;
  dir: 1 | -1;
  trackIndex: 0 | 1;
  /** Station IDs where this service stops (in travel order) */
  stopIds: string[];
  /** Start time of day in hours (e.g. 8.0 = 08:00) */
  startHour: number;
  /** Average dwell time in seconds at intermediate stations */
  dwellSec: number;
  /** Scale factor on base running times (1.0 for Os, 0.72 for R16 express) */
  speedFactor: number;
  /** Optional recommended train ID (e.g. diesel RegioFox 847 on non-electrified Line 122) */
  recommendedTrainId?: string;
}

export interface ScheduledStop {
  station: StationData;
  arrSec: number;
  depSec: number;
  arrived: boolean;
  boarded: boolean;
  departed: boolean;
  actualArrSec: number | null;
  actualDepSec: number | null;
}

export interface TimetableSnapshot {
  service: ServicePreset;
  clockSec: number;
  stops: ScheduledStop[];
  currentStopIndex: number;
  activeStop: ScheduledStop | null;
  nextStop: ScheduledStop | null;
  distToNextStopM: number;
  inPlatformZone: boolean;
  boardingProgress: number; // 0..1
  boardingDone: boolean;
  canDepart: boolean;
  waitForDepSec: number;
  delaySec: number;
  completed: boolean;
  /** Nearest signal ahead in travel direction */
  nextSignal: {
    signal: SignalPlacement;
    aspect: SignalAspect;
    distM: number;
  } | null;
  /** Prompt/status message for driver */
  driverHint: string;
}

export function formatClockSec(totalSec: number): string {
  const s = ((Math.floor(totalSec) % 86400) + 86400) % 86400;
  const hh = String(Math.floor(s / 3600)).padStart(2, '0');
  const mm = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
  const ss = String(s % 60).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

export function formatClockHM(totalSec: number): string {
  const s = ((Math.floor(totalSec) % 86400) + 86400) % 86400;
  const hh = String(Math.floor(s / 3600)).padStart(2, '0');
  const mm = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
  return `${hh}:${mm}`;
}

export function buildServicePresets(routes: RouteData[]): ServicePreset[] {
  const presets: ServicePreset[] = [];

  for (const route of routes) {
    const allIds = route.stations.map((s) => s.id);
    const revIds = [...allIds].reverse();

    if (route.id === 'praha-repy') {
      const smichovIdx = allIds.indexOf('praha_smichov');
      const rLabel = 'Trať 122: Praha hl.n. – Smíchov – Praha-Řepy (Semmering)';
      presets.push(
        {
          id: 's65_repy',
          routeId: route.id,
          routeLabel: rLabel,
          code: 'Os S65',
          label: 'Os S65 • Praha hl.n. → Praha-Řepy (Semmering)',
          dir: 1,
          trackIndex: 0,
          stopIds: allIds,
          startHour: 8.5,
          dwellSec: 30,
          speedFactor: 1.0,
          recommendedTrainId: 'regiofox_847',
        },
        {
          id: 's65_praha',
          routeId: route.id,
          routeLabel: rLabel,
          code: 'Os S65',
          label: 'Os S65 • Praha-Řepy → Praha hl.n. (Semmering)',
          dir: -1,
          trackIndex: 1,
          stopIds: revIds,
          startHour: 9.5,
          dwellSec: 30,
          speedFactor: 1.0,
          recommendedTrainId: 'regiofox_847',
        },
      );
      if (smichovIdx !== -1 && smichovIdx < allIds.length - 1) {
        presets.push({
          id: 's65_smichov_repy',
          routeId: route.id,
          routeLabel: rLabel,
          code: 'Os S65',
          label: 'Os S65 • Praha-Smíchov → Praha-Řepy (viadukty)',
          dir: 1,
          trackIndex: 0,
          stopIds: allIds.slice(smichovIdx),
          startHour: 15.0,
          dwellSec: 30,
          speedFactor: 1.0,
          recommendedTrainId: 'regiofox_847',
        });
      }
      continue;
    }

    const rLabel = 'Trať 171: Praha hl.n. – Beroun (Linka S7 / R16)';
    const karlstejnIdx = allIds.indexOf('karlstejn');
    presets.push(
      {
        id: 's7_beroun',
        routeId: route.id,
        routeLabel: rLabel,
        code: 'Os S7',
        label: 'Os S7 • Praha hl.n. → Beroun (všechny zast.)',
        dir: 1,
        trackIndex: 0,
        stopIds: allIds,
        startHour: 8.0,
        dwellSec: 35,
        speedFactor: 1.0,
      },
      {
        id: 's7_praha',
        routeId: route.id,
        routeLabel: rLabel,
        code: 'Os S7',
        label: 'Os S7 • Beroun → Praha hl.n. (všechny zast.)',
        dir: -1,
        trackIndex: 1,
        stopIds: revIds,
        startHour: 9.0,
        dwellSec: 35,
        speedFactor: 1.0,
      },
      {
        id: 'r16_beroun',
        routeId: route.id,
        routeLabel: rLabel,
        code: 'R16',
        label: 'R16 • Praha hl.n. → Beroun (rychlík)',
        dir: 1,
        trackIndex: 0,
        stopIds: ['praha_hln', 'praha_smichov', 'beroun'].filter((id) => allIds.includes(id)),
        startHour: 10.5,
        dwellSec: 45,
        speedFactor: 0.72,
      },
    );

    if (karlstejnIdx !== -1 && karlstejnIdx < allIds.length - 1) {
      presets.push({
        id: 's7_karlstejn',
        routeId: route.id,
        routeLabel: rLabel,
        code: 'Os S7',
        label: 'Os S7 • Karlštejn → Beroun (údolí Berounky)',
        dir: 1,
        trackIndex: 0,
        stopIds: allIds.slice(karlstejnIdx),
        startHour: 16.5,
        dwellSec: 30,
        speedFactor: 1.0,
      });
    }
  }

  return presets;
}

/**
 * Timetable + Timetable-Driven Signal Controller.
 * No AI traffic: departure signals stay RED (Stůj) until planned departure time arrives,
 * distant/entry signals show YELLOW (Výstraha) when approaching a station with a RED departure signal,
 * and clear to GREEN (Volno) once the departure signal clears.
 */
export class TimetableService {
  route: RouteData;
  service!: ServicePreset;
  stops: ScheduledStop[] = [];
  /** Current simulation clock in seconds since midnight */
  clockSec = 8 * 3600;
  currentStopIndex = 0;

  private boardingTimerSec = 0;
  private readonly requiredBoardingSec = 8;
  private readonly signalAspects = new Map<string, SignalAspect>();
  private readonly stationById = new Map<string, StationData>();

  constructor(route: RouteData, initialService: ServicePreset) {
    this.route = route;
    for (const st of route.stations) this.stationById.set(st.id, st);
    this.startService(initialService);
  }

  setRoute(route: RouteData): void {
    this.route = route;
    this.stationById.clear();
    this.signalAspects.clear();
    for (const st of route.stations) this.stationById.set(st.id, st);
  }

  startService(service: ServicePreset, startStationId?: string): { startS: number; dir: 1 | -1; trackIndex: 0 | 1 } {
    this.service = service;
    const stopStations = service.stopIds
      .map((id) => this.stationById.get(id))
      .filter((s): s is StationData => Boolean(s));

    // Start 20 seconds before first scheduled departure so player sees red signal turn green at departure time!
    const baseDepSec = Math.round(service.startHour * 3600);
    const firstMin = stopStations[0]?.schedMinFromPraha ?? 0;

    this.stops = stopStations.map((st, idx) => {
      const deltaMin = Math.abs(st.schedMinFromPraha - firstMin) * service.speedFactor;
      const arrSec = idx === 0 ? baseDepSec - 20 : Math.round(baseDepSec + deltaMin * 60);
      const depSec = idx === 0 ? baseDepSec : idx === stopStations.length - 1 ? arrSec : arrSec + service.dwellSec;
      return {
        station: st,
        arrSec,
        depSec,
        arrived: idx === 0,
        boarded: idx === 0,
        departed: false,
        actualArrSec: idx === 0 ? arrSec : null,
        actualDepSec: null,
      };
    });

    let startIdx = 0;
    if (startStationId) {
      const found = this.stops.findIndex((s) => s.station.id === startStationId);
      if (found >= 0 && found < this.stops.length - 1) startIdx = found;
    }

    for (let i = 0; i < startIdx; i++) {
      this.stops[i].arrived = true;
      this.stops[i].boarded = true;
      this.stops[i].departed = true;
    }

    this.currentStopIndex = startIdx;
    const startStop = this.stops[startIdx];
    startStop.arrived = true;
    startStop.boarded = true;
    this.clockSec = startStop.depSec - 18;
    this.boardingTimerSec = this.requiredBoardingSec;

    this.recomputeSignals(startStop.station.s, false);

    return {
      startS: startStop.station.s,
      dir: service.dir,
      trackIndex: service.trackIndex,
    };
  }

  /** Jump clock forward to 5 seconds before scheduled departure if waiting early at a station */
  skipWaitToDeparture(): boolean {
    const cur = this.stops[this.currentStopIndex];
    if (!cur || !cur.arrived || cur.departed) return false;
    if (this.currentStopIndex === this.stops.length - 1) return false;
    const target = cur.depSec - 3;
    if (this.clockSec < target) {
      this.clockSec = target;
      return true;
    }
    return false;
  }

  getSignalAspect(signalId: string): SignalAspect {
    return this.signalAspects.get(signalId) ?? 'green';
  }

  /** Update timetable clock, station boarding state, and timetable-driven signal aspects */
  update(dt: number, trainS: number, speedMps: number, doorsOpen: boolean): TimetableSnapshot {
    this.clockSec = (this.clockSec + dt) % 86400;

    const dir = this.service.dir;
    const absSpeed = Math.abs(speedMps);
    const curStop = this.stops[this.currentStopIndex] ?? null;
    const isTerminal = this.currentStopIndex === this.stops.length - 1;

    let inPlatformZone = false;
    let boardingProgress = 0;
    let boardingDone = false;
    let canDepart = false;
    let waitForDepSec = 0;
    let driverHint = '';

    if (curStop) {
      const halfPlat = curStop.station.platformLenM * 0.5 + 22;
      const signedDist = (curStop.station.s - trainS) * dir;
      inPlatformZone = Math.abs(signedDist) <= halfPlat;

      if (!curStop.arrived) {
        // Check if train has stopped inside platform zone
        if (inPlatformZone && absSpeed < 0.25) {
          curStop.arrived = true;
          curStop.actualArrSec = this.clockSec;
          this.boardingTimerSec = 0;
        } else if (signedDist < -halfPlat - 40 && !isTerminal) {
          // Train skipped the stop — advance to next stop
          curStop.departed = true;
          this.currentStopIndex = Math.min(this.stops.length - 1, this.currentStopIndex + 1);
        }
      } else if (!curStop.departed) {
        if (isTerminal) {
          if (doorsOpen && absSpeed < 0.25) {
            this.boardingTimerSec = Math.min(this.requiredBoardingSec, this.boardingTimerSec + dt);
            if (this.boardingTimerSec >= this.requiredBoardingSec) curStop.boarded = true;
          }
          boardingProgress = Math.min(1, this.boardingTimerSec / this.requiredBoardingSec);
          boardingDone = curStop.boarded;
        } else {
          // Boarding progresses while stopped at platform with doors open
          if (doorsOpen && absSpeed < 0.25 && inPlatformZone) {
            this.boardingTimerSec = Math.min(this.requiredBoardingSec, this.boardingTimerSec + dt);
            if (this.boardingTimerSec >= this.requiredBoardingSec) curStop.boarded = true;
          }
          boardingProgress = curStop.boarded ? 1 : Math.min(1, this.boardingTimerSec / this.requiredBoardingSec);
          boardingDone = curStop.boarded;
          waitForDepSec = Math.max(0, curStop.depSec - this.clockSec);
          canDepart = boardingDone && !doorsOpen && this.clockSec >= curStop.depSec;

          // Detect departure once train clears the platform in travel direction
          if (signedDist < -halfPlat * 0.65 && absSpeed > 1.0) {
            curStop.departed = true;
            curStop.actualDepSec = this.clockSec;
            this.currentStopIndex = Math.min(this.stops.length - 1, this.currentStopIndex + 1);
            this.boardingTimerSec = 0;
          }
        }
      }
    }

    this.recomputeSignals(trainS, doorsOpen);

    // Re-read active stop after possible index advance
    const activeStop = this.stops[this.currentStopIndex] ?? null;
    const completed =
      this.stops.length > 0 &&
      this.currentStopIndex === this.stops.length - 1 &&
      Boolean(this.stops[this.stops.length - 1].boarded);

    const nextStop =
      activeStop && activeStop.arrived && this.currentStopIndex < this.stops.length - 1
        ? this.stops[this.currentStopIndex + 1]
        : activeStop;

    const distToNextStopM = activeStop ? Math.max(0, (activeStop.station.s - trainS) * dir) : 0;

    // Delay calculation
    let delaySec = 0;
    if (activeStop) {
      if (activeStop.arrived && !isTerminal) {
        delaySec = Math.max(0, this.clockSec - activeStop.depSec);
      } else if (activeStop.arrived && activeStop.actualArrSec !== null) {
        delaySec = activeStop.actualArrSec - activeStop.arrSec;
      } else {
        // Estimate delay vs scheduled arrival when running late
        delaySec = Math.max(0, this.clockSec - activeStop.arrSec);
      }
    }

    // Find closest signal ahead in travel direction on our track
    let nextSignal: TimetableSnapshot['nextSignal'] = null;
    let bestSigDist = Infinity;
    for (const sig of this.route.signals) {
      if (sig.dir !== dir || sig.trackIndex !== this.service.trackIndex) continue;
      const d = (sig.s - trainS) * dir;
      if (d > -2 && d < bestSigDist) {
        bestSigDist = d;
        nextSignal = {
          signal: sig,
          aspect: this.getSignalAspect(sig.id),
          distM: Math.max(0, d),
        };
      }
    }

    // Driver guidance hint
    if (completed) {
      driverHint = `Cílová stanice ${activeStop?.station.name ?? ''} • Jízda dokončena!`;
    } else if (activeStop && activeStop.arrived) {
      if (this.currentStopIndex === this.stops.length - 1) {
        driverHint = doorsOpen ? 'Výstup cestujících…' : 'Otevřete dveře [O] pro výstup cestujících';
      } else if (!activeStop.boarded) {
        driverHint = doorsOpen
          ? `Nástup cestujících (${Math.round(boardingProgress * 100)} %)…`
          : 'Otevřete dveře [O] pro nástup cestujících';
      } else if (doorsOpen) {
        driverHint =
          waitForDepSec > 1
            ? `Nástup dokončen • Odjezd za ${Math.ceil(waitForDepSec)} s — zavřete dveře [O]`
            : 'Zavřete dveře [O] a vyjeďte na Volno';
      } else if (waitForDepSec > 0.5) {
        driverHint = `Čekání na odjezd ${formatClockSec(activeStop.depSec)} (za ${Math.ceil(waitForDepSec)} s) [T přeskočit]`;
      } else {
        driverHint = `VOLNO • Odjezd ze stanice ${activeStop.station.name}`;
      }
    } else if (activeStop) {
      if (inPlatformZone && absSpeed >= 0.25) {
        driverHint = `Zastavte u nástupiště ${activeStop.station.name}`;
      } else if (distToNextStopM < 900) {
        driverHint = `Blíží se stanice ${activeStop.station.name} (${Math.round(distToNextStopM)} m)`;
      } else {
        driverHint = `Další zastávka: ${activeStop.station.name} (${(distToNextStopM / 1000).toFixed(1)} km)`;
      }
    }

    return {
      service: this.service,
      clockSec: this.clockSec,
      stops: this.stops,
      currentStopIndex: this.currentStopIndex,
      activeStop,
      nextStop,
      distToNextStopM,
      inPlatformZone,
      boardingProgress,
      boardingDone,
      canDepart,
      waitForDepSec,
      delaySec,
      completed,
      nextSignal,
      driverHint,
    };
  }

  private recomputeSignals(trainS: number, doorsOpen: boolean): void {
    const dir = this.service.dir;
    const stopMap = new Map<string, ScheduledStop>();
    for (const st of this.stops) stopMap.set(st.station.id, st);

    // 1. Set departure signals based on timetable departure time
    const depAspectByStation = new Map<string, SignalAspect>();
    for (const sig of this.route.signals) {
      if (sig.dir !== dir || sig.trackIndex !== this.service.trackIndex) {
        // Opposite track signals stay green (no AI traffic)
        this.signalAspects.set(sig.id, 'green');
        continue;
      }

      const distAhead = (sig.s - trainS) * dir;
      // Passed signals behind the train drop to RED (occupied block protection)
      if (distAhead < -4) {
        this.signalAspects.set(sig.id, 'red');
        if (sig.kind === 'departure') depAspectByStation.set(sig.stationId, 'red');
        continue;
      }

      if (sig.kind === 'departure') {
        const stop = stopMap.get(sig.stationId);
        if (!stop) {
          // Express service not stopping at this station -> GREEN through
          this.signalAspects.set(sig.id, 'green');
          depAspectByStation.set(sig.stationId, 'green');
        } else if (stop.departed) {
          this.signalAspects.set(sig.id, 'green');
          depAspectByStation.set(sig.stationId, 'green');
        } else {
          // Timetable rule: departure signal clears to GREEN at scheduled departure time
          // (once train has arrived / is ready at the station and clock >= depSec)
          const timeReady = this.clockSec >= stop.depSec;
          const aspect: SignalAspect = timeReady && stop.arrived && stop.boarded && !doorsOpen ? 'green' : 'red';
          this.signalAspects.set(sig.id, aspect);
          depAspectByStation.set(sig.stationId, aspect);
        }
      }
    }

    // 2. Set distant & block signals according to the departure signal of their target station
    for (const sig of this.route.signals) {
      if (sig.dir !== dir || sig.trackIndex !== this.service.trackIndex) continue;
      if (sig.kind === 'departure') continue;
      const distAhead = (sig.s - trainS) * dir;
      if (distAhead < -4) {
        this.signalAspects.set(sig.id, 'red');
        continue;
      }

      if (sig.kind === 'distant') {
        const stop = stopMap.get(sig.stationId);
        const isTerminal = stop && this.stops[this.stops.length - 1]?.station.id === sig.stationId;
        if (isTerminal) {
          // Approaching terminal buffer stop -> Výstraha (Yellow)
          this.signalAspects.set(sig.id, 'yellow');
        } else {
          const depAsp = depAspectByStation.get(sig.stationId) ?? 'green';
          this.signalAspects.set(sig.id, depAsp === 'red' ? 'yellow' : 'green');
        }
      } else {
        // Intermediate block signal -> always Volno (Green) with no AI traffic
        this.signalAspects.set(sig.id, 'green');
      }
    }
  }
}
