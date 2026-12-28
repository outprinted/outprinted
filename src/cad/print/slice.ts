import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { counted } from "../../account/counts";
import { BARE_HEX, type MeshNames } from "../mesh/names";
import { memo, perProcess } from "@platform/shared/process.ts";
import { removeRun, run } from "../../engine/build/box";
import { keepBeside, keepMade, readBeside, readMade, streamMade } from "../../engine/build/outputs";
import { stopSignal } from "../../engine/build/stop";
import { ROOT } from "../../shared/env";
import { SYSTEM } from "../../engine/build/system";
import { type Sent, written } from "../../engine/build/held";
import { FILE_PLATE, hasGcode } from "./bambu/preflight";
import type { PrintDoc } from "./choices";
import { changedSaid, PROCESS_TABS } from "./options";
import { type Slicer, SLICER_HINT, slicerUnder } from "./orca";
import type { Region } from "./region";
import { type Crowded, type Plate, type PlateToSlice, type Preset, type PrintInput, printJobs, type SlicerRun } from "./jobs";
import { isOwn, OWN_UNSLICED, printerNow } from "./chosen";
import { bambuProject, ensureLoadedForPrint, exportMemo, perExport, perExported, slicerRelease } from "./file";
import { presetSaid } from "./shared";
import { type KeptToolpaths, type PlateSlicing, type SlicedPlate, slicedPlates, type Slices, type Slicing } from "./sliced";

/**
 * OrcaSlicer, a plate at a time: each plate of the print is sliced as a
 * project of its own (`print.plateFile`), and what came of it is kept by
 * what that file holds, so a change of one plate leaves the others'
 * slices as they are. Runs OrcaSlicer in an isolated engine job against the
 * plate's Bambu 3MF and merged Bambu presets, and keeps the filament grams,
 * print time, AMS swap waste and warnings (`<key>.slice.json`), the
 * toolpaths (`<key>.toolpaths`) and the file a printer takes
 * (`<key>.gcode.3mf`).
 */

/** Why nothing can be sliced, or null when OrcaSlicer is installed on this machine. */
export function cannotSlice(): string | null {
  return slicerUnder(ROOT) ? null : SLICER_HINT;
}

/** What is asked of the slicer. */
interface Asked {
  /** The plate to slice, from 1; unset, every one. */
  plate?: number;
  /** As the person's Slice button asks: what there is that is no slice — a run that stopped, a refusal — is sliced afresh. */
  again?: boolean;
  /** Of a test print: the box of the part it is of. */
  region?: Region;
  /** Ends when whoever asks no longer wants it: a plate nobody else waits on is sliced no further. */
  signal?: AbortSignal;
}

/**
 * The print of the build on screen with its plates sliced, or the one
 * `asked` names: what was sliced before for the same file is read back, a
 * run that ran out of time among it, and not sliced again for every check
 * that reads it.
 */
export async function sliceOf(s: PrintDoc, asked: Asked = {}): Promise<Slicing> {
  const input = await inputOf(s, asked.region);
  if ("unavailable" in input) return input;
  const ats = asked.plate === undefined ? input.plates.map((_, at) => at) : [asked.plate - 1];
  if (!ats.every((at) => input.plates[at])) return { unavailable: noPlate(asked.plate!, input) };
  // One after another: the box runs one slice at a time, and a print let go of stops at the plate it is at.
  const signal = asked.signal ?? stopSignal();
  const came = new Map<number, SliceKept>();
  for (const at of ats) {
    const kept = signal?.aborted ? null : await keptSlice(input, at, { again: asked.again, signal });
    // What the box did not carry through is kept nowhere, so only whoever asked is told of it; one who let go of it asked for nothing.
    if (kept && !signal?.aborted) came.set(at, kept);
  }
  return slicesOf(input, (await known(input)).map((had, at) => had ?? came.get(at) ?? null));
}

