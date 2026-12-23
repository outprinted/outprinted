import type { BuildState } from "../../engine/build/state";
import { type Changed, changedSaid, optionOf, type OptionScope, optionTakes, optionValue } from "./options";
import { type AskedSettings, BEDS, PLATES, type PrintSettings, SLUG } from "./settings";

/**
 * What the person set of a document's print on the Print tab, over what its
 * program asks of the print (group.ts) and the presets that starts from. Kept
 * on the document (document/store.ts), not in its program: a setting changed
 * here builds nothing and makes no version, and the agent's next program
 * leaves it as it is. A document can come from elsewhere, so everything of it
 * is read through the list of settings there are (options.ts) and nothing
 * else of it reaches the slicer.
 */
export interface PrintChoices {
  /** The process preset it starts from, by its name; unset, the printer's standard one, or the one the program's layer height or settings file means. */
  process?: string;
  /** The build plate (settings.ts BEDS); unset, the printer's own. */
  bed?: string;
  /** Settings changed of the process, for the whole print. */
  changed?: Changed;
  /** Each piece's own, by its slug (settings.ts PIECE_SLUG): the plate it goes on, from 1, and settings changed of it alone. */
  pieces?: Record<string, PieceChoices>;
  /** Each filament's, by its slot's key (engine/print/print.hpp Slot): the preset it prints with, and what is changed of it. */
  filaments?: Record<string, FilamentChoices>;
}

interface PieceChoices {
  plate?: number;
  changed?: Changed;
}

interface FilamentChoices {
  preset?: string;
  changed?: Changed;
}

/** A document as print reads it: its build, and what the person set of its print. */
export type PrintDoc = BuildState & { readonly printChoices?: PrintChoices };

/** The most pieces and filaments a document keeps choices of, and the longest name of either or of a preset. */
const MOST = { entries: 400, name: 200 };

type Wrong = (said: string) => void;

const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);
const isName = (x: unknown): x is string => typeof x === "string" && x.trim() !== "" && x.length <= MOST.name;
const some = <T extends object>(x: T): T | undefined => (Object.keys(x).length ? x : undefined);
/** An object's own fields that are set. */
const set = <T extends object>(x: T): T => Object.fromEntries(Object.entries(x).filter(([, v]) => v !== undefined)) as T;

/** What is written under each key, in the keys' order: choices that say the same are the same however they were come to, as what is made of them is kept by them. */
const entriesOf = (written: unknown) => Object.entries(isRecord(written) ? written : {}).sort(([a], [b]) => (a < b ? -1 : 1));

function changedOf(written: unknown, scope: OptionScope, wrong: Wrong): Changed | undefined {
  const out: Changed = {};
  for (const [key, value] of entriesOf(written)) {
    const option = optionOf(key, scope);
    const taken = option && typeof value === "string" ? optionValue(option, value) : undefined;
    if (taken !== undefined) out[key] = taken;
    else wrong(option ? `${key} takes ${optionTakes(option)}, not ${JSON.stringify(value)}` : `${key} is no setting of ${scope === "print" ? "the print" : `a ${scope}`} that can be changed`);
  }
  return some(out);
}

/** Each entry of `written` whose key is one, as `read` has it; none kept that comes to nothing. */
function each<T extends object>(written: unknown, isKey: (key: string) => boolean, read: (of: Record<string, unknown>, key: string) => T, wrong: Wrong): Record<string, T> | undefined {
  const out: Record<string, T> = {};
  for (const [key, of] of entriesOf(written).slice(0, MOST.entries)) {
    if (!isKey(key) || !isRecord(of)) {
      wrong(`${JSON.stringify(key.slice(0, MOST.name))} names nothing the print has`);
      continue;
    }
    const taken = some(set(read(of, key)));
    if (taken) out[key] = taken;
  }
  return some(out);
}

/** Print choices as a document keeps them, or none: what of `written` is no choice there is is left out, and `wrong` told of it. */
export function readPrintChoices(written: unknown, wrong: Wrong = () => {}): PrintChoices | undefined {
  if (!isRecord(written)) return undefined;
  const { process, bed } = written;
  if (process !== undefined && !isName(process)) wrong("process is a process preset's name");
  if (bed !== undefined && !(BEDS as readonly unknown[]).includes(bed)) wrong(`bed is one of ${BEDS.join(", ")}`);
  return some(
    set<PrintChoices>({
      process: isName(process) ? process : undefined,
      bed: BEDS.find((b) => b === bed),
      changed: changedOf(written.changed, "print", wrong),
      pieces: each(
        written.pieces,
        (key) => SLUG.test(key) && key.length <= MOST.name,
        ({ plate, changed }, key): PieceChoices => {
          const on = typeof plate === "number" && Number.isInteger(plate) && plate >= PLATES.least && plate <= PLATES.most ? plate : undefined;
          if (plate !== undefined && on === undefined) wrong(`${key}'s plate is a plate's number, ${PLATES.least} to ${PLATES.most}`);
          return { plate: on, changed: changedOf(changed, "piece", wrong) };
        },
        wrong,
      ),
      filaments: each(
        written.filaments,
        isName,
        ({ preset, changed }): FilamentChoices => {
          if (preset !== undefined && !isName(preset)) wrong("preset is a filament preset's name");
          return { preset: isName(preset) ? preset : undefined, changed: changedOf(changed, "filament", wrong) };
        },
        wrong,
      ),
    }),
  );
}

