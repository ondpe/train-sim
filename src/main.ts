import * as THREE from 'three';
import regioPanter640Json from './trains/regioPanter640.json';
import regioPanter650Json from './trains/regioPanter650.json';
import regioFox847Json from './trains/regioFox847.json';
import type { TrainSpec } from './trains/types';
import { TrainAudio } from './audio/trainSound';
import { TrainControls, type CameraMode } from './input/trainControls';
import { detectTouchDevice, MobileTrainController } from './input/mobileControls';
import { TerrainQuery } from './physics/terrainQuery';
import { TrainPhysics } from './physics/trainPhysics';
import { TrackSpline } from './rail/trackSpline';
import { buildServicePresets, TimetableService } from './rail/timetable';
import { TrainInstrumentPanel } from './ui/instruments';
import { buildTopBar } from './ui/menu';
import { RailMapPanel } from './ui/navMap';
import { buildCatenaryWorld, type CatenaryWorldHandle } from './world/catenaryMesh';
import { fetchLiveMetar, getPragueTimeHours } from './world/metar';
import {
  buildSceneryWorld,
  buildSignalsWorld,
  type SceneryWorldHandle,
  type SignalsWorldHandle,
} from './world/sceneryMesh';
import { buildStationsWorld, buildYardPlatformsWorld, type StationWorldHandle } from './world/stationMesh';
import {
  AdaptiveBuildingsManager,
  buildBaseTerrainWorld,
} from './world/terrainMesh';
import {
  applyTerrainSeason,
  createTerrainSeasonUniforms,
  type SeasonId,
} from './world/terrainShader';
import { RailWorldStreamer } from './world/railWorldStreamer';
import {
  buildDetailedYardTracksWorld,
  buildJunctionWorld,
  buildPrahaHlnYard,
  buildTrackWorld,
  type TrackWorldHandle,
} from './world/trackMesh';
import { TrainVisualModel } from './world/trainMesh';
import { WeatherSystem } from './world/weather';
import type { CoverData, DetailedYardData, InfraData, RegionMetadata, RouteData } from './world/types';

const TRAIN_LIST: TrainSpec[] = [
  regioPanter640Json as TrainSpec,
  regioPanter650Json as TrainSpec,
  regioFox847Json as TrainSpec,
];

async function loadCoreCorridorData(): Promise<{
  meta: RegionMetadata;
  elevBuffer: ArrayBuffer;
  corridorBuffer: ArrayBuffer | null;
  landclassBuffer: ArrayBuffer | null;
  yardData: DetailedYardData | null;
  routes: RouteData[];
}> {
  const [metaRes, elevRes, corrRes, landRes, yardRes, routeBerounRes, routeRepyRes] = await Promise.all([
    fetch('./data/praha-beroun/metadata.json'),
    fetch('./data/praha-beroun/elevation.bin'),
    fetch('./data/praha-beroun/corridor.bin'),
    fetch('./data/praha-beroun/landclass.bin'),
    fetch('./data/praha-beroun/yard-tracks.json'),
    fetch('./data/praha-beroun/route.json'),
    fetch('./data/praha-beroun/route-repy.json'),
  ]);
  const [meta, elevBuffer, corridorBuffer, landclassBuffer, yardData, routeBeroun, routeRepy] = await Promise.all([
    metaRes.json() as Promise<RegionMetadata>,
    elevRes.arrayBuffer(),
    corrRes.ok ? corrRes.arrayBuffer() : Promise.resolve(null),
    landRes.ok ? landRes.arrayBuffer() : Promise.resolve(null),
    yardRes.ok ? (yardRes.json() as Promise<DetailedYardData>) : Promise.resolve(null),
    routeBerounRes.json() as Promise<RouteData>,
    routeRepyRes.json() as Promise<RouteData>,
  ]);
  return { meta, elevBuffer, corridorBuffer, landclassBuffer, yardData, routes: [routeBeroun, routeRepy] };
}

