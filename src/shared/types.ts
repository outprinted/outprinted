import type { Sender } from "@platform/agent/protocol.ts";
import type { Author } from "@platform/agent/author.ts";
import type { Value } from "./echo";
import type { NumberAt } from "./numberAt";

/**
 * Shared types and browser-safe constants for build reports, document views,
 * titles, panels, and socket keepalive messages.
 */

type Severity = "error" | "warning" | "info";

/**
 * One fact about a build, typed where it was measured. Every consumer — the
 * agent's report, the status bar, the named checks, the benchmark — reads
 * these fields; none of them decides from the wording whether something
 * failed. Outside "printing", an error or a warning is a fault and an info an
 * observation; everything in "printing" is advice, shown apart, and what
 * fails check_print is decided by `code` (verify.ts).
 */
export interface Diagnostic {
  /** Stable, for code to match on: "missing-file", "fragment-candidate", "thin-wall", … */
  code: string;
  /** What it is of, an open word: the core's "compilation" (a run's), "task" and "tally" (what a reader of the echoes counts of what it kept, for the agent alone, build/echoes.ts `talliesOf`), CAD's "geometry", the checks' "parameters", print's advice "printing" (output/advice.ts). */
  category: string;
  severity: Severity;
  message: string;
  /** A project file, when not the program's main file. */
  file?: string;
  line?: number;
  /** What within the build it is about, named: the piece of an assembly ("lid"), as CAD names its pieces, a parameter ("width"), a motion. Where a fault is, as a mark of it holds it (`Fault` `place`). */
  about?: string;
  /** Where on the part, in words ("at (12, 0, 40)"): what a model reads. */
  where?: string;
  /** The same place as a point, mm, the part at rest: what the screen turns to (CheckItem `spot`). */
  at?: [number, number, number];
  measurements?: Record<string, number>;
  /** Which of its `measurements` says how far it goes, and which way is worse (a wall's `minWall`, less): what a mark of it holds it to (`Fault` `size`). */
  size?: { of: string; worse: "more" | "less" };
}

/** A place on the part, mm, the part at rest, and the short name a mark there bears ("thin wall"): where a finding is. */
export interface Spot {
  at: [number, number, number];
  name: string;
}

/**
 * A fault as the checks name it, as a mark of it holds it
 * (engine/checks/intended.ts): what it is, where, and how far it goes.
 * Two faults of one kind and place are one fault, the second no worse
 * where it is no further on the side its check calls worse.
 */
export interface Fault {
  /** What it is: the code of the diagnostic that says it ("open-surface", "fragment-candidate", "sweep-dead"). */
  kind: string;
  /** Where: what its check names it by (Diagnostic `about`); none, the build as a whole. */
  place?: string;
  /** How far it goes, where its check measures it (Diagnostic `size`), and which way is worse. */
  size?: number;
  worse?: "more" | "less";
}

/**
 * A fault the person marked intended in the status bar's report, kept with
 * the document (session.ts `intended`, the core's key): not counted in the
 * status bar nor sent by Fix, listed apart in a report, and held to by no
 * check at handover, until the fault changes (engine/checks/intended.ts
 * `markOf`).
 */
export interface Intended extends Fault {
  /** The fault in the words it was marked in, for where it is listed. */
  said: string;
  at: number;
}

/** A check as run: a measurement that could not be made is "unavailable", never passed. */
type CheckState = "passed" | "failed" | "not-run" | "unavailable";

export interface CheckResult {
  /** The check's name, as the table has it (engine/checks/check.ts): the core's, or a plugin's. */
  check: string;
  state: CheckState;
  diagnostics: Diagnostic[];
  /** Why it did not run or could not measure. */
  detail?: string;
  /** Cut short, by its time or by the machine: asked again it carries on or tries again, so no verdict holds it as the project's (verify.ts completionUnmet). */
  again?: true;
}

/**
 * Symbolic build feedback returned to agents: these four core fields plus the
 * CAD-specific metrics in `src/cad/shared.ts` (`CadReport`).
 */
