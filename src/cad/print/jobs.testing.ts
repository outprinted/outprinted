import type { MeshNames } from "../mesh/names";
import { boxJobs } from "../../engine/build/box";
import type { Sent, SentArgs } from "../../engine/build/held";
import type { PrintInput, PrintJobs } from "./jobs";
import { BAMBU_FILAMENTS, LAYERS, layersOf, type Printer, PRINTERS } from "./printers";
import type { AskedSettings } from "./settings";
import { allSliced, slicedPlates, slicesIn, type Slicing, totalsOf } from "./sliced";

const jobs = boxJobs<PrintJobs, MeshNames>("print");

/** A job of print's half of the engine, asked of this machine's, as a test asks it: its answer. */
export const printJob = <K extends keyof PrintJobs>(job: K, ...args: SentArgs<Parameters<PrintJobs[K]>, MeshNames>): Promise<ReturnType<PrintJobs[K]>> => jobs.now(job, ...args);

/** A print of `meshes`, each sent as itself or by its name, as file.ts sends one: for `printer` where it is given, with the export's printers and layers. */
export const printInput = (meshes: Sent<PrintInput["meshes"], MeshNames>, { printer, settings = {}, hardware = null, slicerFile }: { printer?: Printer; settings?: AskedSettings; hardware?: Sent<PrintInput["hardware"], MeshNames>; slicerFile?: PrintInput["slicerFile"] } = {}): Sent<PrintInput, MeshNames> => ({
  maker: "the app",
  meshes,
  hardware,
  ...(printer ? { printer } : {}),
  printers: PRINTERS,
  filamentIds: BAMBU_FILAMENTS,
  layers: printer ? layersOf(printer) : LAYERS,
  settings,
  ...(slicerFile ? { slicerFile } : {}),
});

/** A print with every plate sliced, and the filament they come to; throws, saying what came of it, where one is not. */
export function wholeSlice(slicing: Slicing) {
  const slices = slicesIn(slicing);
  if (!slices || !allSliced(slices)) throw new Error(JSON.stringify(slicing));
  return { ...slices, plates: slicedPlates(slices).map((p) => p.plate), filament: totalsOf(slices).filament };
}
