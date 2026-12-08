import * as THREE from 'three';

export type SeasonId = 'spring' | 'summer' | 'autumn' | 'winter';

export interface SeasonPalette {
  id: SeasonId;
  label: string;
  valley: string;
  fieldA: string;
  fieldB: string;
  upland: string;
  mountain: string;
  forestA: string;
  forestB: string;
  urban: string;
  industrial: string;
  slopeRock: string;
  cliffRock: string;
  water: string;
  snow: string;
  snowLineM: number;
  hemiGround: string;
}

export const SEASON_PALETTES: Record<SeasonId, SeasonPalette> = {
  spring: {
    id: 'spring',
    label: 'Jaro',
    valley: '#78a854',
    fieldA: '#94ba62',
    fieldB: '#c8c45e',
    upland: '#6f9650',
    mountain: '#5e7a4e',
    forestA: '#3e6e39',
    forestB: '#538243',
    urban: '#b99d88',
    industrial: '#9da2ab',
    slopeRock: '#7e7d6c',
    cliffRock: '#6b685f',
    water: '#2c76b5',
    snow: '#edf2f8',
    snowLineM: 1280,
    hemiGround: '#5f774c',
  },
  summer: {
    id: 'summer',
    label: 'Léto',
    valley: '#6b944f',
    fieldA: '#8ba159',
    fieldB: '#b9a864',
    upland: '#698349',
    mountain: '#596e47',
    forestA: '#335933',
    forestB: '#44683b',
    urban: '#b79882',
    industrial: '#9a9fa8',
    slopeRock: '#7c7866',
    cliffRock: '#6a665c',
    water: '#296fa8',
    snow: '#edf2f8',
    snowLineM: 1850,
    hemiGround: '#5a6b48',
  },
  autumn: {
    id: 'autumn',
    label: 'Podzim',
    valley: '#7d8a4b',
    fieldA: '#9e8d52',
    fieldB: '#8e6f49',
    upland: '#786e46',
    mountain: '#625d49',
    forestA: '#8f552e',
    forestB: '#405734',
    urban: '#ae8f7a',
    industrial: '#94979f',
    slopeRock: '#7a7263',
    cliffRock: '#656058',
    water: '#2b618c',
    snow: '#eaeff5',
    snowLineM: 1320,
    hemiGround: '#6b5e46',
  },
  winter: {
    id: 'winter',
    label: 'Zima',
    valley: '#cfd9e3',
    fieldA: '#dce4ec',
    fieldB: '#cad4df',
    upland: '#d7e0ea',
    mountain: '#e6edf5',
    forestA: '#2d443c',
    forestB: '#495f58',
    urban: '#a6aeb8',
    industrial: '#959ca6',
    slopeRock: '#6f737a',
    cliffRock: '#595e66',
    water: '#224c73',
    snow: '#e7eef6',
    snowLineM: 160,
    hemiGround: '#8c99a8',
  },
};

export interface TerrainSeasonUniforms {
  uValleyCol: { value: THREE.Color };
  uFieldACol: { value: THREE.Color };
  uFieldBCol: { value: THREE.Color };
  uUplandCol: { value: THREE.Color };
  uMountainCol: { value: THREE.Color };
  uForestACol: { value: THREE.Color };
  uForestBCol: { value: THREE.Color };
  uUrbanCol: { value: THREE.Color };
  uIndCol: { value: THREE.Color };
  uSlopeRockCol: { value: THREE.Color };
  uCliffRockCol: { value: THREE.Color };
  uWaterCol: { value: THREE.Color };
  uSnowCol: { value: THREE.Color };
  uSnowLineM: { value: number };
}

export function createTerrainSeasonUniforms(initial: SeasonId = 'summer'): TerrainSeasonUniforms {
  const p = SEASON_PALETTES[initial];
  return {
    uValleyCol: { value: new THREE.Color(p.valley) },
    uFieldACol: { value: new THREE.Color(p.fieldA) },
    uFieldBCol: { value: new THREE.Color(p.fieldB) },
    uUplandCol: { value: new THREE.Color(p.upland) },
    uMountainCol: { value: new THREE.Color(p.mountain) },
    uForestACol: { value: new THREE.Color(p.forestA) },
    uForestBCol: { value: new THREE.Color(p.forestB) },
    uUrbanCol: { value: new THREE.Color(p.urban) },
    uIndCol: { value: new THREE.Color(p.industrial) },
    uSlopeRockCol: { value: new THREE.Color(p.slopeRock) },
    uCliffRockCol: { value: new THREE.Color(p.cliffRock) },
    uWaterCol: { value: new THREE.Color(p.water) },
    uSnowCol: { value: new THREE.Color(p.snow) },
    uSnowLineM: { value: p.snowLineM },
  };
}