export interface BuildReport {
  ok: boolean;
  /** Why it did not build: the compiler's errors, one per line. */
  error?: string;
  /** Which build this is: the program and the project's files (buildIdOf). */
  build?: string;
  /** Everything said about the build, typed: what the program and its run said, and what its kind read of it. */
  diagnostics: Diagnostic[];
}

/**
 * A panel edit the program's own `assert` refused (commands/build.ts
 * panelEdit): a limit of the design, said in amber under the sliders it is
 * about, not a fault. Its reason, as the `assert` words it, and its line.
 */
export interface Limit {
  why: string;
  /** The sliders set by the edit that it is about. */
  params: string[];
}

/**
 * What a parameter reset goes back to: the program as it was when a build or
 * revision was last accepted (session.ts movesBaseline).
 */
export interface Baseline {
  code: string;
  /** 1-based version number, as the history shows it. */
  version: number;
  label: string;
}

/**
 * Where a document stands, as the document lists show it beside its name
 * and the page's socket tells of each of the person's documents as it
 * changes (document/listen.ts): an agent's turn running on it, a build of
 * it running, or the last build of its program as it stands failed; none,
 * nothing to say. One at a time, in that order.
 */
export type DocState = "turn" | "building" | "failed";

/** What a part is to its project (src/document/projects.ts): a thing the person has, measured or imported and never printed, or one to print. */
export type PartRole = "reference" | "printed";

/** A part of a project, as the project keeps it: its document, the name programs link it by, `part("name")`, and its role. */
export interface Member {
  id: string;
  name: string;
  role: PartRole;
}

/** The longest name a part is linked by. */
export const LINK_NAME_MAX = 40;

/** A name a part is linked by, as programs write it (document/links.ts, build123d/links.py): lower case and digits, words joined by dashes. */
export const LINK_NAME = "[a-z0-9]+(?:-[a-z0-9]+)*";

/** Whether `name` is one a part is linked by (`LINK_NAME`, at most `LINK_NAME_MAX`). */
export const isLinkName = (name: string): boolean => name.length <= LINK_NAME_MAX && new RegExp(`^${LINK_NAME}$`).test(name);

/** The values a program reads another part at, by parameter name, as its call writes them out: `part("tray", width=40)`. */
export type LinkSetting = Record<string, number | boolean | string | number[]>;

/** A setting as the call writes it: `width=40, deep=True`. */
export const settingSaid = (params: LinkSetting): string =>
  Object.entries(params)
    .map(([name, v]) => `${name}=${typeof v === "boolean" ? (v ? "True" : "False") : Array.isArray(v) ? `[${v.join(", ")}]` : JSON.stringify(v)}`)
    .join(", ");

/**
 * Another part's build a build was made against (src/document/links.ts): the name the program links it by, its
 * document, the version and its number (1 for the first), and that build's key; where the program reads it at other
 * values (`params`), the build of that version at them.
 */
export interface Link {
  name: string;
  doc: string;
  version: string;
  number: number;
  output: string;
  params?: LinkSetting;
}

/**
 * The unfinished work of a turn: the project as the agent's workspace last
 * held it, checkpointed after every completed change. Kept until a build of
 * it is accepted, so a stopped or crashed turn
 * can be continued from the same files (src/commands/draft.ts).
 */
export interface Draft {
  code: string;
  filesId?: string;
  at: number;
  turn?: string;
}

/** One version as the history lists it: no program, just what it was and who wrote it. */
export interface HistoryEntry {
  index: number;
  at: number;
  label: string;
  /** The agent turn that wrote this version, when one did. */
  turn?: string;
  /** Who wrote it: the app's agent on its turn's model, or an MCP client and the model its harness ran (src/author). */
  author?: Author;
  /** The other parts of its project it was built against, by name and version number (Link). */
  links?: Array<Pick<Link, "name" | "number" | "params">>;
}

