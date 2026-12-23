import type { Moments } from "./moves";
import type { ExplodeMap } from "./pieces";
import { MESH_FORMAT, type Vec3 } from "./shapes";
import type { ExplodeSlider, MotionRange, PartEntry } from "./shared";

/**
 * Native CAD scene metadata (`scene.json`) and binary mesh header validation
 * (`part.mesh`, `hardware.mesh`) shared between the desktop publisher
 * (`src/commands/publish.ts`), the site's Worker, and the site's viewer.
 */

/** Precomputed desktop CAD scene metadata kept alongside `part.mesh` and `hardware.mesh`. */
export interface PublishedScene {
  format: 1;
  parts?: PartEntry[];
  explodeSlider?: ExplodeSlider;
  explode?: {
    printed?: ExplodeMap;
    hardware?: ExplodeMap;
  };
  motions?: MotionRange[];
  poses?: {
    printed?: { motions: Array<MotionRange & { moments: Moments }>; printed?: Array<number[] | null> };
    hardware?: { motions: Array<MotionRange & { moments: Moments }> };
  };
  hasHardware?: boolean;
  hasPrintedPose?: boolean;
}

/** Shared size and cardinality ceilings enforced by both publisher and Worker. */
export const SCENE_LIMITS = {
  bytes: 8 * 1024 * 1024,
  parts: 5000,
  motions: 64,
  frames: 500,
  bodies: 10_000,
  name: 200,
  id: 240,
  motionName: 120,
  about: 300,
  meshHeaderBytes: 4 * 1024 * 1024,
  meshVertices: 2_000_000,
  meshTriangles: 4_000_000,
  meshGroups: 500_000,
  meshLines: 2_000_000,
  meshChains: 1_000_000,
  meshColors: 4096,
} as const;

const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true });

/**
 * Whether `bytes` begins with a valid native viewport mesh header (`src/cad/mesh/meshbin.ts`)
 * whose declared counts fit within both hard ceilings and the available body byte length,
 * preventing a tiny crafted file from triggering multi-gigabyte browser allocations in `readMesh`.
 */
export function isMeshBinary(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 6) return false;
  const len = new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, true);
  if (len < 2 || len > SCENE_LIMITS.meshHeaderBytes || 4 + len > bytes.byteLength) return false;
  let header: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(STRICT_UTF8.decode(bytes.subarray(4, 4 + len)));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    header = parsed as Record<string, unknown>;
  } catch {
    return false;
  }
  if (header.format !== MESH_FORMAT) return false;
  const counts = header.counts as Record<string, unknown> | undefined;
  if (!counts || typeof counts !== "object") return false;
  const check = (key: string, max: number): number | null => {
    const n = counts[key];
    return typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= max ? n : null;
  };
  const vertices = check("vertices", SCENE_LIMITS.meshVertices);
  const triangles = check("triangles", SCENE_LIMITS.meshTriangles);
  const groups = check("groups", SCENE_LIMITS.meshGroups);
  const lines = check("lines", SCENE_LIMITS.meshLines);
  const chains = check("chains", SCENE_LIMITS.meshChains);
  if (vertices === null || triangles === null || groups === null || lines === null || chains === null) return false;
  // Each LEB128/zigzag value consumes at least 1 byte: vertices back-refs, 3 indices per triangle,
  // 3 fields per group, 2 endpoints per edge segment, and 1 entry per chain.
  const minBodyBytes = vertices + 3 * triangles + 3 * groups + 2 * lines + chains;
  if (minBodyBytes > bytes.byteLength - 4 - len) return false;
  return Array.isArray(header.colors) && header.colors.length <= SCENE_LIMITS.meshColors;
}

const isFiniteNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isVec3 = (v: unknown): v is Vec3 => Array.isArray(v) && v.length === 3 && v.every(isFiniteNum);
const isMatrix12 = (v: unknown): v is number[] => Array.isArray(v) && v.length === 12 && v.every(isFiniteNum);

function isMotionRange(v: unknown): v is MotionRange {
  if (!v || typeof v !== "object") return false;
  const m = v as Partial<MotionRange>;
  return (
    typeof m.name === "string" &&
    m.name.length > 0 &&
    m.name.length <= SCENE_LIMITS.motionName &&
    isFiniteNum(m.from) &&
    isFiniteNum(m.to) &&
    typeof m.about === "string" &&
    m.about.length <= SCENE_LIMITS.about &&
    typeof m.loops === "boolean" &&
    (m.hardwareOnly === undefined || typeof m.hardwareOnly === "boolean")
  );
}

function isExplodeMap(v: unknown): v is ExplodeMap {
  if (!v || typeof v !== "object") return false;
  const e = v as Partial<ExplodeMap>;
  return (
    isFiniteNum(e.value) &&
    isFiniteNum(e.min) &&
    isFiniteNum(e.max) &&
    isFiniteNum(e.rest) &&
    Array.isArray(e.vectors) &&
    e.vectors.length <= SCENE_LIMITS.bodies &&
    e.vectors.every(isVec3) &&
    Array.isArray(e.names) &&
    e.names.length <= SCENE_LIMITS.bodies &&
    e.names.every((n) => typeof n === "string" && n.length <= SCENE_LIMITS.name) &&
    Array.isArray(e.statements) &&
    e.statements.length <= SCENE_LIMITS.bodies &&
    e.statements.every(isVec3)
  );
}