export function applyTerrainSeason(uniforms: TerrainSeasonUniforms, season: SeasonId): SeasonPalette {
  const p = SEASON_PALETTES[season];
  uniforms.uValleyCol.value.set(p.valley);
  uniforms.uFieldACol.value.set(p.fieldA);
  uniforms.uFieldBCol.value.set(p.fieldB);
  uniforms.uUplandCol.value.set(p.upland);
  uniforms.uMountainCol.value.set(p.mountain);
  uniforms.uForestACol.value.set(p.forestA);
  uniforms.uForestBCol.value.set(p.forestB);
  uniforms.uUrbanCol.value.set(p.urban);
  uniforms.uIndCol.value.set(p.industrial);
  uniforms.uSlopeRockCol.value.set(p.slopeRock);
  uniforms.uCliffRockCol.value.set(p.cliffRock);
  uniforms.uWaterCol.value.set(p.water);
  uniforms.uSnowCol.value.set(p.snow);
  uniforms.uSnowLineM.value = p.snowLineM;
  return p;
}

const SHARED_TERRAIN_GLSL_HELPERS = /* glsl */ `
float tHash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

float tNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = tHash21(i);
  float b = tHash21(i + vec2(1.0, 0.0));
  float c = tHash21(i + vec2(0.0, 1.0));
  float d = tHash21(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

float tFbm(vec2 p) {
  float v = 0.0;
  v += 0.62 * tNoise(p);
  v += 0.28 * tNoise(p * 2.13 + vec2(17.1, 31.4));
  v += 0.10 * tNoise(p * 4.47 + vec2(5.3, 11.7));
  return v;
}

float tFieldPatch(vec2 xz) {
  vec2 rot = vec2(xz.x * 0.88 - xz.y * 0.47, xz.x * 0.47 + xz.y * 0.88);
  vec2 cell = floor(rot / 380.0);
  vec2 f = fract(rot / 380.0);
  vec2 s = smoothstep(0.06, 0.22, f) * (1.0 - smoothstep(0.78, 0.94, f));
  float h00 = tHash21(cell);
  float h10 = tHash21(cell + vec2(1.0, 0.0));
  float h01 = tHash21(cell + vec2(0.0, 1.0));
  float h11 = tHash21(cell + vec2(1.0, 1.0));
  float soft = mix(mix(h00, h10, smoothstep(0.0, 1.0, f.x)), mix(h01, h11, smoothstep(0.0, 1.0, f.x)), smoothstep(0.0, 1.0, f.y));
  return mix(soft, h00, s.x * s.y * 0.55);
}
`;

export interface TileMaskCutoutConfig {
  uTileMask: { value: THREE.DataTexture };
  uMaskMin: { value: THREE.Vector2 };
  uOriginLon: { value: number };
  uOriginLat: { value: number };
  uMPerLon: { value: number };
  uMPerLat: { value: number };
  maskSize: number;
}

/**
 * Smooth, painterly heatmap-style terrain material (from prague-flight-sim):
 * - Supports streamed z=12 splat textures (R=forest, G=urban, B=industrial, A=water),
 * - Supports vertex-attribute semantic weights (`useCorridorAttrs`) for the high-res 6.7 m rail corridor,
 * - Supports GPU tile-mask cutout (`cutout`) for distant horizon base terrain,
 * - Shares `seasonUniforms` so switching Jaro/Léto/Podzim/Zima updates the entire world instantaneously!
 */
