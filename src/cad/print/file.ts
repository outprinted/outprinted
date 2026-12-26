import { createHash } from "node:crypto";
import type { MeshNames } from "../mesh/names";
import { memo, type Memo, perProcess } from "@platform/shared/process.ts";
import type { Spot } from "../../shared/types";
import { brand } from "../../shared/built";
import { fmt } from "@platform/shared/fmt.ts";
import type { Build, BuildState } from "../../engine/build/state";
import type { Exporter } from "../../engine/output/exporter";
import { builtVersion, isStale } from "../../engine/build/state";
import { madeOnce, readMade } from "../../engine/build/outputs";
import { projectFile } from "../../store/project";
import { ROOT } from "../../shared/env";
import type { Sent } from "../../engine/build/held";
import { madeOf } from "../build123d/poses";
import { readPython } from "../build123d/program";
import { isAssembly, treeHardware } from "../build123d/tree";
import { explodeView, partOf, printLayout, printedTogether, printMeshes, toPrint } from "../explode";
import { pieceFaults } from "../ops";
import { cadExported } from "../read";
import type { CadReport } from "../shared";
import type { PieceFaults } from "../shapes";
import { laidOutBy, type PrintChoices, type PrintDoc, withChoices } from "./choices";
import { SLICER_HINT, slicerUnder } from "./orca";
import { BAMBU_EXPORT } from "./formats";
import type { Region } from "./region";
import { type LoosePart, type ObjectSupport, type PresetKind, type PresetsFor, type PrintFilament, type PrintInput, printJobs, type PrintPiece, type PrintProcess, type SettingsFrom, type Tipping, type Turn } from "./jobs";
import { type Changed, optionOf, PRINTER } from "./options";
import { printedAs, printSettings } from "./group";
import { filamentProfileNow, isOwn, OWN_UNSLICED, printerNow, readPrinterStatus } from "./chosen";
import { BAMBU_FILAMENTS, BAMBU_LAB, filamentPresetsFor, LAYERS, layersOf, type OwnPrinter, type Printer, PRINTERS } from "./printers";
import { BAMBU_PRINTER } from "./bambu/printer";
import { printerLanEnabled } from "./inventory/store";
import { BEDS, type Material, type PrintSettings } from "./settings";
import { loadedDefaultMaterial, loadedProfileFor, type Spool } from "./spools";

/**
 * The Bambu Studio / OrcaSlicer project of a part, print's export
 * (`3mf-bambu`), its plates and pauses as the Print tab shows them and what
 * the slicer will want supports for: each of the part laid out to print,
 * as every file made to print is (the core's export frame, CAD's
 * `printLayout`), written and pictured by print's half of the engine
 * (engine/print/printing.cpp).
 */

/**
 * The Bambu project, built from the objects and their color parts, not
 * from the pieces alone: a piece with a colored insert is one object with
 * two parts, each on its own filament.
 */
export const BAMBU: Exporter = {
  ...BAMBU_EXPORT,
  ofBuild: true,
  // Laid out to print here, not by the export's frame: the laid-out document it hands over is made of the build alone, without what the person set of the print.
  asBuilt: true,
  suggested: true,
  markPrinted: true,
  async make(s) {
    const ready = cadExported(s);
    if ("refused" in ready) return ready;
    const made = await bambuExport(s);
    if (made && "refused" in made) return { refused: made.refused };
    return made && { body: made.file, contentType: "model/3mf" };
  },
};

/** The OrcaSlicer release installed on this machine, or null when missing. */
export function slicerRelease(): string | null {
  return slicerUnder(ROOT)?.version ?? null;
}

/** Whether LAN spool reading is active and relevant for the currently selected printer. */
function usesLoadedSpools(): boolean {
  const { printer } = printerNow();
  if (isOwn(printer) || printer.make !== BAMBU_LAB) return false;
  return Boolean(process.env.BAMBU_STUDIO?.trim()) || printerLanEnabled();
}