/** A change of print choices: what it names set over what was, null unsetting it. */
export type ChoicesChange = { [K in keyof PrintChoices]?: PrintChoices[K] extends string | undefined ? string | null : Record<string, unknown> | null };

function changedBy(was: unknown, change: unknown): unknown {
  if (!isRecord(change)) return change;
  const out = new Map(Object.entries(isRecord(was) ? was : {}));
  for (const [key, to] of Object.entries(change)) {
    if (to === null) out.delete(key);
    else out.set(key, changedBy(out.get(key), to));
  }
  return Object.fromEntries(out);
}

/** The choices `was` with `change` made to them, none where that leaves none; or why it cannot be. */
export function changeChoices(was: PrintChoices | undefined, change: unknown): { choices: PrintChoices | undefined } | { error: string } {
  if (!isRecord(change)) return { error: "a change names what to set: process, bed, changed, pieces or filaments" };
  const wrong: string[] = [];
  const choices = readPrintChoices(changedBy(was, change), (said) => wrong.push(said));
  return wrong.length ? { error: wrong[0]! } : { choices };
}

/** What the print's jobs are asked for: the program's settings, and the person's over them. */
export function withChoices(settings: PrintSettings, { pieces, ...own }: PrintChoices = {}): AskedSettings {
  const overrides: NonNullable<AskedSettings["overrides"]> = { ...settings.overrides };
  for (const [slug, piece] of Object.entries(pieces ?? {})) overrides[slug] = { ...overrides[slug], ...piece };
  return { ...settings, ...own, ...(some(overrides) ? { overrides } : {}) };
}

/** The settings a print is laid out by, so a change of another leaves its plan as it was: its layers, what hangs past a piece or beside it, and which filament prints first on a layer. */
const LAID_BY = new Set(["layer_height", "initial_layer_print_height", "enable_support", "brim_type", "print_sequence", "enable_prime_tower", "prime_tower_width"]);

/** Each of `of` as `read` has it, those that come to nothing left out, and nothing where none is left. */
function keptOf<T extends object>(of: Record<string, T> | undefined, read: (one: T) => T): Record<string, T> | undefined {
  const out: Record<string, T> = {};
  for (const [key, one] of Object.entries(of ?? {})) {
    const kept = some(set(read(one)));
    if (kept) out[key] = kept;
  }
  return some(out);
}

/** Of the choices, those the print's plan (file.ts printPlan) changes with. */
export function laidOutBy({ process, changed, pieces, filaments }: PrintChoices = {}): PrintChoices {
  const only = (c: Changed = {}) => some(Object.fromEntries(Object.entries(c).filter(([key]) => LAID_BY.has(key))));
  return set<PrintChoices>({
    process,
    changed: only(changed),
    pieces: keptOf(pieces, ({ plate, changed: own }) => ({ plate, changed: only(own) })),
    filaments: keptOf(filaments, ({ preset }) => ({ preset })),
  });
}

/** What the person set of the print, in words, for the agent that writes its program: what that asks of the same is not what prints. */
export function choicesSaid({ process, bed, changed, pieces, filaments }: PrintChoices = {}): string[] {
  const said = [
    ...(process ? [`process ${process}`] : []),
    ...(bed ? [`build plate ${bed}`] : []),
    ...changedSaid(changed, "print"),
    ...Object.entries(pieces ?? {}).map(([slug, p]) => `${slug}: ${[...(p.plate ? [`plate ${p.plate}`] : []), ...changedSaid(p.changed, "piece")].join(", ")}`),
    ...Object.entries(filaments ?? {}).map(([key, f]) => `${key}: ${[...(f.preset ? [f.preset] : []), ...changedSaid(f.changed, "filament")].join(", ")}`),
  ];
  return said.length ? [`set by the person on the Print tab, over what the program asks of the same: ${said.join("; ")}`] : [];
}