export function createSmoothTerrainMaterial(
  seasonUniforms: TerrainSeasonUniforms,
  options: {
    splatTex?: THREE.DataTexture;
    cutout?: TileMaskCutoutConfig;
    useCorridorAttrs?: boolean;
  } = {},
): THREE.MeshPhongMaterial {
  const hasSplat = Boolean(options.splatTex);
  const hasCutout = Boolean(options.cutout);
  const useCorr = Boolean(options.useCorridorAttrs);

  const mat = new THREE.MeshPhongMaterial({
    color: '#ffffff',
    specular: new THREE.Color('#8ec2e6'),
    shininess: 38,
    flatShading: false,
  });

  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uValleyCol = seasonUniforms.uValleyCol;
    shader.uniforms.uFieldACol = seasonUniforms.uFieldACol;
    shader.uniforms.uFieldBCol = seasonUniforms.uFieldBCol;
    shader.uniforms.uUplandCol = seasonUniforms.uUplandCol;
    shader.uniforms.uMountainCol = seasonUniforms.uMountainCol;
    shader.uniforms.uForestACol = seasonUniforms.uForestACol;
    shader.uniforms.uForestBCol = seasonUniforms.uForestBCol;
    shader.uniforms.uUrbanCol = seasonUniforms.uUrbanCol;
    shader.uniforms.uIndCol = seasonUniforms.uIndCol;
    shader.uniforms.uSlopeRockCol = seasonUniforms.uSlopeRockCol;
    shader.uniforms.uCliffRockCol = seasonUniforms.uCliffRockCol;
    shader.uniforms.uWaterCol = seasonUniforms.uWaterCol;
    shader.uniforms.uSnowCol = seasonUniforms.uSnowCol;
    shader.uniforms.uSnowLineM = seasonUniforms.uSnowLineM;

    if (options.splatTex) {
      shader.uniforms.uSplatMap = { value: options.splatTex };
    }
    if (options.cutout) {
      shader.uniforms.uTileMask = options.cutout.uTileMask;
      shader.uniforms.uMaskMin = options.cutout.uMaskMin;
      shader.uniforms.uOriginLon = options.cutout.uOriginLon;
      shader.uniforms.uOriginLat = options.cutout.uOriginLat;
      shader.uniforms.uMPerLon = options.cutout.uMPerLon;
      shader.uniforms.uMPerLat = options.cutout.uMPerLat;
    }

    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
varying vec3 vTerrainWorldPos;
varying vec3 vTerrainWorldNormal;
${hasSplat ? 'varying vec2 vTerrainUv;' : ''}
${useCorr ? 'attribute vec4 aLandWeights;\nattribute vec2 aEarthKind;\nvarying vec4 vLandWeights;\nvarying vec2 vEarthKind;' : ''}`,
      )
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
vec4 tWorldPos = modelMatrix * vec4(transformed, 1.0);
vTerrainWorldPos = tWorldPos.xyz;
vTerrainWorldNormal = normalize(mat3(modelMatrix) * objectNormal);
${hasSplat ? 'vTerrainUv = uv;' : ''}
${useCorr ? 'vLandWeights = aLandWeights;\nvEarthKind = aEarthKind;' : ''}`,
      );

    const cutoutUniformDecl = hasCutout
      ? `
uniform sampler2D uTileMask;
uniform vec2 uMaskMin;
uniform float uOriginLon;
uniform float uOriginLat;
uniform float uMPerLon;
uniform float uMPerLat;
`
      : '';

    const cutoutMainCode = hasCutout
      ? `
  float cLon = uOriginLon + vTerrainWorldPos.x / uMPerLon;
  float cLat = clamp(uOriginLat - vTerrainWorldPos.z / uMPerLat, -80.0, 80.0);
  float cTx = floor(((cLon + 180.0) / 360.0) * 4096.0);
  float cLatRad = cLat * 0.017453292519943295;
  float cTy = floor((1.0 - log(tan(cLatRad) + 1.0 / cos(cLatRad)) / 3.141592653589793) * 2048.0);
  vec2 cUv = (vec2(cTx, cTy) - uMaskMin + vec2(0.5)) / ${options.cutout!.maskSize.toFixed(1)};
  if (cUv.x >= 0.0 && cUv.x <= 1.0 && cUv.y >= 0.0 && cUv.y <= 1.0) {
    if (texture2D(uTileMask, cUv).r > 0.5) discard;
  }
`
      : '';

    const splatSampleCode = hasSplat
      ? `
  vec4 tSplat = texture2D(uSplatMap, vTerrainUv);
  float tForestW = smoothstep(0.08, 0.72, tSplat.r);
  float tUrbanW = smoothstep(0.10, 0.70, tSplat.g);
  float tIndW = smoothstep(0.10, 0.70, tSplat.b);
  float tWaterW = smoothstep(0.18, 0.62, tSplat.a);
  float tFormW = 0.0;
  float tCutW = 0.0;
`
      : useCorr
        ? `
  float tForestW = clamp(vLandWeights.x, 0.0, 1.0);
  float tUrbanW = clamp(vLandWeights.y, 0.0, 1.0);
  float tIndW = 0.0;
  float tWaterW = clamp(vLandWeights.z, 0.0, 1.0);
  float tFormW = clamp(vLandWeights.w, 0.0, 1.0);
  float tCutW = clamp(vEarthKind.y, 0.0, 1.0);
`
        : `
  float tForestW = 0.0;
  float tUrbanW = 0.0;
  float tIndW = 0.0;
  float tWaterW = 0.0;
  float tFormW = 0.0;
  float tCutW = 0.0;
`;

    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