/** Cached loaded spools from the active Bambu printer when LAN reading is enabled, else undefined. */
function loadedSpoolsNow(): Spool[] | undefined {
  if (!usesLoadedSpools()) return undefined;
  const cached = BAMBU_PRINTER.peek();
  return cached && "spools" in cached ? cached.spools : undefined;
}

/** Populate the LAN printer cache once when enabled and empty so default material/profile and exportKey stay in sync. */
export async function ensureLoadedForPrint(): Promise<void> {
  if (!usesLoadedSpools() || BAMBU_PRINTER.peek() !== undefined) return;
  await readPrinterStatus().catch(() => {});
}

/** Effective material, its source, and Bambu filament presets resolved from `# [Print]`, user profile choice, and loaded spools. */
function resolvedFilament(
  printer: Printer | OwnPrinter,
  settings: PrintSettings,
): {
  printer: Printer | OwnPrinter;
  material: Material;
  source: "program" | "loaded" | "file" | "default";
  profile?: "generic" | "bambu";
  appliedMaterial?: Material;
} {
  const spools = loadedSpoolsNow();
  const presets = isOwn(printer) ? undefined : printer;
  const supported = presets ? (Object.keys(presets.filaments) as Material[]) : [];
  let material: Material = settings.material ?? "PLA";
  let source: "program" | "loaded" | "file" | "default" = settings.material ? "program" : settings.slicerSettings ? "file" : "default";
  let appliedMaterial = settings.material;
  if (!settings.material && !settings.slicerSettings && spools && supported.length) {
    const loaded = loadedDefaultMaterial(spools, supported);
    if (loaded) {
      material = loaded;
      source = "loaded";
      appliedMaterial = loaded;
    }
  }
  if (!presets || !presets.genericFilaments) {
    return { printer, material, source, appliedMaterial };
  }
  const pref = filamentProfileNow();
  const brandOf = (m: Material): "generic" | "bambu" => {
    if (pref === "generic") return "generic";
    if (pref === "bambu") return "bambu";
    return (spools && loadedProfileFor(m, spools)) ?? "bambu";
  };
  return {
    printer: filamentPresetsFor(presets, brandOf),
    material,
    source,
    profile: brandOf(material),
    appliedMaterial,
  };
}

/**
 * What the Bambu project of a document is made of, laid out to print: the
 * printer it is for (chosen.ts printerNow), what the program asks of the
 * print, which the file must say or not be written, and over it what the
 * person set (`choices`), the settings file it names, read from the build's own files,
 * the pieces as the export has them, and, for a printer, whose layers alone
 * can pause for them, the bought parts drawn where they go, which the box
 * finds the print closing over (engine/print/shapes.cpp). Or why it cannot be
 * written: `unfinished` where that is the slicer's profiles not here,
 * which a layer height, a settings file or a preset the person picked reads (engine/print/printing.cpp), and
 * which says nothing of the file. Of a test print, the box it is of
 * (`region`), and of the heights the program pauses at, those in it.
 */