async function bootstrap(): Promise<void> {
  const viewport = document.getElementById('viewport')!;
  const topBarEl = document.getElementById('top-bar')!;
  const timetableEl = document.getElementById('timetable-card')!;
  const instrumentsEl = document.getElementById('instruments')!;

  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    });
  }

  const isTouch = detectTouchDevice();
  const loadPill = document.createElement('div');
  loadPill.className = 'load-pill';
  loadPill.textContent = 'Načítám sdílený svět Praha–Beroun & Praha–Řepy…';
  document.body.appendChild(loadPill);

  // PHASE 1: Unified conforming corridor terrain + shared trunk/branch railway network + real OSM yards
  const { meta, elevBuffer, corridorBuffer, landclassBuffer, yardData, routes } = await loadCoreCorridorData();
  const terrain = new TerrainQuery(meta, elevBuffer, corridorBuffer, landclassBuffer);
  const routeMap = new Map<string, RouteData>(routes.map((r) => [r.id, r]));
  const services = buildServicePresets(routes);

  const renderer = new THREE.WebGLRenderer({ antialias: !isTouch, powerPreference: 'high-performance' });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, isTouch ? 1.5 : 2));
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.04;
  viewport.appendChild(renderer.domElement);

  const scene = new THREE.Scene();
  const skyColor = new THREE.Color('#8ec5f0');
  const horizonColor = new THREE.Color('#cfe4f5');
  scene.background = horizonColor;
  const fog = new THREE.FogExp2(horizonColor.getHex(), 0.00012);
  scene.fog = fog;

  const hemiLight = new THREE.HemisphereLight(skyColor, '#5a6b48', 0.85);
  scene.add(hemiLight);

  const sunLight = new THREE.DirectionalLight('#fff6e3', 1.35);
  sunLight.position.set(16000, 24000, 14000);
  scene.add(sunLight);

  const baseSkyRadius = 15000;
  const skyGeo = new THREE.SphereGeometry(baseSkyRadius, 24, 14);
  const skyPos = skyGeo.attributes.position;
  const skyColors = new Float32Array(skyPos.count * 3);
  skyGeo.setAttribute('color', new THREE.BufferAttribute(skyColors, 3));
  const skyDome = new THREE.Mesh(
    skyGeo,
    new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.BackSide, fog: false }),
  );
  scene.add(skyDome);

  const weather = new WeatherSystem(scene, fog, sunLight, hemiLight, skyGeo, baseSkyRadius);
  if (isTouch) weather.setMaxVisibilityKm(12);

  // Build ONE shared railway world: Line 171 double-track trunk + Line 122 single-track branch + 3D turnout + real OSM yards
  const trunkRoute = routes[0];
  const repyRoute = routes[1];
  const trunkSpline = new TrackSpline(trunkRoute);
  const repySpline = new TrackSpline(repyRoute);
  const physicsSplines = new Map<string, TrackSpline>([
    [trunkRoute.id, trunkSpline],
    [repyRoute.id, repySpline],
  ]);

  const branchSpline = repyRoute.branch ? new TrackSpline(repyRoute.branch) : null;
  const junctionInfo = repyRoute.junction ?? null;
  const renderSplines: TrackSpline[] = branchSpline ? [trunkSpline, branchSpline] : [trunkSpline];

  const trackWorlds: TrackWorldHandle[] = [];
  const catenaryWorlds: CatenaryWorldHandle[] = [];
  const stationWorlds: StationWorldHandle[] = [];
  const sceneryWorlds: SceneryWorldHandle[] = [];

  // Trunk (Line 171): double-track, electrified, expanded Praha hl.n. hall yard + full real-OSM yard/switch network
  const trunkTrack = buildTrackWorld(trunkSpline);
  const prahaYard = buildPrahaHlnYard(trunkSpline);
  const trunkCatenary = buildCatenaryWorld(trunkSpline);
  const trunkStations = buildStationsWorld(trunkSpline);
  const trunkScenery = buildSceneryWorld(trunkSpline, terrain, { skipSignals: true });
  scene.add(
    trunkTrack.group,
    prahaYard,
    trunkCatenary.group,
    trunkStations.group,
    trunkScenery.group,
  );
  trackWorlds.push(trunkTrack);
  if (yardData) {
    const detailedYards = buildDetailedYardTracksWorld(yardData);
    scene.add(detailedYards.group);
    trackWorlds.push(detailedYards);
    const yardPlatforms = buildYardPlatformsWorld(yardData);
    scene.add(yardPlatforms.group);
    stationWorlds.push(yardPlatforms);
  }
  catenaryWorlds.push(trunkCatenary);
  stationWorlds.push(trunkStations);
  sceneryWorlds.push(trunkScenery);

  // Branch (Line 122 Pražský Semmering): single-track from Smíchov-jih junction, non-electrified
  let branchScenery: SceneryWorldHandle | null = null;
  if (branchSpline && junctionInfo) {
    const branchTrack = buildTrackWorld(branchSpline, {
      bufferStart: false,
      bufferEnd: true,
      ballastPolygonOffset: true,
      skipSleepersUntilS: 40,
    });
    const branchStations = buildStationsWorld(branchSpline);
    branchScenery = buildSceneryWorld(branchSpline, terrain, {
      skipSignals: true,
      skipStartTreesM: 120,
    });
    const junctionGroup = buildJunctionWorld(
      trunkSpline,
      branchSpline,
      repySpline,
      junctionInfo.sJunction,
      junctionInfo.side,
    );
    scene.add(branchTrack.group, branchStations.group, branchScenery.group, junctionGroup);
    trackWorlds.push(branchTrack);
    stationWorlds.push(branchStations);
    sceneryWorlds.push(branchScenery);
  }

  // Per-route timetable-driven signals (toggled by active route without rebuilding the world)
  const signalsByRoute = new Map<string, SignalsWorldHandle>();
  for (const r of routes) {
    const sp = physicsSplines.get(r.id)!;
    const sigHandle = buildSignalsWorld(sp);
    sigHandle.group.visible = r.id === trunkRoute.id;
    scene.add(sigHandle.group);
    signalsByRoute.set(r.id, sigHandle);
  }

  let route = trunkRoute;
  let spline = trunkSpline;
  let activeSignals = signalsByRoute.get(route.id)!;

  // Shared smooth seasonal terrain (base + high-res conforming corridor + z=12 live world streamer)
  const seasonUniforms = createTerrainSeasonUniforms('summer');
  const baseTerrain = buildBaseTerrainWorld(terrain, renderSplines, seasonUniforms);
  scene.add(baseTerrain.group);

  const worldStreamer = new RailWorldStreamer(terrain, seasonUniforms, renderSplines, isTouch, {
    onTileLoaded: (tx, ty) => baseTerrain.setDetailTileLoaded(tx, ty, true),
    onTileEvicted: (tx, ty) => baseTerrain.setDetailTileLoaded(tx, ty, false),
  });
  scene.add(worldStreamer.group);

  const buildingsManager = new AdaptiveBuildingsManager();
  scene.add(buildingsManager.group);

  // Camera configured with close near-plane (0.2 m) for crisp cab view & rails
  let currentCameraFar = weather.getRecommendedFarM();
  const camera = new THREE.PerspectiveCamera(60, window.innerWidth / window.innerHeight, 0.2, currentCameraFar);
  const syncCameraFar = () => {
    const targetFar = weather.getRecommendedFarM();
    if (Math.abs(targetFar - currentCameraFar) > 400) {
      currentCameraFar = targetFar;
      camera.far = currentCameraFar;
      camera.updateProjectionMatrix();
    }
    const desiredSkyR = currentCameraFar * 0.88;
    skyDome.scale.setScalar(desiredSkyR / baseSkyRadius);
  };
  syncCameraFar();

  // Train, timetable, physics, and visuals
  let currentTrain = TRAIN_LIST[0];
  let currentService = services[0];
  let cameraMode: CameraMode = 'cab';
  let paused = false;
  let tracksideAnchorS = 400;
  let tracksideSide: -1 | 1 = 1;

  const timetable = new TimetableService(route, currentService);
  let physics = new TrainPhysics(currentTrain, spline);
  const trainModel = new TrainVisualModel(currentTrain);
  scene.add(trainModel.group);

  const audio = new TrainAudio();
  let topBarHandle!: ReturnType<typeof buildTopBar>;
  let railMap!: RailMapPanel;

  const setTrain = (next: TrainSpec) => {
    currentTrain = next;
    physics.setTrainSpec(next);
    trainModel.rebuild(next);
    trainModel.setCabViewMode(cameraMode === 'cab');
    instruments.setTrain(next);
    topBarHandle?.setTrainValue(next.id);
  };

  const switchRouteIfNeeded = (targetRouteId: string) => {
    if (targetRouteId === route.id) return;
    const nextRoute = routeMap.get(targetRouteId);
    const nextSpline = physicsSplines.get(targetRouteId);
    if (!nextRoute || !nextSpline) return;

    activeSignals.group.visible = false;
    route = nextRoute;
    spline = nextSpline;
    activeSignals = signalsByRoute.get(route.id)!;
    activeSignals.group.visible = true;

    physics = new TrainPhysics(currentTrain, spline);
    timetable.setRoute(route);
    railMap.setRoute(route);
  };

  const applyService = (service = currentService, startStationId?: string) => {
    currentService = service;
    switchRouteIfNeeded(service.routeId);
    // Auto-select RegioFox 847 when switching from an electric train to the non-electrified Semmering route
    if (service.recommendedTrainId && currentTrain.propulsion === 'electric') {
      const rec = TRAIN_LIST.find((t) => t.id === service.recommendedTrainId);
      if (rec) setTrain(rec);
    }
    const spawn = timetable.startService(service, startStationId);
    physics.reset(spawn.startS, spawn.dir, spawn.trackIndex, true);
    controls.resetForService(true);
    weather.setTimeHours(timetable.clockSec / 3600);
    tracksideAnchorS = spawn.startS + spawn.dir * 165;
    trainModel.setCabViewMode(cameraMode === 'cab');
    topBarHandle?.setServiceValue(service.id);
  };

  const cycleCamera = () => {
    cameraMode = cameraMode === 'cab' ? 'orbit' : cameraMode === 'orbit' ? 'trackside' : 'cab';
    trainModel.setCabViewMode(cameraMode === 'cab');
    if (cameraMode === 'trackside') {
      tracksideAnchorS = Math.max(30, Math.min(spline.lengthM - 30, physics.s + physics.serviceDir * 155));
      tracksideSide = physics.serviceDir === 1 ? 1 : -1;
    }
    topBarHandle?.setCameraLabel(cameraMode);
  };

  const toggleMap = () => {
    const isOpen = railMap.toggle();
    topBarHandle.setNavMapActive(isOpen);
  };

  const controls = new TrainControls(renderer.domElement, {
    onPauseToggle: () => {
      paused = !paused;
      topBarHandle.setPauseBanner(paused);
    },
    onReset: () => applyService(currentService),
    onNavMapToggle: toggleMap,
    onCameraCycle: cycleCamera,
    onSkipWait: () => {
      if (timetable.skipWaitToDeparture()) {
        weather.setTimeHours(timetable.clockSec / 3600);
      }
    },
    onClearSpad: () => physics.clearSpadIfStopped(),
  });

  const instruments = new TrainInstrumentPanel(instrumentsEl, timetableEl, currentTrain, {
    onToggleDoors: () => controls.toggleDoors(),
    onTogglePantograph: () => controls.togglePantograph(),
    onToggleArr: () => controls.toggleArr(),
    onCycleHeadlights: () => controls.cycleHeadlights(),
    onToggleEmergencyBrake: () => controls.toggleEmergencyBrake(),
    onSkipWait: () => {
      if (timetable.skipWaitToDeparture()) {
        weather.setTimeHours(timetable.clockSec / 3600);
      }
    },
  });

  railMap = new RailMapPanel(meta, route, {
    onJumpToStation: (stationId) => {
      applyService(currentService, stationId);
    },
  });

  const setSeason = (season: SeasonId) => {
    const pal = applyTerrainSeason(seasonUniforms, season);
    hemiLight.groundColor.set(pal.hemiGround);
    topBarHandle?.setSeasonActive(season);
  };

  topBarHandle = buildTopBar(topBarEl, TRAIN_LIST, services, weather.state, {
    onTrainChange: (id) => {
      const next = TRAIN_LIST.find((t) => t.id === id);
      if (next) setTrain(next);
    },
    onServiceChange: (serviceId) => {
      const next = services.find((s) => s.id === serviceId);
      if (next) applyService(next);
    },
    onCameraCycle: cycleCamera,
    onNavMapToggle: toggleMap,
    onAudioToggle: () => audio.toggle(),
    onReset: () => applyService(currentService),
    onWeatherChange: (patch) => {
      if (patch.level !== undefined) weather.setLevel(patch.level);
      if (patch.maxVisibilityKm !== undefined) weather.setMaxVisibilityKm(patch.maxVisibilityKm);
      if (patch.timeHours !== undefined) weather.setTimeHours(patch.timeHours);
      syncCameraFar();
      topBarHandle.updateWeatherLabel(weather.state, buildingsManager.getStats());
    },
    onSeasonChange: setSeason,
    onLoadLiveMetar: async () => {
      const metar = await fetchLiveMetar('LKPR');
      const pragueNow = getPragueTimeHours();
      weather.applyLiveMetar(metar, pragueNow);
      syncCameraFar();
      topBarHandle.updateWeatherLabel(weather.state, buildingsManager.getStats());
      return metar;
    },
    onBuildingModeChange: (mode) => {
      buildingsManager.setMode(mode);
      topBarHandle.updateWeatherLabel(weather.state, buildingsManager.getStats());
    },
    onMobileToggle: () => mobileCtrl.toggle(),
  });

  const mobileCtrl = new MobileTrainController(controls, {
    onEnableAudio: () => {
      if (!audio.enabled) {
        const on = audio.toggle();
        topBarHandle.setAudioActive(on);
      }
    },
    onModeChange: (on) => topBarHandle.setMobileActive(on),
    onCameraCycle: cycleCamera,
    onStartPlay: () => {
      topBarHandle.setTopBarCollapsed(true);
      instruments.setTimetableCollapsed(true);
    },
  });
  if (isTouch) mobileCtrl.setEnabled(true, true);

  applyService(currentService);

  // Lightweight inspection helper for automated route QA screenshots
  (window as unknown as Record<string, unknown>).__trainSim = {
    selectService(serviceId: string) {
      const next = services.find((s) => s.id === serviceId);
      if (next) applyService(next);
    },
    selectTrain(trainId: string) {
      const next = TRAIN_LIST.find((t) => t.id === trainId);
      if (next) setTrain(next);
    },
    setSeason(season: SeasonId) {
      setSeason(season);
    },
    setCabLook(yaw: number, pitch = 0) {
      controls.cabYaw = yaw;
      controls.cabPitch = pitch;
    },
    setMobileMode(on: boolean, showWelcome = false) {
      mobileCtrl.setEnabled(on, showWelcome);
    },
    setTopBarCollapsed(collapsed: boolean) {
      topBarHandle.setTopBarCollapsed(collapsed);
    },
    setTimetableCollapsed(collapsed: boolean) {
      instruments.setTimetableCollapsed(collapsed);
    },
    jumpTo(s: number, camMode?: CameraMode, timeHour?: number, headlights?: 0 | 1 | 2) {
      physics.reset(s, currentService.dir, currentService.trackIndex, false);
      controls.state.doorsOpen = false;
      if (headlights !== undefined) controls.state.headlights = headlights;
      if (timeHour !== undefined) weather.setTimeHours(timeHour);
      if (camMode) {
        cameraMode = camMode;
        trainModel.setCabViewMode(cameraMode === 'cab');
        topBarHandle?.setCameraLabel(cameraMode);
      }
      for (const tw of trackWorlds) tw.updateLod(physics.carPoses[0].position);
      for (const cw of catenaryWorlds) cw.updateLod(physics.carPoses[0].position);
      for (const scw of sceneryWorlds) scw.updateLod(physics.carPoses[0].position);
    },
    getRouteSummary: () => ({
      routeId: route.id,
      trainId: currentTrain.id,
      tunnels: spline.tunnelSpans,
      overpasses: route.roadOverpasses,
      crossings: route.crossings,
      junction: route.junction ?? null,
      stations: route.stations.map((st) => ({ id: st.id, name: st.name, s: st.s })),
    }),
  };

  // PHASES 2–3: Progressive non-blocking background streaming (3D buildings + 2D nav map layers; 3D terrain & roads stream via RailWorldStreamer)
  void (async () => {
    try {
      loadPill.textContent = 'Načítám 3D budovy koridoru…';
      const bldgRes = await fetch('./data/praha-beroun/buildings.bin');
      const bldgBuf = await bldgRes.arrayBuffer();
      buildingsManager.loadBuffer(bldgBuf);

      loadPill.textContent = 'Načítám vrstvy traťové mapy…';
      const [infraRes, coverRes] = await Promise.all([
        fetch('./data/praha-beroun/infra.json'),
        fetch('./data/praha-beroun/cover.json'),
      ]);
      const [infra, cover] = (await Promise.all([infraRes.json(), coverRes.json()])) as [InfraData, CoverData];
      railMap.setInfraData(infra);
      railMap.setCoverData(cover);
    } catch (err) {
      console.warn('Background scenery streaming warning:', err);
    } finally {
      loadPill.classList.add('done');
      setTimeout(() => loadPill.remove(), 400);
    }
  })();

  window.addEventListener('resize', () => {
    camera.aspect = window.innerWidth / window.innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(window.innerWidth, window.innerHeight);
  });

  const FIXED_DT = 1 / 120;
  let accumulator = 0;
  let lastTime = performance.now();
  let uiClockAccum = 0;
  let lodAccum = 0;
  const eyePos = new THREE.Vector3();
  const eyeQuat = new THREE.Quaternion();
  const cabLookEuler = new THREE.Euler(0, 0, 0, 'YXZ');
  const cabLookQuat = new THREE.Quaternion();
  const lookTarget = new THREE.Vector3();

  function frame(now: number): void {
    requestAnimationFrame(frame);
    const rawDt = Math.max(0.001, (now - lastTime) / 1000);
    const frameDt = Math.min(0.05, rawDt);
    lastTime = now;

    const rain = weather.getRainIntensity();
    let ttSnap = timetable.update(paused ? 0 : frameDt, physics.s, physics.speedMps, controls.state.doorsOpen);

    if (!paused) {
      const telNow = physics.getTelemetry();
      controls.update(frameDt, telNow.speedKmh, telNow.maxLineSpeedKmh);
      accumulator += frameDt;
      while (accumulator >= FIXED_DT) {
        physics.step(FIXED_DT, controls.state, rain, (id) => timetable.getSignalAspect(id));
        accumulator -= FIXED_DT;
      }
      ttSnap = timetable.update(0, physics.s, physics.speedMps, controls.state.doorsOpen);
    }

    const telemetry = physics.getTelemetry();
    const darkness = weather.getDarknessFactor();
    const isNight = weather.isNight();

    // Update train 3D model, signals, crossings, and station night lighting
    trainModel.update(
      physics.carPoses,
      telemetry.doorOpenFrac,
      telemetry.pantographFrac,
      controls.state.headlights,
      darkness,
      telemetry.inTunnel,
      rain,
      paused ? 0 : frameDt,
    );
    activeSignals.updateSignals((id) => timetable.getSignalAspect(id));
    const timeSec = now * 0.001;
    const sJ = junctionInfo?.sJunction ?? Infinity;
    const onTrunk = route.id === trunkRoute.id;
    trunkScenery.updateCrossings(onTrunk || physics.s <= sJ ? physics.s : null, timeSec);
    if (branchScenery) {
      branchScenery.updateCrossings(!onTrunk && physics.s > sJ ? physics.s - sJ : null, timeSec);
    }
    for (const sw of stationWorlds) sw.setNightMode(isNight);

    // Camera positioning by active camera mode
    if (cameraMode === 'cab') {
      physics.getCabEyePose(eyePos, eyeQuat);
      if (Math.abs(controls.cabYaw) > 1e-4 || Math.abs(controls.cabPitch) > 1e-4) {
        cabLookEuler.set(controls.cabPitch, controls.cabYaw, 0, 'YXZ');
        cabLookQuat.setFromEuler(cabLookEuler);
        eyeQuat.multiply(cabLookQuat);
      }
      camera.position.copy(eyePos);
      camera.quaternion.copy(eyeQuat);
    } else if (cameraMode === 'orbit') {
      const centerCar = physics.carPoses[Math.floor(physics.carPoses.length / 2)] ?? physics.carPoses[0];
      lookTarget.copy(centerCar.position).add(new THREE.Vector3(0, 2.3, 0));
      const baseYaw = Math.atan2(physics.lastSample.tx * physics.serviceDir, physics.lastSample.tz * physics.serviceDir);
      const yaw = baseYaw + controls.orbitYaw;
      const pitch = controls.orbitPitch;
      const dist = controls.orbitDist;
      const horiz = Math.cos(pitch) * dist;
      eyePos.set(
        lookTarget.x + Math.sin(yaw) * horiz,
        lookTarget.y + Math.sin(pitch) * dist,
        lookTarget.z + Math.cos(yaw) * horiz,
      );
      camera.position.copy(eyePos);
      camera.lookAt(lookTarget);
    } else {
      // Trackside pass-by camera
      const signedDelta = (tracksideAnchorS - physics.s) * physics.serviceDir;
      if (signedDelta < -130 || signedDelta > 380) {
        tracksideAnchorS = Math.max(30, Math.min(spline.lengthM - 30, physics.s + physics.serviceDir * 175));
      }
      const smp = spline.sample(tracksideAnchorS, tracksideSide * 11.5);
      eyePos.set(smp.x, smp.y + 3.2, smp.z);
      const frontPose = physics.carPoses[0];
      lookTarget.copy(frontPose.position).add(new THREE.Vector3(0, 2.2, 0));
      camera.position.copy(eyePos);
      camera.lookAt(lookTarget);
    }

    skyDome.position.copy(camera.position);
    weather.update(paused ? 0 : frameDt, camera.position, physics.velocityWorld);
    worldStreamer.update(rawDt, camera.position.x, camera.position.z);
    buildingsManager.update(rawDt, camera.position, weather.getEffectiveVisibilityM());

    lodAccum += frameDt;
    if (lodAccum >= 0.2) {
      lodAccum = 0;
      for (const tw of trackWorlds) tw.updateLod(camera.position);
      for (const cw of catenaryWorlds) cw.updateLod(camera.position);
      for (const scw of sceneryWorlds) scw.updateLod(camera.position);
    }

    uiClockAccum += frameDt;
    if (uiClockAccum >= 0.5) {
      uiClockAccum = 0;
      syncCameraFar();
      topBarHandle.updateWeatherLabel(weather.state, buildingsManager.getStats());
    }

    instruments.update(telemetry, controls.state, ttSnap);
    mobileCtrl.syncUi();
    railMap.updateTrain(telemetry.x, telemetry.z, telemetry.headingDeg, (id) => timetable.getSignalAspect(id));

    audio.update({
      propulsion: telemetry.propulsion,
      engineRpm: telemetry.engineRpm,
      speedKmh: telemetry.speedKmh,
      effortFrac: telemetry.effortFrac,
      linePowered: telemetry.linePowered,
      brakeCylBar: telemetry.brakeCylBar,
      odometerM: telemetry.odometerM,
      horn: controls.state.horn,
      doorsOpen: controls.state.doorsOpen,
      inTunnel: telemetry.inTunnel,
      alertActive: telemetry.spadTripped || telemetry.overspeed,
    });

    renderer.render(scene, camera);
  }

  requestAnimationFrame(frame);
}

bootstrap().catch((err) => {
  console.error('Failed to start train simulator:', err);
  document.body.innerHTML = `<pre style="color:#f87171;padding:20px;">Chyba načítání simulátoru:\n${String(err)}</pre>`;
});