uniform vec3 uValleyCol;
uniform vec3 uFieldACol;
uniform vec3 uFieldBCol;
uniform vec3 uUplandCol;
uniform vec3 uMountainCol;
uniform vec3 uForestACol;
uniform vec3 uForestBCol;
uniform vec3 uUrbanCol;
uniform vec3 uIndCol;
uniform vec3 uSlopeRockCol;
uniform vec3 uCliffRockCol;
uniform vec3 uWaterCol;
uniform vec3 uSnowCol;
uniform float uSnowLineM;
${hasSplat ? 'uniform sampler2D uSplatMap;\nvarying vec2 vTerrainUv;' : ''}
${useCorr ? 'varying vec4 vLandWeights;\nvarying vec2 vEarthKind;' : ''}
varying vec3 vTerrainWorldPos;
varying vec3 vTerrainWorldNormal;
${cutoutUniformDecl}
${SHARED_TERRAIN_GLSL_HELPERS}`,
      )
      .replace(
        'void main() {',
        `void main() {
${cutoutMainCode}
${splatSampleCode}`,
      )
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
  float tElev = vTerrainWorldPos.y;
  float tElevT = clamp((tElev - 160.0) / 1080.0, 0.0, 1.0);
  float tSlope = 1.0 - clamp(normalize(vTerrainWorldNormal).y, 0.0, 1.0);
  float tMacroNoise = tFbm(vTerrainWorldPos.xz * 0.00055);
  float tDetailNoise = tNoise(vTerrainWorldPos.xz * 0.0024);
  float tPatch = tFieldPatch(vTerrainWorldPos.xz);

  // 1. Base countryside heatmap: smooth elevation + organic agricultural patchwork
  vec3 tFieldCol = mix(uFieldACol, uFieldBCol, smoothstep(0.28, 0.76, tPatch));
  vec3 tBaseCol = mix(uValleyCol, tFieldCol, smoothstep(0.02, 0.24, tElevT));
  tBaseCol = mix(tBaseCol, uUplandCol, smoothstep(0.26, 0.62, tElevT));
  tBaseCol = mix(tBaseCol, uMountainCol, smoothstep(0.62, 0.96, tElevT));
  tBaseCol *= 0.94 + tMacroNoise * 0.12;

  // 2. Draped semantic landcover (forests, residential, industrial)
  vec3 tForestCol = mix(uForestACol, uForestBCol, smoothstep(0.25, 0.75, tMacroNoise * 0.75 + tDetailNoise * 0.25));
  vec3 tLandCol = mix(tBaseCol, tForestCol, tForestW * 0.94);

  vec3 tTownCol = uUrbanCol * (0.94 + tDetailNoise * 0.11);
  vec3 tIndustrialCol = uIndCol * (0.95 + tDetailNoise * 0.09);
  tLandCol = mix(tLandCol, tTownCol, tUrbanW * 0.90);
  tLandCol = mix(tLandCol, tIndustrialCol, tIndW * 0.92);

  // 3. Railway cutting soil/limestone + steep cliff slopes
  float tRockW = smoothstep(0.035, 0.13, tSlope);
  float tCliffW = smoothstep(0.12, 0.26, tSlope);
  tLandCol = mix(tLandCol, uSlopeRockCol, max(tRockW * 0.72 * (1.0 - tUrbanW * 0.6), tCutW * 0.55));
  tLandCol = mix(tLandCol, uCliffRockCol, tCliffW * 0.75);

  // 4. Railway formation / ballast sub-base tint directly under the track bed
  vec3 tFormCol = vec3(0.41, 0.38, 0.34) * (0.95 + tDetailNoise * 0.1);
  tLandCol = mix(tLandCol, tFormCol, tFormW * 0.85);

  // 5. Seasonal snowline
  float tSnowNoise = (tMacroNoise - 0.5) * 90.0;
  float tSnowW = smoothstep(uSnowLineM - 70.0, uSnowLineM + 140.0, tElev + tSnowNoise);
  tSnowW *= (1.0 - smoothstep(0.11, 0.24, tSlope) * 0.82);
  float tSnowStrength = mix(0.88, 0.28, tForestW) * mix(1.0, 0.45, max(tUrbanW, tIndW)) * (1.0 - tFormW * 0.65);
  tLandCol = mix(tLandCol, uSnowCol, tSnowW * tSnowStrength);

  // 6. Water bodies & rivers draped flush on the terrain surface
  vec3 tWaterFinal = uWaterCol * (0.95 + tDetailNoise * 0.08);
  diffuseColor.rgb = mix(tLandCol, tWaterFinal, tWaterW);`,
      )
      .replace(
        '#include <specularmap_fragment>',
        `#include <specularmap_fragment>
  specularStrength = smoothstep(0.28, 0.75, tWaterW) * 0.85;`,
      );
  };

  mat.customProgramCacheKey = () =>
    `cz-train-smooth-terrain-v1-${hasSplat ? 'splat' : useCorr ? 'corr' : 'base'}-${hasCutout ? 'cutout' : 'full'}`;

  return mat;
}