export async function bambuProject(doc: BuildState, choices: PrintChoices | undefined, region?: Region): Promise<{ input: Sent<PrintInput, MeshNames>; resolved: ReturnType<typeof resolvedFilament> } | { refused: string; unfinished?: true }> {
  await ensureLoadedForPrint();
  const s = printLayout(doc);
  const { printer: rawPrinter } = printerNow();
  const built = builtVersion(s);
  const { settings, faults } = printSettings(await readPython(built.code), s.shown && madeOf(s.shown)?.pauses);
  if (faults.length) return { refused: `${faults[0].message} (line ${faults[0].line})` };
  const resolved = resolvedFilament(rawPrinter, settings);
  const printer = resolved.printer;
  // A bed alone has no presets: neither a material nor a layer height asks anything of it (engine/print/printing.cpp).
  const presets = isOwn(printer) ? undefined : printer;
  const effectiveSettings = resolved.appliedMaterial && !settings.material ? { ...settings, material: resolved.appliedMaterial } : settings;
  const lacked = presets && [effectiveSettings.material, effectiveSettings.supportMaterial].find((m) => m && !presets.filaments[m]);
  if (presets && lacked) return { refused: `OrcaSlicer has no ${lacked} preset for the ${presets.name}: print it in ${Object.keys(presets.filaments).join(", ")}, or pick another printer on the Print tab` };
  const profiled =
    effectiveSettings.layerHeight !== undefined ? "layer height is"
    : effectiveSettings.slicerSettings ? "settings file is"
    : choices?.process ? "process is"
    : Object.values(choices?.filaments ?? {}).some((f) => f.preset) ? "filaments are"
    : undefined;
  if (profiled && presets && !slicerUnder(ROOT)) return { refused: `the print's ${profiled} read from the slicer's profiles: ${SLICER_HINT}`, unfinished: true };
  const path = effectiveSettings.slicerSettings;
  const bytes = path ? await projectFile(built.filesId, path) : undefined;
  if (path && !bytes) return { refused: `slicer_settings = "${path}" names no file of the project: add the Bambu Studio project there, or name the one that is` };
  // A height outside the box passes through nothing a test prints, and is no height the plan warns of.
  const kept = region && effectiveSettings.pauses ? { ...effectiveSettings, pauses: effectiveSettings.pauses.filter((z) => z > region.min[2] && z < region.max[2]) } : effectiveSettings;
  return {
    input: { maker: brand().name, meshes: await printMeshes(s), hardware: treeHardware(s), printer, printers: PRINTERS, filamentIds: BAMBU_FILAMENTS, layers: presets ? layersOf(presets) : LAYERS, settings: withChoices(kept, choices), ...(path && bytes ? { slicerFile: { path, bytes } } : {}), ...(region ? { region } : {}) },
    resolved,
  };
}

/**
 * The Bambu 3MF of the build on screen, laid out to print, as the box
 * writes it (`print.bambuFile`); null with nothing to print, refused where
 * it cannot be written; with `region`, of a test print of that box of it.
 * Held for the request that asked.
 */
export async function bambuExport(s: PrintDoc, region?: Region): Promise<{ file: Uint8Array } | { refused: string } | null> {
  if (!s.shown) return null;
  const project = await bambuProject(s, s.printChoices, region);
  if ("refused" in project) return project;
  return printJobs.inBox("bambuFile", project.input);
}

/** The plates of the build on screen as the viewport shows them side by side (`print.platesMesh`), each piece where it prints; null with nothing to print. */
export async function printPlates(s: PrintDoc) {
  if (!s.shown) return null;
  const project = await bambuProject(s, laidOutBy(s.printChoices));
  if ("refused" in project) return project;
  return printJobs.inBox("platesMesh", project.input);
}

/** The presets the person picks from for the printer now, or why there are none. */
export async function presetsNow(): Promise<PresetsFor | { unavailable: string }> {
  const { printer } = printerNow();
  if (isOwn(printer)) return { unavailable: OWN_UNSLICED };
  const release = slicerRelease();
  return release ? printJobs.inBox("presetsFor", release, printer.name, BEDS) : { unavailable: SLICER_HINT };
}

/** What a preset of the printer now sets, of the settings a person may change (options.ts), what each is where nobody changes it; or of its machine's own, what those go by (`PRINTER`). Null where its profiles have none of that name. */
export async function presetNow(kind: PresetKind, name: string): Promise<Changed | null> {
  const { printer } = printerNow();
  const release = slicerRelease();
  const values = release && !isOwn(printer) ? await printJobs.inBox("presetValues", release, printer.name, kind, name) : null;
  // A setting of each extruder is a list, as long as the printer has ways to print: the first is the main nozzle's. A machine's stays a list, as that says how many nozzles it has.
  const said = (v: unknown): unknown => (!Array.isArray(v) ? v : kind === "machine" ? v.join(",") : v[0]);
  const wanted = (key: string) => (kind === "machine" ? key in PRINTER : !!optionOf(key, kind === "process" ? "print" : "filament"));
  return values && Object.fromEntries(Object.entries(values).flatMap(([key, v]) => (wanted(key) && typeof said(v) === "string" ? [[key, said(v) as string]] : [])));
}

