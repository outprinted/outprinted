/**
 * Shared types and material reference data for linear-elastic structural load
 * simulations between the isolated Netgen/NGSolve FEA worker, server API,
 * advisory MCP `check_load` tool, and interactive 3D viewport.
 */

export type Vec3 = [number, number, number];

export interface SimRegion {
  kind: "face" | "point" | "contact";
  center: Vec3;
  normal?: Vec3;
  area?: number;
  bbox?: [number, number, number, number, number, number];
  boxes?: [number, number, number, number, number, number][];
  cylinders?: Array<{ center: Vec3; axis: 0 | 1 | 2; radius: number; min: number; max: number }>;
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
  mode: "solid";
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
  checkRefinement?: boolean;
}

interface SimModelAssumption {
  mode: "homogeneous_solid";
  validated: false;
  note: string;
}

interface SimReactionBalance {
  appliedForceN: Vec3;
  reactionForceN: Vec3;
  forceErrorPct: number;
  momentErrorPct: number;
  balanced: boolean;
}

export interface SimOrientationRank {
  label: string;
  normal: Vec3;
  interlayerTensionMpa: number;
  interlayerShearMpa: number;
  interactionIndex: number;
  referenceRatio: number;
  recommended: boolean;
  current?: boolean;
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
  gpCount: number;
  gpCoordsB64: string;
  gpWeightsB64: string;
  gpStressesB64: string;
  gpDisplacementsB64: string;
  gpElementH: number;
}

export interface SimResult {
  ok: true;
  build: string;
  body: number;
  quality: SimQuality;
  modelAssumption: SimModelAssumption;
  reactionBalance: SimReactionBalance;
  material: {
    id: string;
    name: string;
    E_mpa: number;
    nu: number;
    yieldXyMpa: number;
    yieldZMpa: number | null;
    shearZMpa: number | null;
    limitMpa: number;
    brittle: boolean;
    printed: boolean;
    sustained: boolean;
    notes: string;
  };
  metrics: {
    maxDeflectionMm: number;
    maxDeflectionAt: Vec3;
    p995StressMpa: number;
    hotRegionStressMpa?: number;
    p95StressMpa: number;
    peakStressMpa: number;
    designStressMpa: number;
    peakAt: Vec3;
    peakDisp: Vec3;
    singularitySuspected: boolean;
    refinementChecked: boolean;
    refinementStatus?: "confirmed_singularity" | "converged" | "not_converged" | "skipped";
    refinementNote?: string;
    refinementSkippedReason?: string;
    referenceRatio: number;
    referenceRatioXy: number;
    requiredSafetyFactor?: number;
    limitingMode: string;
    overloadedPct: number;
    yieldsAtScale: number;
    maxDeflectionLimitMm: number;
    deflectionWithinTarget: boolean;
    autoExaggerate: number;
  };
  orientations: SimOrientationRank[];
  bestOrientation: SimOrientationRank | null;
  clamps: Array<{ id: string; label: string; matchedFaces: number; matchedAreaMm2: number; matchedDofs: number }>;
  forces: Array<{ id: string; label: string; matchedFaces: number; matchedAreaMm2: number; magnitudeN: number }>;
  warnings: string[];
  /** That the mesh was made coarser than the part asks for, one of the `warnings`: it bears on every number of the result. */
  coarsened?: string | null;
  meshStats: {
    engine: string;
    tets: number;
    nodes: number;
    dofs: number;
    gpCount: number;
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
  shearZMpa: number | null;
  printed: boolean;
}

export const SIM_MATERIALS: readonly SimMaterialOption[] = [
  { id: "PLA", name: "PLA", E_mpa: 3300, yieldXyMpa: 50, yieldZMpa: 26, shearZMpa: 18, printed: true },
  { id: "PETG", name: "PETG", E_mpa: 2100, yieldXyMpa: 42, yieldZMpa: 27, shearZMpa: 19, printed: true },
  { id: "ABS", name: "ABS", E_mpa: 2200, yieldXyMpa: 40, yieldZMpa: 22, shearZMpa: 16, printed: true },
  { id: "ASA", name: "ASA", E_mpa: 2150, yieldXyMpa: 42, yieldZMpa: 23, shearZMpa: 17, printed: true },
  { id: "PC-ABS", name: "PC-ABS", E_mpa: 2400, yieldXyMpa: 45, yieldZMpa: 27, shearZMpa: 19, printed: true },
  { id: "PA", name: "PA (Nylon)", E_mpa: 1700, yieldXyMpa: 55, yieldZMpa: 36, shearZMpa: 24, printed: true },
  { id: "PC", name: "PC", E_mpa: 2350, yieldXyMpa: 58, yieldZMpa: 30, shearZMpa: 21, printed: true },
  { id: "ALUMINUM", name: "6061-T6 Aluminum", E_mpa: 68900, yieldXyMpa: 240, yieldZMpa: null, shearZMpa: null, printed: false },
  { id: "STEEL", name: "Mild Steel", E_mpa: 200000, yieldXyMpa: 250, yieldZMpa: null, shearZMpa: null, printed: false },
] as const;

export interface SimInitResponse {
  ok: true;
  build: string | null;
  feaAvailable: boolean;
  feaDesktop?: boolean;
  feaHint?: string;
  scenarios: SimScenario[];
  printDefaults: {
    material: string;
    mode: "solid";
    layerNormal?: Vec3;
    layerNormalsByBody?: Record<number, Vec3>;
  };
  materials: readonly SimMaterialOption[];
}