/** What was sliced of the build on screen before — by this process, or kept from any (outputs.ts) — or why it cannot be sliced. The slicer is not started: what the Print tab shows as it opens, where slicing is the person's to ask. */
export async function slicedBefore(s: PrintDoc): Promise<Slicing> {
  const input = await inputOf(s);
  return "unavailable" in input ? input : knownSlices(input);
}

/** What this process knows to be sliced of the build on screen; undefined where it knows nothing of its plates, and nothing is started (the status bar's read, printable.ts `items`). */
export function slicedHere(s: PrintDoc): Slicing | undefined {
  const input = s.shown && perExported(inputs(), s, s.shown, madeBy(s));
  return input && ("unavailable" in input ? input : slicesOf(input, input.plates.map(({ key }) => runs().peek(key)?.value ?? null)));
}

const noPlate = (plate: number, { plates }: Input): string => `plate ${plate} does not exist (this print has ${plates.length} plate${plates.length === 1 ? "" : "s"})`;

/**
 * A plate of the build on screen as a printer takes it, the `.gcode.3mf`
 * its slice wrote: sliced now where it was not, or where the store no
 * longer keeps the file. Or why there is none.
 */
export async function slicedFile(s: PrintDoc, plate: number, signal?: AbortSignal): Promise<{ bytes: Uint8Array; slices: Slices; plate: SlicedPlate } | { refused: string } | { unavailable: string }> {
  const input = await inputOf(s);
  if ("unavailable" in input) return input;
  const at = plate - 1;
  if (!input.plates[at]) return { unavailable: noPlate(plate, input) };
  const name = gcodeName(input.plates[at].key);
  let kept = await keptSlice(input, at, { signal });
  let bytes = isSlice(kept) ? await readMade(name) : null;
  if (!bytes && isSlice(kept)) {
    kept = await keptSlice(input, at, { signal, afresh: true });
    bytes = isSlice(kept) ? await readMade(name) : null;
  }
  const said = readOf(input, at, kept);
  if ("refused" in said) return said;
  if (!("sliced" in said)) return { unavailable: said.stopped };
  return bytes ? { bytes, slices: await knownSlices(input), plate: said.sliced } : { unavailable: `OrcaSlicer sliced plate ${plate} and wrote no file of it to print` };
}

/** What names a plate's slice: the slicer's version, the system it runs on, whose release of it lays some paths otherwise, and everything in the plate's file but the moment it was written (`content`, `print.slicePlates`). The word for what is sliced keeps it apart from a whole print's slice, which a store from before may hold; mixed-material plates carry `mix-temp` so cached mixed-temperature refusals from before `--allow-mix-temp` re-slice. */
const sliceKey = (content: string, version: string, mixed: boolean): string => createHash("sha256").update(`${version} ${SYSTEM} plate${mixed ? " mix-temp" : ""}\0${content}`).digest("hex");

/** Where a plate's toolpaths and the file a printer takes of it are kept, beside its slice (outputs.ts keepMade). */
const toolpathsName = (key: string): string => `${key}.toolpaths`;
const gcodeName = (key: string): string => `${key}.gcode.3mf`;

/** The project settings of a Bambu 3MF, those slicing reads here named: every setting the file holds, which the box sets its presets' changes from (engine/print/presets.cpp). */
interface ProjectSettings {
  printer_settings_id?: string;
  print_settings_id?: string;
  filament_settings_id?: string[];
  filament_type?: string[];
  filament_colour?: string[];
  printable_area?: string[];
  printable_height?: string;
  [key: string]: unknown;
}

/**
 * What slicing the print's plates takes, worked out with the slicer not
 * started: the print as each plate's file is written from it, what names a
 * slice of each, the project settings they share, and the presets those
 * name, merged and changed as the file says in the box
 * (engine/print/presets.cpp).
 */
interface Input {
  print: Sent<PrintInput, MeshNames>;
  plates: Array<PlateToSlice & { key: string }>;
  settings: ProjectSettings;
  machine: Preset;
  process: Preset;
  /** Each filament's preset, slot by slot. */
  presets: Preset[];
  /** What every plate's slice says it is sliced with. */
  with: Omit<Slices, "plates">;
}