/** What perExport keeps: the last few builds' work (`exportMemo`), by what each build was made from and the export key it was made for. */
export type ExportMemo<T> = Memo<string, Promise<T>>;

/** A memo of the last few builds' work for perExport: the least recently asked go past `BUILDS_KEPT`, never one still being made. */
export const exportMemo = <T>(): ExportMemo<T> => memo<string, Promise<T>>({ most: BUILDS_KEPT });

/** What perExport keeps the work of a build for the export as it stands under, and for what else it is made of (`of`). */
const keyOf = (s: BuildState, build: Build, of: unknown) => JSON.stringify([build.output, exportKey(s), of ?? null]);

/**
 * Work made from the build on screen as the Bambu export has it — its
 * plates to slice (slice.ts), the bill's pieces to print (bill.ts) — done
 * once per build (a version that changed only a note is the same build) and
 * again only when the export would differ: the build stops being the
 * program's (after a failed edit an assembly is exported whole), the
 * document is renamed (a one-piece part is named after it), or the printer
 * is another, or picked where it was assumed; or what else it is made of is
 * (`of`): what the person set of the print, the box of a test print. The
 * last few are kept (`exportMemo`); a failure is not, nor what `make` drops.
 */
export function perExport<T>(kept: ExportMemo<T>, s: BuildState, build: Build, make: (drop: () => void) => Promise<T>, of?: unknown): Promise<T> {
  return kept.get(keyOf(s, build, of), make);
}

/** What perExport made of the build for the export as it stands; undefined where it has not, or is still at it. */
export function perExported<T>(kept: ExportMemo<T>, s: BuildState, build: Build, of?: unknown): T | undefined {
  return kept.peek(keyOf(s, build, of))?.settled?.value;
}

const BUILDS_KEPT = 8;

/** What the Bambu export of a build changes with besides the build and what the person set of it: whether it is the program's, the document's name, the printer and whether it was assumed, the filament profile and loaded spools, and the slicer's release, whose profiles a layer height reads (none where it is not installed). */
const exportKey = (s: BuildState): string => {
  const spools = loadedSpoolsNow();
  const loadedKey = spools ? spools.filter((sp) => !sp.empty && !sp.unassigned).map((sp) => [sp.slot, sp.material ?? "", sp.preset ?? sp.name ?? ""]) : null;
  return JSON.stringify([isStale(s), s.title ?? "", printerNow(), filamentProfileNow(), loadedKey, slicerRelease()]);
};

/** One plate of the Bambu project, as the Print tab shows it. */
interface Plate {
  /** The pieces on it, by name. */
  pieces: string[];
  /**
   * Where it pauses for bought parts to go in: the height, mm above the bed,
   * lowest first, the pieces they go into then, how many go in and in how
   * many colors they are drawn — one cannot show which way round they go —
   * and a picture of those pieces as the printer leaves them there — cut at
   * that height, seen from above, the parts drawn in their pockets in the
   * program's colors (CAD's engine/cad/pictures.cpp render_cut_picture).
   */
  pauses: Array<{ z: number; pieces: string[]; parts: number; colors: number; picture: string | null }>;
  /** The plate seen from above at an angle, a PNG data URL. */
  picture: string | null;
  /** What the slicer will say of its pieces with supports off (supportSaid), and where on the part, as it is built, that is (supportSpot): nowhere for a part laid out otherwise to print, which the viewport does not show. */
  support: Array<Warned & { at?: Spot }>;
  /** Its pieces that would print with much less support another way down, a sentence each (turnSaid). */
  turns: string[];
  /** Its pieces that may tip over as they print, a sentence each (tipSaid), `falls` where one's weight stands past what it stands on. */
  tips: Tip[];
}