/** One version against another (document/changes.ts compareVersions), as Changes in History and compare_versions show it. */
export interface Compared {
  changed: Changed;
  /** Each text file it changed, its lines that changed as a unified diff's hunks: where each starts on either side (1-based), and its lines, each led by "+", "-" or " ". */
  patches: Array<{ path: string; hunks: Array<{ before: number; after: number; lines: string[] }> }>;
  /** The two builds compared, where a plugin compares them (the import): in lines, and a picture with what it shows; or, where either does not build again, why, in a line. */
  builds?: { lines: string[]; picture?: { dataUrl: string; shows: string } };
}

/** What a version changed from the one before it, read from the two programs and their files (document/changes.ts), as the History tab asks for it (the changes route). */
export interface Changed {
  /** Each setting whose value it changed, as the program writes the value before and after; one it added has no `from`, one it took out no `to`. */
  settings: Array<{ name: string; from?: string; to?: string }>;
  /** Each file it added, took out or changed, its main file among them, with the lines added and taken out where both sides are text. */
  files: Array<{ path: string; was: "added" | "removed" | "changed"; lines?: { added: number; removed: number } }>;
}

/** A parameter's value as parsed from `main.py` (`src/cad/build123d/program.ts`) and edited by controls. */
export type ParamValue =
  | { kind: "number"; value: number }
  | { kind: "bool"; value: boolean }
  | { kind: "string"; value: string }
  | { kind: "vector"; values: number[] };

/**
 * The program as the panel shows it (engine/params/panel.ts panelOf), read
 * on the server against the document's baseline and a check's lines (the parameter sweep's), so
 * the page draws it and decides nothing. The view carries it for the program
 * as it stands; the panel route reads it for the program with the panel's
 * waiting edits applied.
 */
export interface Panel {
  /** The controls, in program order: none hidden, none a plugin drives and keeps off the panel, none another setting switches off. */
  params: PanelParam[];
  /** The groups that have controls, in order; "" is the top, before any group. */
  groups: string[];
  /** Computed assignments: listed, not turned. */
  derived: Array<{ name: string; expr: string; line: number }>;
  /**
   * The sizes the program reads from the measuring sheets (`measured("rim-depth")`), by step id: what it reads and how it was
   * measured, as measurements.json has it now, `unsure` where the person doubted it; no reading where none of that id is on
   * file. In a part of a project, a size of the project's is marked `of`, and one of the part's own that takes the place of
   * the project's says the reading it is `over`; the project's the program does not read follow, with no `line`. Not turned
   * as a slider: a new sheet changes them, or the person's correction (`POST /size`), typed in its `unit`, into the file it
   * is read from.
   */
  measured: Array<{ step: string; line?: number; reading?: string; unit?: string; how?: string; unsure?: true; of?: "project"; over?: string }>;
  /** Parameter sweep summary over the controls, once run. */
  sweep?: {
    /** The verdict is of an earlier shape of the program (a module or range written since): its lines under the controls shown dimmed, and no note. */
    stale: boolean;
    /** This shape's verdict is in, whole: why "Ranges sampled" says so. Absent, the panel offers Check ranges. */
    sampled?: string;
    /** It left the advanced settings, as one nobody asked for does: their group offers Check ranges. */
    unswept?: true;
    /** A line over the controls, of this shape's verdict: the sweep failed or was put off, or some ranges break. */
    note?: { text: string; warn: boolean; failed?: boolean };
  };
  /** The program moves: the stage offers Play. Based on the build on screen (the last good build when the latest edit failed). */
  moves: boolean;
}