type NoInput = { unavailable: string; own?: true };

/** What a print is made of besides its build (file.ts perExport): what the person set of it, and the box of a test print. */
const madeBy = (s: PrintDoc, region?: Region) => [s.printChoices, region];

const inputs = () => perProcess("print-slice-inputs", () => exportMemo<Input | NoInput>());

/** What slicing the build on screen reads, worked out once for the export as it stands, or why it cannot be sliced. With `region`, of a test print of that box of it. */
async function inputOf(s: PrintDoc, region?: Region): Promise<Input | NoInput> {
  if (!s.shown) return { unavailable: "nothing is built" };
  await ensureLoadedForPrint();
  return perExport(inputs(), s, s.shown, () => makeInput(s, region), madeBy(s, region));
}

async function makeInput(s: PrintDoc, region?: Region): Promise<Input | NoInput> {
  if (isOwn(printerNow().printer)) return { unavailable: OWN_UNSLICED, own: true };
  const release = slicerRelease();
  if (!release) return { unavailable: SLICER_HINT };
  const notWritten = ({ refused }: { refused: string }) => ({ unavailable: `the Bambu 3MF is refused: ${refused}` });
  const project = await bambuProject(s, s.printChoices, region);
  if ("refused" in project) return notWritten(project);
  const made = await printJobs.inBox("slicePlates", project.input);
  if (!made) return { unavailable: region ? "the box holds none of the part" : "there is nothing to print: the part has no printed pieces, or every piece of it is left off, counted 0" };
  if ("refused" in made) return notWritten(made);
  const settings = made.project as ProjectSettings;
  const { printer_settings_id: printer, print_settings_id: process, filament_settings_id: filaments = [], filament_colour: colors = [] } = settings;
  // Without a printer the file keeps whatever Bambu Studio has (engine/print/project.cpp), and there is nothing to slice for.
  if (!printer || !process) return { unavailable: "no printer is picked, and slicing needs the printer: pick yours on the Print tab" };
  const presets = await printJobs.inBox("slicerPresets", release, settings);
  const word: Record<string, string> = { machine: "printer", process: "process", filament: "filament" };
  if ("missing" in presets) return { unavailable: `OrcaSlicer ${release}'s profiles have no ${[...new Set(presets.missing.map(({ kind, name }) => `${word[kind]} preset "${name}"`))].join(", ")}` };
  const mixed = new Set(settings.filament_type ?? []).size > 1;
  return {
    print: project.input,
    plates: made.plates.map((plate) => ({ ...plate, key: sliceKey(plate.content, release, mixed) })),
    settings,
    machine: presets.machine,
    process: presets.process,
    presets: presets.filaments,
    with: {
      slicer: `OrcaSlicer ${release}`,
      printer: presets.machine.name,
      process,
      filaments: [...new Set(filaments)],
      bed: presets.bed,
      layers: presets.layers,
      projectFilaments: filaments.map((name, index) => {
        const hex = colors[index]?.toLowerCase();
        return { index, material: presetSaid(name), type: settings.filament_type?.[index] ?? "", color: !hex || hex === BARE_HEX ? null : hex };
      }),
    },
  };
}

/** What came of slicing a plate's file, as it is kept beside the builds' outputs: what OrcaSlicer wrote, read (engine/print/gcode.cpp), its toolpaths apart; or why it stopped without a result, a run out of time among them. */
type SliceKept = { result: SlicerRun["result"]; plate?: Plate<KeptToolpaths>; log?: string } | { stopped: string };

const isSlice = (kept: SliceKept): boolean => "result" in kept && kept.result.return_code === 0;

/** What came of slicing the last plates, by what names each one's slice. */
const runs = () => perProcess("print-slices", () => memo<string, SliceKept>({ most: 64 }));