/** What is said of a piece, in a sentence, and the piece as the person sets it (PrintPiece `key`), none where nothing is set of it alone. */
interface Warned {
  said: string;
  piece?: string;
}

/** A piece that may tip over as it prints, and whether its weight stands past what it stands on, which tips it. */
export interface Tip extends Warned {
  falls?: true;
}

/**
 * How the part goes to the printer, as the Bambu 3MF the export writes has
 * it (engine/print/project.cpp plate_plan), laid out to print: the printer it is
 * for, if any, and each plate with its pieces, where it pauses and a
 * picture of it and of each pause — the one place the pauses are shown. Without a printer it
 * is one plate and nothing pauses. Null with nothing built; refused where
 * the export would be. Worked out in the box once per build, export
 * (exportKey) and what of the person's settings lays it out (choices.ts laidOutBy) by this process, kept in the store with its pictures, and
 * read from there for each request (outputs.ts madeOnce). With `region`,
 * the plan of a test print of that box of the part, kept apart. The whole
 * print's is kept in mind too, for the status bar to read (`planHere`).
 */
export async function printPlan(s: PrintDoc, region?: Region): Promise<PrintPlan | { refused: string } | null> {
  if (!s.shown) return null;
  await ensureLoadedForPrint();
  const name = planName(s.shown, s, region);
  if (!region) {
    const cache = plansHad();
    const hit = cache.peek(name);
    if (hit) return cache.get(name, () => hit.value);
  }
  // A plan refused for the slicer's profiles not being here (bambuProject `unfinished`) is kept nowhere: said, and worked out again at the next ask.
  let cut: { refused: string } | undefined;
  await madeOnce(name, async () => {
    const plan = await planOf(s, region);
    if (plan && "unfinished" in plan) throw new Error((cut = { refused: plan.refused }).refused);
    return new TextEncoder().encode(JSON.stringify(plan));
  }).catch((e: unknown) => {
    if (!cut) throw e;
  });
  if (cut) return cut;
  const kept = await readMade(name);
  const plan = kept ? (JSON.parse(new TextDecoder().decode(kept)) as PrintPlan | { refused: string } | null) : await planOf(s, region);
  if (!region && !(plan && "unfinished" in plan)) plansHad().get(name, () => plan);
  return plan;
}

/** What the plan of the build `shown` is kept under: by what its export changes with, what of the person's settings lays it out, and the box of a test print. */
const planName = (shown: Build, s: PrintDoc, region?: Region) => `${shown.output}.${createHash("sha256").update(keyOf(s, shown, [laidOutBy(s.printChoices), region])).digest("hex").slice(0, 16)}.plan.json`;

/** The whole print's plans this process worked out or read, by name: the store's write of one may not have landed when the status bar reads it. */
const plansHad = () => perProcess("print-plans", () => memo<string, PrintPlan | { refused: string } | null>({ most: BUILDS_KEPT }));

/** The whole print's plan this process has for the build on screen; undefined where it has none, and nothing is started (the status bar's read, printable.ts). */
export const planHere = (s: PrintDoc): PrintPlan | { refused: string } | null | undefined => (s.shown ? plansHad().peek(planName(s.shown, s))?.value : undefined);

/**
 * The plan: the printer it is laid out for and its bed, mm, `assumed` where
 * the person has not picked it, `own` where it is another than the list's,
 * given by its bed alone and not sliced (chosen.ts); the settings file its
 * settings came from, where it names one; the process it is sliced by, what
 * the program asks of the whole print, its filaments and its pieces, as the
 * person sets each (jobs.ts PlannedPrint); the plates; the bought parts
 * nothing pauses for, and the heights the program asks to pause at that
 * pass through no piece; the pieces larger than the bed, a sentence each; and
 * the faults of the pieces it prints, where the build's report does not say
 * them all (faultsOf).
 */
