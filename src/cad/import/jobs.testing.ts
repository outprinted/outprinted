import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type HeldObjects, type MeshNames, objects } from "../mesh/names";
import { boxJobs } from "../../engine/build/box";
import type { SentArgs } from "../../engine/build/held";
import { storeFiles } from "../../store/project";
import { pythonImports } from "../build123d/imports";
import { buildPart } from "../kind.testing";
import type { SolidFormat } from "./formats";
import type { ImportJobs } from "./jobs";

const jobs = boxJobs<ImportJobs, MeshNames>("import");

/** A job of the import's half of the engine (jobs.ts ImportJobs), asked of this process's engine with the meshes as they are: what a test of a model's reading, measures and comparison calls. */
export const importJob = <K extends keyof ImportJobs>(job: K, ...args: SentArgs<Parameters<ImportJobs[K]>, MeshNames>): Promise<ReturnType<ImportJobs[K]>> => jobs.now(job, ...args);

/** The corners of a binary STL's triangles, as float32s, nine a triangle. */
export function cornersOf(stl: Uint8Array): Float32Array {
  const v = new DataView(stl.buffer, stl.byteOffset, stl.byteLength);
  return Float32Array.from({ length: v.getUint32(80, true) * 9 }, (_, i) => v.getFloat32(84 + Math.floor(i / 9) * 50 + 12 + (i % 9) * 4, true));
}

/** The repository's model files (src/engine/fixtures). */
const FIXTURES = join(import.meta.dirname, "..", "..", "engine", "fixtures");

/**
 * A fixture's file of solids as the import is sent it (convert.ts
 * modelSource): in a project of its own, shown whole by the app's
 * language's program for it (build123d/imports.ts `read`), built as a part,
 * and named by the objects the box holds of that build.
 */
export async function solidsIn(name: string, format: SolidFormat = "step"): Promise<HeldObjects> {
  const path = `assets/${name}`;
  const filesId = await storeFiles(`import-${name}`, new Map([[path, new Uint8Array(readFileSync(join(FIXTURES, name)))]]));
  const { report, build } = await buildPart({ code: pythonImports.read(path, format), filesId });
  if (!report.ok || !build) throw new Error(report.error ?? `${name} built nothing`);
  return objects(build.output);
}