/** One control of the panel. */
export interface PanelParam {
  /** The parameter's; for a number written out in the program (`at`), its place's key (numberAt.ts placeKey). */
  name: string;
  /** A number written out in the program, which no name sets: where it stands. One of a face's (ui/workbench/PickedFace.tsx), never the panel's own. */
  at?: NumberAt;
  line: number;
  value: ParamValue;
  group: string;
  /** What the control is called: the comment's first line when short enough, else the name, spaced. */
  heading: string;
  /** The line under the control. */
  description?: string;
  /** The unit it is shown with, as its language reads it ("mm"; Param `unit`). */
  unit?: string;
  /** A string naming a color: a swatch beside its text. */
  color?: boolean;
  /** A choice. */
  options?: Array<{ value: number | string; label: string }>;
  /** A number's slider (a list's step): the program's range, or a guess from the baseline's value that grows to take the value in. */
  slider?: { min: number; max: number; step: number };
  /** The program declares the slider's range (`# [min:step:max]`). */
  declared?: boolean;
  /** The value is outside the range the program sets, said as a warning. */
  offRange?: string;
  /** The baseline's value, written out, when this one differs: what Reset puts back. */
  was?: string;
  /** Tagged advanced in the program (Param `advanced`): folded with the others at the panel's foot (ui/workbench/groups.ts). */
  advanced?: true;
  /** Parameter sweep finding for this control. */
  check?: {
    ok: boolean;
    /** What it found: a line under the control where something is wrong, else a mark on it that says this pointed at. */
    text: string;
    title?: string;
    /** Drawn along a slider: from where to where the part was built, of where the sweep tried. */
    track?: { built: readonly [number, number]; swept: readonly [number, number] };
    /** Turning it changes nothing: "wired to nothing". */
    dead: boolean;
    /** The value is past where the part was verified to build. */
    outside: boolean;
  };
}

/**
 * One change the panel makes to the program. The server applies it to the
 * program as it is when the change lands (engine/params/panel.ts
 * applyEdits), not to the copy the page last saw, so a write that came in
 * meanwhile — an MCP client's, another tab's — is kept.
 */
export type PanelEdit =
  /** A parameter turned. */
  | { op: "set"; name: string; value: number | boolean | string | number[] }
  /** A slider's range, written into the program as `# [min:step:max]`. */
  | { op: "range"; name: string; min: number; step: number; max: number }
  /** A number written out in the program, found where it stands (numberAt.ts): the 3 of `fillet(edges, 3)`. `label` is what it is given as, for the version's name. */
  | { op: "number"; at: NumberAt; label: string; value: number }
  /** Back to the baseline's value: one parameter's, or every control's in a group. */
  | { op: "reset"; name: string }
  | { op: "reset"; group: string }
  /** How many of a piece to print, 0 to leave it off: its count in the `# [Print]` group (print's settings.ts COUNT), set, or added where the program has none. */
  | { op: "count"; name: string; count: number }
  /** The print's filament material in `# [Print]`, set or added where the program has none. */
  | { op: "material"; material: string }
  /** The whole program written over whatever is there: a test seeding a document. */
  | { op: "source"; code: string };

/**
 * Document payload assembled in `src/document/view.ts` (`viewOf`) and read by
 * the workbench, extended by `CadView` (`src/cad/shared.ts`). `build` names the
 * last successful build on screen (absent when none).
 */
