/**
 * Shared types and material presets for linear-elastic structural load
 * simulations between the Python FEA worker, server API, MCP `check_load`,
 * and interactive 3D viewport.
 */

export type Vec3 = [number, number, number];

interface SimRegion {
  kind: "face" | "point" | "contact";
  center: Vec3;
  normal?: Vec3;
  area?: number;
  bbox?: [number, number, number, number, number, number];
}

export interface SimClamp {
  id: string;
  label: string;
  faceIds?: string[];
  regions?: SimRegion[];
  point?: Vec3;
  normal?: Vec3;
  radius?: number;
}

export interface SimForce {
  id: string;
  label: string;
  faceIds?: string[];
  regions?: SimRegion[];
  point?: Vec3;
  normal?: Vec3;
  radius?: number;
  /** Force vector in Newtons (world/part coordinates). */
  vector: Vec3;
}

interface SimPrintSettings {
  mode: "solid" | "printed";
  walls?: number;
  lineWidth?: number;
  infill?: number;
  sustained?: boolean;
  /** Build-plate layer normal in part coordinates (derived from `printed()` or +Z). */
  layerNormal?: Vec3;
}

interface SimLimits {
  maxDeflectionMm?: number;
  requiredSafetyFactor?: number;
}

export type SimQuality = "fast" | "standard" | "fine";

export interface SimScenario {
  id: string;
  name: string;
  body: number;
  material: string;
  printSettings: SimPrintSettings;
  clamps: SimClamp[];
  forces: SimForce[];
  limits: SimLimits;
  /** True when the scenario came from `clamp()`/`load()` calls in main.py. */
  declared?: boolean;
  /** True when the user modified a declared scenario in the viewport. */
  edited?: boolean;
}

export interface DeclaredLoadCase {
  name: string;
  body: number;
  clamps: Array<{ id: string; label: string; regions: SimRegion[]; radius?: number }>;
  forces: Array<{ id: string; label: string; vector: Vec3; regions: SimRegion[]; radius?: number }>;
  maxDeflectionMm?: number;
  requiredSafetyFactor?: number;
  sustained?: boolean;
  material?: string;
}

export interface SimSolveRequest {
  body: number;
  clamps: SimClamp[];
  forces: SimForce[];
  material: string;
  printSettings: SimPrintSettings;
  limits?: SimLimits;
  quality?: SimQuality;
  includeFields?: boolean;
}

interface SimOrientationRank {
  label: string;
  normal: Vec3;
  interlayerTensionMpa: number;
  interlayerShearMpa: number;
  safetyFactor: number;
  recommended: boolean;
}

export interface SimResultFields {
  vertexCount: number;
  triangleCount: number;
  forceCount: number;
  positionsB64: string;
  normalsB64: string;
  indicesB64: string;
  displacementsB64: string;
  stressesB64: string;
}

export interface SimResult {
  ok: true;
  build: string;
  body: number;
  quality: SimQuality;
  material: {
    id: string;
    name: string;
    E_mpa: number;
    nu: number;
    yieldXyMpa: number;
    yieldZMpa: number | null;
    limitMpa: number;
    brittle: boolean;
    printed: boolean;
    sustained: boolean;
    notes: string;
  };
  printModel: {
    mode: "solid" | "printed";
    note: string;
    coreRatio: number;
  };
  metrics: {
    maxDeflectionMm: number;
    maxDeflectionAt: Vec3;
    p995StressMpa: number;
    p95StressMpa: number;
    peakStressMpa: number;
    designStressMpa: number;
    peakAt: Vec3;
    peakDisp?: Vec3;
    singularitySuspected: boolean;
    safetyFactor: number;
    safetyFactorXy: number;
    limitingMode: string;
    overloadedPct: number;
    yieldsAtScale: number;
    maxDeflectionLimitMm: number;
    requiredSafetyFactor: number;
    deflectionPass: boolean;
    strengthPass: boolean;
    autoExaggerate: number;
  };
  orientations: SimOrientationRank[];
  bestOrientation: SimOrientationRank | null;
  clamps: Array<{ id: string; label: string; matchedNodes: number }>;
  forces: Array<{ id: string; label: string; matchedNodes: number; magnitudeN: number }>;
  warnings: string[];
  meshStats: {
    tets: number;
    nodes: number;
    dofs: number;
    hMm: number;
    diagMm: number;
    displayVertices: number;
    meshHit: boolean;
    factorHit: boolean;
    meshMs: number;
    assembleMs: number;
    factorMs: number;
    solveMs: number;
    totalMs: number;
  };
  fields?: SimResultFields;
}

export interface SimMaterialOption {
  id: string;
  name: string;
  E_mpa: number;
  yieldXyMpa: number;
  yieldZMpa: number | null;
  printed: boolean;
}

export const SIM_MATERIALS: readonly SimMaterialOption[] = [
  { id: "PLA", name: "PLA", E_mpa: 3300, yieldXyMpa: 50, yieldZMpa: 26, printed: true },
  { id: "PETG", name: "PETG", E_mpa: 2100, yieldXyMpa: 42, yieldZMpa: 27, printed: true },
  { id: "ABS", name: "ABS", E_mpa: 2200, yieldXyMpa: 40, yieldZMpa: 22, printed: true },
  { id: "ASA", name: "ASA", E_mpa: 2150, yieldXyMpa: 42, yieldZMpa: 23, printed: true },
  { id: "PC-ABS", name: "PC-ABS", E_mpa: 2400, yieldXyMpa: 45, yieldZMpa: 27, printed: true },
  { id: "PA", name: "PA (Nylon)", E_mpa: 1700, yieldXyMpa: 55, yieldZMpa: 36, printed: true },
  { id: "PC", name: "PC", E_mpa: 2350, yieldXyMpa: 58, yieldZMpa: 30, printed: true },
  { id: "ALUMINUM", name: "6061-T6 Aluminum", E_mpa: 68900, yieldXyMpa: 240, yieldZMpa: null, printed: false },
  { id: "STEEL", name: "Mild Steel", E_mpa: 200000, yieldXyMpa: 250, yieldZMpa: null, printed: false },
] as const;

export interface SimInitResponse {
  ok: true;
  build: string | null;
  scenarios: SimScenario[];
  printDefaults: {
    material: string;
    walls: number;
    infill: number;
    mode: "solid" | "printed";
    layerNormal?: Vec3;
  };
  materials: readonly SimMaterialOption[];
}
