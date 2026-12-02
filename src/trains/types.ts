export interface TrainCarSpec {
  role: 'head_front' | 'middle' | 'head_rear';
  lengthM: number;
  widthM: number;
  heightM: number;
  bogieOffsetM: number;
  hasPantograph: boolean;
  doorPositionsM: number[];
}

export interface TrainSpec {
  id: string;
  name: string;
  shortName: string;
  manufacturer: string;
  description: string;
  propulsion: 'electric' | 'diesel';
  noseStyle?: 'panter' | 'fox';
  totalLengthM: number;
  massKg: number;
  /** Driven axle weight fraction (for adhesion limit) */
  drivenMassFraction: number;
  /** Rotating mass inertia factor (e.g. 0.08 = +8%) */
  rotationalFactor: number;
  maxSpeedKmh: number;
  maxPowerW: number;
  maxTractiveForceN: number;
  /** Max electrodynamic (regenerative) braking force (N) */
  maxEdbForceN: number;
  /** Max pneumatic friction braking force (N) */
  maxPneumaticBrakeN: number;
  /** Emergency brake total force (N) */
  emergencyBrakeN: number;
  /** Davis resistance coefficients: F = A + B*v + C*v^2 (N, v in m/s) */
  davisA: number;
  davisB: number;
  davisC: number;
  /** Line voltage kV (3.0 for 3 kV DC) */
  lineVoltageKv: number;
  /** Cab eye offset relative to front car center: [right, up above rail, forward] */
  cabEyeHeightM: number;
  cars: TrainCarSpec[];
  livery: {
    bodyLight: string;
    bodyBlue: string;
    accentCyan: string;
    roofGrey: string;
    windowDark: string;
    bogieDark: string;
  };
}