/** A plate being sliced: what it comes to, how many ask for it still, and how to end it once none does. */
interface Going {
  made: Promise<SliceKept>;
  asking: number;
  end(): void;
}

/** The plates being sliced, by what names their slices. */
const going = () => perProcess("print-slicing", () => new Map<string, Going>());

/** What came of slicing a plate before: as this process has it, else as the store does. */
async function sliceHad(key: string): Promise<SliceKept | null> {
  const had = runs().peek(key)?.value ?? ((await readBeside(key, "slice")) as SliceKept | null);
  return had && runs().get(key, () => had);
}

/** What came of slicing a plate, sliced now where nothing did; `again`, where what did is no slice, and `afresh`, whatever did. */
async function keptSlice(input: Input, at: number, { again, afresh, signal }: { again?: boolean; afresh?: boolean; signal?: AbortSignal }): Promise<SliceKept> {
  const { key } = input.plates[at]!;
  const had = going().has(key) ? null : await sliceHad(key);
  if (had && !afresh && (isSlice(had) || !again)) return had;
  const run = going().get(key) ?? started(input, at, had && "stopped" in had ? LONG_TIMEOUT : TIMEOUT);
  run.asking++;
  const letGo = () => void (--run.asking === 0 && run.end());
  if (signal?.aborted) letGo();
  else signal?.addEventListener("abort", letGo, { once: true });
  return run.made.finally(() => signal?.removeEventListener("abort", letGo));
}

function started(input: Input, at: number, timeout: number): Going {
  const { key } = input.plates[at]!;
  const stop = new AbortController();
  const over = () => void (going().get(key) === run && going().delete(key));
  const made = slice(input, at, timeout, stop.signal)
    .then((fresh): SliceKept => {
      if (!stop.signal.aborted) {
        counted("slice");
        if ("lost" in fresh || !isSlice(fresh)) counted("slice.failed");
      }
      // The box did not carry it through: nothing is known of the file, and nothing is kept.
      if ("lost" in fresh) return { stopped: fresh.lost };
      keepBeside(key, "slice", fresh);
      runs().delete(key);
      return runs().get(key, () => fresh);
    })
    .finally(() => over());
  const run: Going = {
    made,
    asking: 0,
    // Gone from those being sliced at once, so one who asks for it next has it sliced anew.
    end: () => {
      over();
      stop.abort();
    },
  };
  going().set(key, run);
  return run;
}

/** What is known of each plate with nothing started: what came of slicing it before, or that it is being sliced. */
const known = (input: Input): Promise<Array<SliceKept | "slicing" | null>> => Promise.all(input.plates.map(async ({ key }) => (going().has(key) ? "slicing" : sliceHad(key))));

const knownSlices = async (input: Input): Promise<Slices> => slicesOf(input, await known(input));

const slicesOf = (input: Input, plates: ReadonlyArray<SliceKept | "slicing" | null>): Slices => ({ ...input.with, plates: plates.map((kept, at) => (kept === "slicing" ? { slicing: true } : kept && readOf(input, at, kept))) });

/** What came of slicing a plate, read as today's code reads it. */
function readOf(input: Input, at: number, kept: SliceKept): Exclude<PlateSlicing, { slicing: true }> {
  if ("stopped" in kept) return { stopped: `OrcaSlicer stopped without a result${kept.stopped ? `: ${kept.stopped}` : ""}` };
  const { key, varied, crowded } = input.plates[at]!;
  if (!isSlice(kept)) return { refused: refusal(kept.result, input.settings, kept.log, crowded) };
  const { seconds = 0, grams = [], swaps = 0, flushed = 0, tower = 0, hurried = [], toolpaths = { refused: "the slicer wrote no G-code for it" } } = kept.plate ?? {};
  const warning = kept.result.sliced_plates?.[0]?.warning_message;
  return { sliced: { key, seconds, grams: input.with.projectFilaments.map((f) => grams[f.index] ?? 0), ...(warning ? { warning } : {}), swaps, flushed, tower, hurried, toolpaths, ...(varied ? { varied } : {}) } };
}

