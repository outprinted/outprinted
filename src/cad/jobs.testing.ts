import type { MeshNames } from "./mesh/names";
import { boxJobs } from "../engine/build/box";
import type { SentArgs } from "../engine/build/held";
import type { EngineJobs } from "./jobs";

const jobs = boxJobs<EngineJobs, MeshNames>("cad");

/** Test helper invoking a `cad.*` native engine job directly with in-memory meshes. */
export const cadJob = <K extends keyof EngineJobs>(job: K, ...args: SentArgs<Parameters<EngineJobs[K]>, MeshNames>): Promise<ReturnType<EngineJobs[K]>> => jobs.now(job, ...args);