function isPartEntry(v: unknown): v is PartEntry {
  if (!v || typeof v !== "object") return false;
  const p = v as Partial<PartEntry>;
  return (
    typeof p.id === "string" &&
    p.id.length > 0 &&
    p.id.length <= SCENE_LIMITS.id &&
    typeof p.name === "string" &&
    p.name.length > 0 &&
    p.name.length <= SCENE_LIMITS.name &&
    (p.kind === "printed" || p.kind === "bought") &&
    (p.purchase === undefined || (typeof p.purchase === "string" && p.purchase.length <= SCENE_LIMITS.name)) &&
    (p.group === undefined || (typeof p.group === "string" && p.group.length <= SCENE_LIMITS.name)) &&
    typeof p.count === "number" &&
    Number.isInteger(p.count) &&
    p.count >= 1 &&
    p.count <= SCENE_LIMITS.bodies &&
    Array.isArray(p.bodies) &&
    p.bodies.length <= SCENE_LIMITS.bodies &&
    p.bodies.every((b) => typeof b === "number" && Number.isInteger(b) && b >= 0) &&
    Array.isArray(p.solidNames) &&
    p.solidNames.length <= SCENE_LIMITS.bodies &&
    p.solidNames.every((s) => typeof s === "string" && s.length <= SCENE_LIMITS.name)
  );
}

function isMoments(v: unknown): v is Moments {
  if (!Array.isArray(v) || v.length > SCENE_LIMITS.frames) return false;
  return v.every(
    (frame) =>
      frame === null ||
      (Array.isArray(frame) && frame.length <= SCENE_LIMITS.bodies && frame.every((m) => m === null || isMatrix12(m))),
  );
}

function isPoseMotion(v: unknown): v is MotionRange & { moments: Moments } {
  return isMotionRange(v) && isMoments((v as { moments?: unknown }).moments);
}

/** scene.json read and checked; undefined where it does not match `PublishedScene`. */
export function readPublishedScene(text: string): PublishedScene | undefined {
  let raw: Partial<PublishedScene>;
  try {
    raw = JSON.parse(text) as Partial<PublishedScene>;
  } catch {
    return undefined;
  }
  if (!raw || typeof raw !== "object" || raw.format !== 1) return undefined;
  if (raw.hasHardware !== undefined && typeof raw.hasHardware !== "boolean") return undefined;
  if (raw.hasPrintedPose !== undefined && typeof raw.hasPrintedPose !== "boolean") return undefined;
  if (raw.explodeSlider !== undefined) {
    const s = raw.explodeSlider;
    if (!s || typeof s !== "object" || !isFiniteNum(s.min) || !isFiniteNum(s.max) || !isFiniteNum(s.step) || !isFiniteNum(s.value)) return undefined;
  }
  if (raw.parts !== undefined && (!Array.isArray(raw.parts) || raw.parts.length > SCENE_LIMITS.parts || !raw.parts.every(isPartEntry))) return undefined;
  if (raw.motions !== undefined && (!Array.isArray(raw.motions) || raw.motions.length > SCENE_LIMITS.motions || !raw.motions.every(isMotionRange))) return undefined;
  if (raw.explode !== undefined) {
    if (!raw.explode || typeof raw.explode !== "object") return undefined;
    if (raw.explode.printed !== undefined && !isExplodeMap(raw.explode.printed)) return undefined;
    if (raw.explode.hardware !== undefined && !isExplodeMap(raw.explode.hardware)) return undefined;
  }
  if (raw.poses !== undefined) {
    if (!raw.poses || typeof raw.poses !== "object") return undefined;
    if (raw.poses.printed !== undefined) {
      const p = raw.poses.printed;
      if (!p || typeof p !== "object" || !Array.isArray(p.motions) || p.motions.length > SCENE_LIMITS.motions || !p.motions.every(isPoseMotion)) return undefined;
      if (p.printed !== undefined && (!Array.isArray(p.printed) || p.printed.length > SCENE_LIMITS.bodies || !p.printed.every((m) => m === null || isMatrix12(m)))) return undefined;
    }
    if (raw.poses.hardware !== undefined) {
      const h = raw.poses.hardware;
      if (!h || typeof h !== "object" || !Array.isArray(h.motions) || h.motions.length > SCENE_LIMITS.motions || !h.motions.every(isPoseMotion)) return undefined;
    }
  }
  return {
    format: 1,
    ...(raw.parts ? { parts: raw.parts } : {}),
    ...(raw.explodeSlider ? { explodeSlider: raw.explodeSlider } : {}),
    ...(raw.explode ? { explode: raw.explode } : {}),
    ...(raw.motions ? { motions: raw.motions } : {}),
    ...(raw.poses ? { poses: raw.poses } : {}),
    ...(raw.hasHardware !== undefined ? { hasHardware: raw.hasHardware } : {}),
    ...(raw.hasPrintedPose !== undefined ? { hasPrintedPose: raw.hasPrintedPose } : {}),
  };
}