/** What a slice gets, and what one asked for again after it stopped gets. */
const TIMEOUT = 180_000;
const LONG_TIMEOUT = 600_000;

/** What a slice may add to its folder, bytes, on disk: its G-code and project, the bench's 14 MB at the most, a full plate's in many colors some hundreds. */
const WRITES = 2 ** 31;

/** The folder of a run that OrcaSlicer writes its result, the plate's G-code and the file a printer takes into, and that file's name. */
const OUT = "out";
const GCODE_3MF = "plate.gcode.3mf";

/**
 * The log OrcaSlicer's command line writes into the folder it starts in, the
 * run's: with `--debug 2` its errors and its warnings, about 1 kB for a
 * plate it warns of. `--debug 3` adds 15 kB of its steps and nothing
 * on a conflict, whose height only its app's window says.
 */
const LOG = "00000.log";

/** A folder for one OrcaSlicer run on a plate's file, with its preset JSONs, and how it is started there. */
function prepared(file: Uint8Array, where: Slicer, { machine, process: processPreset, presets, settings: { filament_colour: colors = [] }, with: { bed } }: Input): { dir: string; args: string[]; env: Record<string, string | undefined> } {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "cad-slice-")));
  mkdirSync(join(dir, OUT));
  mkdirSync(join(dir, "data"));
  writeFileSync(join(dir, "model.3mf"), file);
  writeFileSync(join(dir, "machine.json"), JSON.stringify(machine));
  // The process and each filament name the printer as theirs, which the command line checks before it slices;
  // left to the command line the plate is the Cool Plate, which PETG may not go on.
  writeFileSync(join(dir, "process.json"), JSON.stringify({ ...processPreset, compatible_printers: [machine.name], curr_bed_type: bed }));
  const loaded = presets.map((filament, i) => {
    const path = join(dir, `filament-${i + 1}.json`);
    // Distinct names prevent OrcaSlicer CLI from merging separate slots (disable_wipe_tower_after_mapping).
    writeFileSync(
      path,
      JSON.stringify({
        ...filament,
        name: `${filament.name} ${colors[i] ?? i + 1}`,
        from: "User",
        inherits: filament.name,
        compatible_printers: [machine.name],
        ...(colors[i] ? { filament_colour: [colors[i]] } : {}),
      }),
    );
    return path;
  });
  const args = [
    "--datadir",
    join(dir, "data"),
    "--debug",
    "2",
    // Intentional dissimilar-filament pairs (e.g. PETG with PLA support interface or breakaway parts) have non-overlapping nozzle temperature ranges.
    "--allow-mix-temp",
    "--slice",
    String(FILE_PLATE),
    "--export-3mf",
    GCODE_3MF,
    "--outputdir",
    join(dir, OUT),
    "--load-settings",
    `${join(dir, "machine.json")};${join(dir, "process.json")}`,
    "--load-filaments",
    loaded.join(";"),
    join(dir, "model.3mf"),
  ];
  const env = {
    HOME: dir,
    TMPDIR: dir,
    LC_ALL: "C",
    LD_LIBRARY_PATH: where.libs,
    PATH: "/usr/bin:/bin",
    ...(process.platform === "win32" ? { TEMP: dir, TMP: dir } : {}),
  };
  return { dir, args, env };
}

/**
 * Run the slicer on a plate: a job for the box, which runs one slice at a
 * time. What OrcaSlicer wrote, read, its toolpaths and the file a printer
 * takes kept; or, where it stopped without a result — out of time, or ended
 * without writing one — why, which is as much the file's as a slice is, and
 * kept as one is; or, where the box did not carry the run through, why not.
 */
