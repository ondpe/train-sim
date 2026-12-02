export interface RegionMetadata {
  region: string;
  originLat: number;
  originLon: number;
  halfSizeX: number;
  halfSizeZ: number;
  gridX: number;
  gridZ: number;
  stepX: number;
  stepZ: number;
  elevationScale: number;
  minElevM: number;
  maxElevM: number;
}

export interface InfraData {
  water: number[][];
  waterways: number[][];
  /** Road/rail polylines: m=motorway, t=trunk, p=primary, s=secondary, u=urban minor street, r=parallel yard rail */
  roads: { c: 'm' | 't' | 'p' | 's' | 'u' | 'r'; p: number[] }[];
}

export interface CoverData {
  forest: number[][];
  urban: number[][];
}

export type BuildingMode = 'auto' | 'high' | 'off';

export type TrackStructure = 'ground' | 'embankment' | 'bridge' | 'tunnel';

export interface RoutePointRaw {
  s: number;
  x: number;
  y: number;
  z: number;
  /** g=ground, e=embankment, b=bridge, t=tunnel */
  st: 'g' | 'e' | 'b' | 't';
  /** Max line speed (km/h) */
  v: number;
}

export interface StationData {
  id: string;
  name: string;
  s: number;
  km: number;
  x: number;
  y: number;
  z: number;
  tier: 'major' | 'station' | 'halt';
  platformLenM: number;
  side: 'island' | 'outer';
  schedMinFromPraha: number;
}

export interface SignalPlacement {
  id: string;
  kind: 'departure' | 'distant' | 'block';
  stationId: string;
  s: number;
  dir: 1 | -1;
  trackIndex: 0 | 1;
}

export interface CrossingPlacement {
  s: number;
  roadAngleRad: number;
}

export interface RoadOverpassPlacement {
  s: number;
  roadAngleRad: number;
  widthM: number;
  roadClass: 'm' | 't' | 'p' | 's';
}

export interface RetainingWallSpan {
  s0: number;
  s1: number;
  side: -1 | 1;
  heightM: number;
  kind: 'concrete' | 'stone';
}

export interface NoiseBarrierSpan {
  s0: number;
  s1: number;
  side: -1 | 1;
}

export interface RouteData {
  id: string;
  name: string;
  electrified: '3kV_DC' | '25kV_AC' | 'none';
  /** If set, overhead catenary ends at this arc-length s (m) */
  electrifiedUntilS?: number;
  /** Number of main tracks (1 = single-track, 2 = double-track, default 2) */
  trackCount?: 1 | 2;
  trackGaugeM: number;
  trackSpacingM: number;
  lengthM: number;
  points: RoutePointRaw[];
  stations: StationData[];
  signals: SignalPlacement[];
  crossings: CrossingPlacement[];
  roadOverpasses: RoadOverpassPlacement[];
  retainingWalls?: RetainingWallSpan[];
  noiseBarriers?: NoiseBarrierSpan[];
}