export type PrintPlan = {
  printer: string | null;
  bed?: [number, number, number];
  assumed?: true;
  own?: true;
  settings?: SettingsFrom;
  /** Resolved print material, where it came from, and active Bambu filament brand ("generic" vs "bambu"). */
  material?: { value: Material; source: "program" | "loaded" | "file" | "default"; profile?: "generic" | "bambu" };
  process?: PrintProcess;
  asked: Changed;
  filaments: PrintFilament[];
  pieces: PrintPiece[];
  plates: Plate[];
  loose: LoosePart[];
  unpaused: number[];
  oversize: string[];
  faults?: FaultsOn[];
};

/** A printed piece's faults, and the plates it stands on, from 0. */
type FaultsOn = PieceFaults[number] & { plates: number[] };

/**
 * What is wrong with each piece that prints, in the layers it prints in, by
 * what the plan has of each mesh it was sent (jobs.ts `meshes`), or with
 * `variable_layers` the `thickest` its printer lays. Measured again where
 * those are not the program's, which the build was measured by (group.ts
 * printedAs). None where the build's report says it all: of a part of one
 * piece in the program's layers; nor of a build the program has moved on from,
 * whose pieces are not told apart.
 */
async function faultsOf(s: PrintDoc, meshes: Array<{ plates: number[]; layer: number }>, thickest: number): Promise<FaultsOn[] | undefined> {
  if (isStale(s)) return undefined;
  const read = await readPython(s.code);
  const view = isAssembly(s.report as CadReport) ? await explodeView(s) : null;
  const whole = partOf(s);
  // Solid by solid, as a one_piece part's color seams would read as holes in one mesh of them all.
  const pieces = view
    ? printedTogether(s, toPrint(s, view.pieces)).flatMap((of, i) => of.pieces.map((p) => ({ name: p.name, solids: p.statements.map((k) => view.solids[k]!), in: meshes[i]! })))
    : whole ? [{ name: "", solids: [whole], in: meshes[0]! }] : [];
  const sent = pieces.map(({ name, solids, in: { layer } }) => ({ name, solids, as: printedAs(read, { height: layer, thickest }) }));
  const { layer } = printedAs(read);
  const asBuilt = sent.every(({ as }) => as.layer === layer);
  if (asBuilt && (view ? view.pieces.length : pieces.length) < 2) return undefined;
  const faults = asBuilt ? view!.faults.filter((f) => pieces.some((p) => p.name === f.name)) : await pieceFaults(sent);
  // One left off the print stands on no plate.
  return faults.map((f) => ({ ...f, plates: pieces.find((p) => p.name === f.name)!.in.plates })).filter((f) => f.plates.length);
}

/** The plan worked out (printPlan): its plates by print's half of the engine (`print.printPlanOf`), its warnings in words here. */
async function planOf(s: PrintDoc, region?: Region): Promise<PrintPlan | { refused: string; unfinished?: true } | null> {
  if (!s.shown) return null;
  const project = await bambuProject(s, laidOutBy(s.printChoices), region);
  if ("refused" in project) return project;
  const plan = await printJobs.inBox("printPlanOf", project.input);
  if (!plan || "refused" in plan) return plan;
  // A test print is of a box of the part, which the part's walls are not measured in.
  const faults = region ? undefined : await faultsOf(s, plan.meshes, project.input.layers.max);
  const named = plan.printer !== null ? printerNow() : undefined;
  const own = !!named && isOwn(named.printer);
  // Printed as it is built, its pieces lie as the viewport shows them.
  const asBuilt = printLayout(s) === s;
  const resolved = named ? project.resolved : undefined;
  // A copy of a piece is set with the others of it: "foot 2" by foot.
  const pieceOf = ({ name }: { name: string }): Pick<Warned, "piece"> => {
    const piece = plan.pieces.find((p) => p.names.includes(name));
    return piece ? { piece: piece.key } : {};
  };
  return {
    printer: plan.printer,
    ...(plan.bed ? { bed: plan.bed } : {}),
    ...(named?.assumed ? { assumed: true as const } : {}),
    ...(own ? { own: true as const } : {}),
    ...(plan.from ? { settings: plan.from } : {}),
    ...(resolved ? { material: { value: resolved.material, source: resolved.source, ...(resolved.profile ? { profile: resolved.profile } : {}) } } : {}),
    ...(plan.process ? { process: plan.process } : {}),
    asked: plan.asked,
    filaments: plan.filaments,
    pieces: plan.pieces,
    plates: plan.plates.map((p) => ({
      ...p,
      support: p.support.map((o) => ({ said: supportSaid(o), ...pieceOf(o), ...(asBuilt ? supportSpot(o) : {}) })),
      turns: p.turns.map(turnSaid),
      tips: p.tips.map((t) => ({ ...tipSaid(t), ...pieceOf(t) })),
    })),
    loose: plan.loose,
    unpaused: plan.unpaused,
    oversize: plan.oversize.map(({ piece, size }) => `${piece}, ${mm(size)}, is larger than ${own ? "your printer" : `the ${plan.printer}`} prints (${mm(plan.bed!)}), so no plate holds it — split it, or turn it to fit`),
    ...(faults ? { faults } : {}),
  };
}