async function slice(input: Input, at: number, timeout: number, signal: AbortSignal): Promise<SliceKept | { lost: string }> {
  const where = slicerUnder(ROOT);
  if (!where) return { lost: SLICER_HINT };
  const { key } = input.plates[at]!;
  const made = await printJobs.inBox("plateFile", input.print, at);
  if (!made || "refused" in made) return { lost: made ? made.refused : "the print has no such plate" };
  const { dir, args, env } = prepared(made.file, where, input);
  try {
    // What it wrote is read in the box, where it wrote it (engine/print/gcode.cpp): result, warnings, G-code summary, toolpaths, and refusal log tail.
    const ran = await run({ kind: "slice", alone: true, bin: where.bin, args, env, run: dir, outputs: [`${OUT}/${GCODE_3MF}`], timeout, maxOutput: 16 * 1024 * 1024, maxWritten: WRITES, signal, after: { jobs: [printJobs.after("slicerRun", written(OUT), written(LOG))] } });
    const [read] = ran.made ?? [];
    if (read && "result" in read && read.result) {
      const { result, plates, log } = read.result as SlicerRun;
      // OrcaSlicer for macOS and Windows writes no result.json (engine/print/gcode.cpp): its exit is its return code, a byte of it.
      if (result.return_code === undefined && ran.code !== null) result.return_code = ran.code > 127 ? ran.code - 256 : ran.code;
      if (result.return_code === 0) {
        const file = await readFile(join(dir, OUT, GCODE_3MF)).catch(() => null);
        if (file && hasGcode(file)) keepMade(gcodeName(key), file);
      }
      const plate = plates[FILE_PLATE];
      return { result, ...(plate ? { plate: keptApart(key, plate) } : {}), ...(log ? { log } : {}) };
    }
    const said = (words: string) => words.trim().split("\n").slice(-2).join(" ");
    if (ran.end === "failed" || ran.end === "stopped" || (read && "error" in read)) return { lost: said(read && "error" in read ? read.error : (ran.error ?? "")) };
    return { stopped: ran.end === "timeout" ? `it ran past ${timeout / 60_000} minutes${timeout < LONG_TIMEOUT ? `; sliced again, it gets ${LONG_TIMEOUT / 60_000}` : ""}` : ran.end === "wrote" ? `it ${ran.error}` : said(ran.stderr) };
  } finally {
    void removeRun(dir);
  }
}

/** A plate as it is kept: its toolpaths kept now in a file of their own, and named in what is kept by their layers, points and top. */
function keptApart(key: string, { toolpaths, ...plate }: Plate): Plate<KeptToolpaths> {
  if ("refused" in toolpaths) return { ...plate, toolpaths };
  const { bytes, ...said } = toolpaths;
  keepMade(toolpathsName(key), bytes);
  return { ...plate, toolpaths: said };
}

/**
 * The slicer's refusal in a sentence. The ones our export can cause — a
 * piece larger than the bed, which gets a plate of its own and then "no
 * object fully inside it", and one within the bed that leaves no corner of
 * it for the prime tower (`crowded`), which the export lays out off the bed
 * past the tower — are said as what they are, with the bed's size. A
 * G-code conflict (-101) is said by the two objects its log names (engine/print/gcode.cpp
 * `log`), the prime tower being its "WipeTower": its result's words are its
 * app's advice before an upload, to move the wipe tower, there or not, and
 * the pieces are where the export lays them out, which the program cannot
 * move (engine/print/project.cpp plate_plan). What its check of the print
 * found wrong with it, settings that do not go together or pieces too near
 * each other, only its log says: its result says that some parameter is.
 */