export interface DocumentView {
  /**
   * Which write of the document this is (document/events.ts announce):
   * different at every write, higher than the one before it, and kept with
   * the document, so it goes on rising in the next process that holds it.
   * The change event carries it too.
   */
  rev: number;
  /** The build on screen: the program, its files and the parts it was built against (BuildReport.build), hashed. */
  build?: string;
  /** The project as it stands, unbuilt work included (session.ts standingOf), hashed: what Files lists and shows is read again only when it moves. */
  project: string;
  /** The program, its language's main file (main.py). */
  code: string;
  /** The program as the panel shows it. */
  panel: Panel;
  /** The latest render attempt, which may have failed. */
  report: BuildReport | null;
  /** When the latest attempt failed: the report of the build still on screen. */
  built?: BuildReport;
  history: HistoryEntry[];
  /** The document's name, once the model has given it one. */
  title?: string;
  /** Which version a reset goes back to; the values are in `panel`. */
  baseline?: Omit<Baseline, "code">;
  /** The example the document was opened from. */
  example?: string;
  /** Unfinished work an agent turn left in the workspace, unbuilt. */
  draft?: Pick<Draft, "at" | "turn">;
  /** A check's own work on this shape of the program is running (check.ts `checking`: the parameter sweep's); its verdict comes in `panel` and `checks`. */
  checking?: boolean;
  /** What the checks say about the build on screen, as the status bar lists them: its kind's, then each check's (engine/checks/check.ts `items`). */
  checks: CheckItem[];
  /** The status bar's color: an error while the program does not build, else the worst of `checks`. */
  level: Level;
  /** How many of `checks` are faults or warnings, but for those marked intended: what the status bar counts and Fix sends the agent. */
  problems: number;
  /** The faults marked intended, as kept with the document, whether or not the build on screen has them: what the status bar's report lists to unmark. */
  intended?: Intended[];
  /**
   * Each agent turn that wrote a version after an earlier one: the first it
   * wrote (0-based), and whether the document is back at the version before
   * it. What "Revert this turn" offers, and grays out once it is done.
   */
  turnVersions: Record<string, { first: number; reverted: boolean }>;
  /** Each agent turn that wrote a version: what it was asked and what it answered last, each on a line, and who sent what it was asked where another document did, where its driver kept them (driver.ts `work`). What History's header of the turn says. */
  turnsSaid: Record<string, { asked?: string; answered?: string; from?: Sender[] }>;
  /** What the build on screen is, in one line, in its kind's words ("80 × 40 × 10 mm · 32 cm³ · 1 body"): the status bar's first. */
  line?: string;
  /** What the build on screen echoes by name (Build.values), which the steps of how-to-print.md show (steps.ts). */
  values?: Record<string, Value>;
  /** A project's parts, in the order they were made; on a project, empty until its first. */
  members?: Member[];
  /** The project this part is of, and the part's place in it. */
  partOf?: { id: string; title?: string; member: Member; leadPaused?: true };
  /** Whether a project's lead stays asleep when a part reports (projects.ts `leadPaused`). */
  leadPaused?: true;
}

/**
 * Document payload handed to the MCP App HTML view (`src/ui/cad/mcpapp`,
 * via `src/mcp/appTools.ts` `view_document`/`view_edit`) with header status,
 * panel controls, and CAD stage (`src/cad/mcpapp/stage.ts`).
 */
export interface AppView<Stage = object> {
  document: string;
  title?: string;
  /** How many versions it has: the latest's number. */
  version: number;
  /** Its link in the app. */
  url: string;
  /** The build on screen in one line (DocumentView `line`). */
  line?: string;
  level: Level;
  problems: number;
  /** Why the latest build failed, where it did: the stage shows the last good one. */
  error?: string;
  /** What the view's edit answered, where it was not made: refused, a later value in its place, or not built. */
  said?: string;
  /** Where a file the view sent was kept, where it was. */
  added?: string;
  /** The version the view's edit or file made, by its number, read where it was made: the document may have moved past it by the time it is drawn (`version`). None where it made none. */
  made?: number;
  panel: Pick<Panel, "params" | "groups">;
  /** What the stage draws (CAD's mesh, derived view, or fallback picture). */
  stage: Stage;
}

export type Level = "ok" | "info" | "warn" | "error";

/** One thing the checks say about a build, as the status bar and its report show it. */
export interface CheckItem {
  /** Stable within one summary, for React keys and tests. */
  id: string;
  level: Level;
  title: string;
  /** The longer explanation, shown when the item is opened. */
  detail?: string;
  /** The parameter this is about, so the report can take the user to its control. */
  param?: string;
  /** Where on the part it is, so the report can turn the view to it and mark it. */
  spot?: Spot;
  /** Advice for printing, not a fault of the part: shown apart from the faults. */
  advice?: boolean;
  /** The fault it shows, as a mark of it holds it: what the report's Intended marks. */
  fault?: Fault;
  /** Marked intended (`session.ts` `viewOf`): not counted or sent by Fix. */
  intended?: boolean;
}

/** Maximum document title length and canonical single-line normalization. */
export const TITLE_MAX = 60;
export const titleOf = (said: string): string => said.replace(/\s+/g, " ").trim();