/** A size as the Print tab says it: "200 × 40 × 20 mm". */
const mm = (size: readonly number[]) => `${size.map((v) => fmt(v, 1)).join(" × ")} mm`;

/** The pieces a plan says may tip over, plate by plate; none in a plan refused, or of nothing. */
export const tipsOf = (plan: PrintPlan | { refused: string } | null | undefined): Tip[] => (plan && "plates" in plan ? plan.plates.flatMap((p) => p.tips) : []);

/** A piece that may tip over in one sentence: "stand may tip over as it prints: its base is 12 mm wide and it is 140 mm tall — add a brim or widen the base". */
function tipSaid({ name, height, base, past }: Tipping): Pick<Tip, "said" | "falls"> {
  if (past !== undefined) return { said: `${name} tips over as it prints: its weight stands ${fmt(past, 1)} mm past the edge of what it stands on, ${fmt(base, 1)} mm across at its narrowest — widen the base under it, or lay it another way down`, falls: true };
  return { said: `${name} may tip over as it prints: its base is ${fmt(base, 1)} mm wide and it is ${fmt(height, 1)} mm tall — add a brim or widen the base` };
}

/** A piece's better way down in one sentence: "lid needs support under 620 mm² as laid out, 38 mm tall; turned 180° about X, its top on the bed, under none, 12 mm tall". */
function turnSaid({ name, laid, turned }: Turn): string {
  const under = (v: number) => (v < 1 ? "none" : `${Math.round(v)} mm²`);
  return `${name} needs support under ${under(laid.support)} as laid out, ${Math.round(laid.height)} mm tall; turned ${turned.by}, ${turned.down} on the bed, under ${under(turned.support)}, ${Math.round(turned.height)} mm tall`;
}

/** What the slicer will say of a piece with supports off (agpl/support.cpp, its own rules), and the lowest place it is about, in one sentence. */
function supportSaid(o: ObjectSupport): string {
  const at = o.spots[0];
  const where = !at ? "" : at.kind === "floating" ? ` — at ${at.z} mm a ${at.area} mm² piece starts in the air with nothing under it` : ` — at ${at.z} mm an overhang reaches ${at.reach} mm out from where it is held`;
  return `The slicer will want supports for ${o.name}: it warns of ${o.warning}${where}`;
}

/** Where on the part a piece's lowest spot is, which its sentence names (supportSaid), the part as it is built: named as a mark on it says it. */
function supportSpot(o: ObjectSupport): { at?: Spot } {
  const at = o.spots[0];
  return at ? { at: { at: [at.at[0], at.at[1], o.bottom + at.z], name: at.kind === "floating" ? "starts on air" : "long overhang" } } : {};
}