function refusal(result: SlicerRun["result"], settings: ProjectSettings, log = "", crowded?: Crowded): string {
  if (result.return_code === -50) {
    // printable_area runs round the bed from its origin: its third corner is the far one.
    const far = settings.printable_area?.[2]?.split("x");
    const bed = far?.length === 2 ? ` (${far[0]} × ${far[1]} × ${settings.printable_height} mm)` : "";
    if (crowded) {
      const side = Math.round(crowded.room + crowded.gap);
      return `${crowded.piece} fits the ${settings.printer_settings_id}'s bed${bed} alone, but leaves no room on it for the prime tower its filament changes need: a ${Math.round(crowded.room)} mm square ${crowded.gap} mm clear of the piece, in a corner of the bed — turn or shrink the piece so a ${side} × ${side} mm corner stays clear, or print it in one filament`;
    }
    return `a piece is larger than the ${settings.printer_settings_id} prints${bed}, so no plate holds it — split it, or turn it to fit`;
  }
  const crossing = result.return_code === -101 ? /^gcode path conflicts found between (.+)$/m.exec(log)?.[1]?.trim() : undefined;
  if (crossing) {
    const piece = /^WipeTower and (.+)$/.exec(crossing)?.[1];
    const grown = piece && towerSet(settings);
    if (grown) return `OrcaSlicer's paths for ${piece} cross the prime tower's (a G-code conflict): as it is set (${grown}), the tower is larger than the room the export keeps for it beside the pieces — set it back, or print the plate in fewer filaments`;
    if (piece) return `OrcaSlicer's paths for ${piece} cross the prime tower's (a G-code conflict): its supports reach the tower, which the export places beside the pieces itself`;
    return `OrcaSlicer's paths for ${crossing} cross (a G-code conflict): the supports of one reach the other. The export lays the pieces out on the plate itself, so moving one in the program does not move it there`;
  }
  const said = /got error when validate: (.+)$/m.exec(log)?.[1]?.trim() ?? result.error_string;
  // The plate is named by whoever says this: to the slicer each is the first of its own file.
  return said?.replace(/^Plate \d+: /, "") ?? `return code ${result.return_code}`;
}

/** The settings of the prime tower, as OrcaSlicer's window groups them. */
const TOWER = new Set(PROCESS_TABS.flatMap((t) => t.groups.filter((g) => g.name === "Prime tower").flatMap((g) => g.options.map((o) => o.key))));

/** What the person set of the prime tower, in words: none where they set nothing of it. */
function towerSet(settings: ProjectSettings): string | undefined {
  const changed = typeof settings.different_settings_to_system === "object" ? String((settings.different_settings_to_system as unknown[])[0] ?? "") : "";
  const first = (v: unknown) => String(Array.isArray(v) ? v[0] : v);
  const set = changed.split(";").filter((key) => TOWER.has(key));
  return set.length ? changedSaid(Object.fromEntries(set.map((key) => [key, first(settings[key])])), "print").join(", ") : undefined;
}

/**
 * Filaments by the id the profiles give each, which is also what a printer
 * reports of a spool it has loaded ("GFL95"), named as their presets name
 * them without the printer's, read in the box (`print.filamentNamed`):
 * none without the slicer, nor for an id its profiles lack (the core's printer.ts), nor
 * where the box did not answer: the spools are still what is loaded.
 */
export async function filamentNames(ids: string[]): Promise<Record<string, string>> {
  const release = ids.length ? slicerRelease() : null;
  return release ? printJobs.inBox("filamentNamed", release, ids).catch(() => ({})) : {};
}

/**
 * The toolpaths of the plate of the build on screen whose slice `key` names,
 * as the Print tab's preview draws them (engine/print/toolpaths.cpp, the
 * page's toolpaths.ts), read from where the slice kept them; or why there are
 * none. Slices nothing: the person's Slice and check_print do.
 */
export async function toolpathsOf(s: PrintDoc, key: string): Promise<ReadableStream<Uint8Array> | { unavailable: string }> {
  const of = slicedPlates(await slicedBefore(s)).find(({ plate }) => plate.key === key)?.plate;
  if (!of) return { unavailable: "no plate of the print on screen is sliced so" };
  if ("refused" in of.toolpaths) return { unavailable: `the plate is not drawn: ${of.toolpaths.refused}` };
  return (await streamMade(toolpathsName(key))) ?? { unavailable: "its toolpaths are no longer kept" };
}
