import { createInterface } from "node:readline";
import { memo, perProcess } from "@platform/shared/process.ts";
import { type Started, startDirect } from "../../engine/build/direct";
import { type AddedParam, type Param, type Reading, writtenNumber } from "../../engine/params/params";
import type { LinkSetting, ParamValue } from "../../shared/types";
import PARSE_PY from "../../../build123d/parse.py?raw";
import { pythonBootstrap } from "./locate";
import { locatePython } from "./run";

/**
 * Reads and edits Python build123d programs for the parameter panel, parameter
 * sweep, and motions: delegates AST parsing and inactive-parameter analysis to
 * a lightweight persistent stdlib Python process (`build123d/parse.py`), while
 * performing byte-exact edits (`set`, `setRange`, `add`) directly in JS using
 * the UTF-16 code-unit offsets it returns.
 */

const NUMBER = /^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/;
const BRACKETS = /\[((?:"(?:[^"\\]|\\.)*"|[^"\]])*)\]/g;
const ESCAPES: Record<string, string> = { n: "\n", t: "\t", r: "\r" };

interface Side {
  text: string;
  quoted: boolean;
}

function bracketItems(inner: string): Side[][] | null {
  const items: Side[][] = [[]];
  let words: string[] = [];
  let quoted = false;
  const endSide = () => {
    if (!words.length) return false;
    items.at(-1)!.push({ text: words.join(" "), quoted });
    words = [];
    quoted = false;
    return true;
  };
  for (const [, str, mark, word] of inner.matchAll(/"((?:[^"\\]|\\.)*)"|([,:[])|([^\s,:"()[\]]+)/g)) {
    if (mark) {
      if (mark === "[" || !endSide()) return null;
      if (mark === ",") items.push([]);
    } else if (str !== undefined) {
      words.push(str.replace(/\\(.)/g, (_, c: string) => ESCAPES[c] ?? c));
      quoted = true;
    } else words.push(word);
  }
  return endSide() ? items : null;
}

type Annotation = Pick<Param, "range" | "options">;

function fitted(inner: string, value: ParamValue): Annotation | null {
  const items = bracketItems(inner);
  if (!items) return null;
  const [first] = items;
  if (items.length === 1 && first.length <= 3 && first.every((s) => !s.quoted && NUMBER.test(s.text))) {
    const [a, b, c] = first.map((s) => Number(s.text));
    return { range: first.length === 1 ? { min: 0, max: a } : first.length === 2 ? { min: a, max: b } : { min: a, step: b, max: c } };
  }
  if (items.some((sides) => sides.length > 2)) return null;
  // A word beside a number is its unit (`# Length [mm], [40:1:200]`), never a value it could take.
  if (value.kind === "number" && items.some(([v]) => v.quoted || !NUMBER.test(v.text))) return null;
  // A single unlabelled bracketed word on a string parameter (`# text [optional]`) is a prose note, not a dropdown of one choice.
  if (value.kind === "string" && items.length === 1 && items[0].length === 1 && !items[0][0].quoted) return null;
  const as = (s: Side): number | string => (value.kind === "number" ? Number(s.text) : s.text);
  const options = items.map(([v, label]) => ({ value: as(v), label: label?.text ?? String(as(v)) }));
  if ((value.kind === "number" || value.kind === "string") && !options.some((o) => o.value === value.value)) options.unshift({ value: value.value, label: String(value.value) });
  return { options };
}

/** A trailing comment's first bracket that is a range or choices of the value, and the comment's words without it. */
function annotation(comment: string, value: ParamValue): Annotation & { words: string } {
  for (const m of comment.matchAll(BRACKETS)) {
    const found = fitted(m[1], value);
    if (found) return { ...found, words: `${comment.slice(0, m.index)} ${comment.slice(m.index + m[0].length)}`.replace(/^[\s,;]+|[\s,;]+$/g, "") };
  }
  return { words: comment.trim() };
}

/**
 * Whether a trailing comment's words besides its range start with the tag
 * `advanced` (Param `advanced`), and the words without it. Only alone or
 * before a comma: "Advanced mode" over a switch is a heading, not the tag.
 */
function advancedTag(words: string): { advanced: boolean; words: string } {
  const tag = /^advanced(?:$|\s*[,;]\s*)/i.exec(words);
  return tag ? { advanced: true, words: words.slice(tag[0].length) } : { advanced: false, words };
}

const BARE_UNITS = ["count", "number of", "how many", "teeth", "segments", "facets", "ratio", "factor", "scale"];
const ANGLE_PARTS = new Set(["angle", "tilt", "twist", "helix", "helical", "rotation", "rotate", "lean", "incline", "deg"]);

function unitOf(name: string, value: ParamValue, description?: string): string | undefined {
  if (value.kind !== "number" && value.kind !== "vector") return undefined;
  const text = (description ?? "").toLowerCase();
  if (BARE_UNITS.some((w) => new RegExp(`\\b${w}\\b`).test(text))) return undefined;
  if (text.includes("°") || /\b(?:deg|degree|degrees)\b/.test(text)) return "°";
  if (text.includes("%") || /\bpercent\b/.test(text)) return "%";
  if (/\bmm\b/.test(text) || text.includes("millimet")) return "mm";
  if (name.split("_").some((part) => ANGLE_PARTS.has(part))) return "°";
  return undefined;
}

// ------------------------------------------------------------ parse daemon --

const PARSE_BOOTSTRAP = pythonBootstrap("_p", "<parse>");
const PARSE_TIMEOUT = 15_000;

interface ParseDaemon {
  started: Started;
  ready: Promise<void>;
  pending: Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>;
  waiting: number;
  gone: boolean;
}

const daemonSlot = perProcess<{ current: ParseDaemon | null; nextId: number }>("build123d-parse", () => ({ current: null, nextId: 0 }));

function setDaemonRef(d: ParseDaemon): void {
  const stream = d.started.stdout as unknown as { ref?: () => void; unref?: () => void };
  if (d.waiting > 0 || d.pending.size > 0) stream.ref?.();
  else stream.unref?.();
}

function getDaemon(): ParseDaemon {
  if (daemonSlot.current && !daemonSlot.current.gone) return daemonSlot.current;
  const bin = locatePython()?.bin ?? (process.platform === "win32" ? "python" : "python3");
  const started = startDirect(bin, ["-I", "-B", "-X", "utf8", "-c", PARSE_BOOTSTRAP]);
  started.stdin.on("error", () => undefined);
  let readyResolve!: () => void;
  let readyReject!: (e: Error) => void;
  const ready = new Promise<void>((res, rej) => {
    readyResolve = res;
    readyReject = rej;
  });
  let said = "";
  started.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    said = (said + chunk).slice(-2048);
  });
  const d: ParseDaemon = { started, ready, pending: new Map(), waiting: 0, gone: false };
  const lines = createInterface({ input: started.stdout });
  lines.on("line", (line) => {
    let msg: { ready?: boolean; id?: number; result?: unknown; error?: string };
    try {
      msg = JSON.parse(line) as { ready?: boolean; id?: number; result?: unknown; error?: string };
    } catch {
      return;
    }
    if (msg.ready) return readyResolve();
    if (msg.id === undefined) return;
    const p = d.pending.get(msg.id);
    if (!p) return;
    d.pending.delete(msg.id);
    clearTimeout(p.timer);
    queueMicrotask(() => setDaemonRef(d));
    if (msg.error !== undefined) p.reject(new Error(msg.error));
    else p.resolve(msg.result);
  });
  void started.exited.then(() => {
    d.gone = true;
    if (daemonSlot.current === d) daemonSlot.current = null;
    const err = new Error(`Python parser exited${said.trim() ? `: ${said.trim().split("\n").at(-1)}` : ""}`);
    readyReject(err);
    for (const p of d.pending.values()) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    d.pending.clear();
  });
  started.stdin.write(`${JSON.stringify({ code: PARSE_PY })}\n`);
  daemonSlot.current = d;
  return d;
}

async function askParser<T>(payload: Record<string, unknown>, timeoutMs = PARSE_TIMEOUT): Promise<T> {
  const d = getDaemon();
  // Standalone scripts may have no other handles keeping Node alive during startup.
  d.waiting++;
  setDaemonRef(d);
  try {
    await d.ready;
  } finally {
    d.waiting--;
    queueMicrotask(() => setDaemonRef(d));
  }
  const id = ++daemonSlot.nextId;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      d.pending.delete(id);
      d.gone = true;
      if (daemonSlot.current === d) daemonSlot.current = null;
      d.started.end();
      reject(new Error(`Python parser ran past ${timeoutMs / 1000} s and was stopped`));
    }, timeoutMs);
    d.pending.set(id, { resolve: (v) => resolve(v as T), reject, timer });
    setDaemonRef(d);
    d.started.stdin.write(`${JSON.stringify({ ...payload, id })}\n`);
  });
}

// ----------------------------------------------------------------- reading --

interface RawParam {
  name: string;
  valueStart: number;
  valueEnd: number;
  line: number;
  value: ParamValue;
  raw: string;
  description?: string;
  group: string;
  hidden: boolean;
  trailing: string;
  whole?: boolean;
}

interface RawRead {
  broken: boolean;
  params: RawParam[];
  groups: string[];
  derived: Array<{ name: string; expr: string; line: number; reads: string[] }>;
  asserts: string[][];
  /** The sizes it reads from the measuring sheets, `measured("rim-depth")`, by step id, each once where it first does. */
  measured: Array<{ step: string; line: number }>;
  /** The lines that keep a gap between printed pieces with `fit()`. */
  fits: number[];
  /** The other parts of its project it reads at other settings, `part("tray", width=40)`, each setting once: only where the name and every value are written out. */
  linked: Array<{ name: string; params: LinkSetting }>;
  motions: string[];
  /** Where its last top-level import ends, as an offset into it; null where it imports nothing. */
  head: number | null;
  /** Whether its code marks a part bought, `.bought` set to True or "after"; a comment or a string saying so marks nothing. */
  bought: boolean;
  /** The names its code reads anywhere, each once. */
  loaded: string[];
  /** The names it gives `echo(...)` anywhere, at any setting, each once. */
  echoed: string[];
}

const READ_KEPT = 8;
const reads = memo<string, Promise<{ raw: RawRead; reading: Reading }>>({ most: READ_KEPT });
const defaultIdles = memo<string, Promise<readonly string[]>>({ most: READ_KEPT });
/** The parser's word on each reading `readPython` made, kept with it: a check is handed the reading, not its text's parse (`marksBought`, `readsName`). */
const said = new WeakMap<Reading, RawRead>();

function readOf(src: string): Promise<{ raw: RawRead; reading: Reading }> {
  return reads.get(src, () =>
    askParser<RawRead>({ op: "read", src }).then((raw) => {
      const params: Param[] = raw.params.map((rp) => {
        const ann = annotation(rp.trailing, rp.value);
        const { advanced, words } = advancedTag(ann.words);
        const description = rp.description ?? (words || undefined);
        // A unit said after the value counts beside a heading above it (`# Wall` over `wall = 2  # [mm]`).
        const unit = unitOf(rp.name, rp.value, rp.description === undefined ? description : `${description} ${words}`);
        return {
          name: rp.name,
          valueStart: rp.valueStart,
          valueEnd: rp.valueEnd,
          line: rp.line,
          value: rp.value,
          raw: rp.raw,
          ...(description !== undefined ? { description } : {}),
          group: rp.group,
          hidden: rp.hidden,
          ...(ann.range ? { range: ann.range } : {}),
          ...(ann.options ? { options: ann.options } : {}),
          ...(unit ? { unit } : {}),
          ...(rp.whole ? { whole: true } : {}),
          ...(advanced ? { advanced: true as const } : {}),
        };
      });
      const reading: Reading = { src, broken: raw.broken, params, groups: raw.groups, derived: raw.derived, asserts: raw.asserts };
      said.set(reading, raw);
      return { raw, reading };
    }),
  );
}

export const readPython = async (src: string): Promise<Reading> => (await readOf(src)).reading;
export const motionsOf = async (src: string): Promise<string[]> => (await readOf(src)).raw.motions;
export const measuredOf = async (src: string): Promise<RawRead["measured"]> => (await readOf(src)).raw.measured;
export const importsEnd = async (src: string): Promise<number | null> => (await readOf(src)).raw.head;
/** The names a program echoes by name, at whatever setting its code gives them. */
export const echoesOf = async (src: string): Promise<string[]> => (await readOf(src)).raw.echoed;
/** The settings a program reads other parts of its project at, `part("tray", width=40)` (build123d/links.py), as written out. */
export const linkSettingsOf = async (src: string): Promise<RawRead["linked"]> => (await readOf(src)).raw.linked;

/** Whether the program read marks a part bought: `screw.bought = True`, `phone.bought = "after"`, or `screw.label, screw.bought = "screw", True`. */
export const marksBought = (read: Reading): boolean => said.get(read)?.bought ?? false;

/** Whether the program read reads `name` anywhere in its code, a function nothing calls too. */
export const readsName = (read: Reading, name: string): boolean => said.get(read)?.loaded.includes(name) ?? false;

/** Whether the program has a fit to test: a size it reads from the measuring sheets, or a gap it keeps with `fit()`. */
export const readsFit = async (src: string): Promise<boolean> => {
  const { raw } = await readOf(src);
  return raw.measured.length > 0 || raw.fits.length > 0;
};

export function inactivePython(read: Reading): (setting?: Readonly<Record<string, ParamValue>>, only?: readonly string[]) => Promise<Set<string>> {
  if (read.broken) return async () => new Set();
  return async (setting = {}, only) => {
    if (!only && Object.keys(setting).length === 0) return new Set(await defaultIdles.get(read.src, () => askParser<string[]>({ op: "idle", src: read.src, setting: {}, only: null })));
    return new Set(await askParser<string[]>({ op: "idle", src: read.src, setting, only: only ? [...only] : null }));
  };
}

/** Index of the first candidate setting that activates a gated parameter, evaluated in one parser round-trip; -1 if none. */
export async function firstActive(read: Reading, name: string, trials: readonly Readonly<Record<string, ParamValue>>[]): Promise<number> {
  if (read.broken || !trials.length) return -1;
  return askParser<number>({ op: "activate", src: read.src, name, trials });
}

// ----------------------------------------------------------------- editing --

/** Numbers written as the old text had them: a list, a tuple in parentheses, or one without (`card = 86, 54`), which a list would break where the program adds a tuple to it. */
const vector = (values: number[], as = "["): string => {
  const items = values.map(writtenNumber).join(", ");
  const tuple = `${items}${values.length === 1 ? "," : ""}`;
  const opened = as.trimStart()[0];
  return opened === "[" ? `[${items}]` : opened === "(" ? `(${tuple})` : tuple;
};

const pyValue = (v: ParamValue, as?: string, whole?: boolean): string =>
  v.kind === "number" ? writtenNumber(whole ? Math.round(v.value) : v.value) : v.kind === "bool" ? (v.value ? "True" : "False") : v.kind === "string" ? JSON.stringify(v.value) : vector(v.values, as);

export function setPython(src: string, changes: ReadonlyArray<readonly [Param, ParamValue]>): string {
  return [...changes].sort(([a], [b]) => b.valueStart - a.valueStart).reduce((out, [p, v]) => out.slice(0, p.valueStart) + pyValue(v, p.raw, p.whole) + out.slice(p.valueEnd), src);
}

function lineEnd(src: string, at: number): number {
  let eol = src.indexOf("\n", at);
  if (eol < 0) eol = src.length;
  return src[eol - 1] === "\r" ? eol - 1 : eol;
}

const bracketOf = (range: { min: number; step: number; max: number }): string => `[${writtenNumber(range.min)}:${writtenNumber(range.step)}:${writtenNumber(range.max)}]`;

export function setPythonRange(src: string, p: Param, range: { min: number; step: number; max: number }): string {
  const bracket = bracketOf(range);
  const close = /^(?:\s*\))+/.exec(src.slice(p.valueEnd));
  const valueEnd = p.valueEnd + (close ? close[0].length : 0);
  const eol = lineEnd(src, valueEnd);
  const after = /^[ \t]*;[ \t]*(?=[^\s#])/.exec(src.slice(valueEnd, eol));
  if (after) return `${src.slice(0, valueEnd)}  # ${bracket}${src[eol] === "\r" ? "\r\n" : "\n"}${src.slice(valueEnd + after[0].length)}`;
  const rest = src.slice(valueEnd, eol);
  const hash = rest.indexOf("#");
  if (hash < 0) return `${src.slice(0, valueEnd)}${rest.replace(/\s+$/, "")}  # ${bracket}${src.slice(eol)}`;
  const existing = /\[[^\]]*\]/.exec(rest.slice(hash));
  const at = valueEnd + hash;
  if (existing) return src.slice(0, at + existing.index) + bracket + src.slice(at + existing.index + existing[0].length);
  return `${src.slice(0, valueEnd)}${rest.replace(/\s+$/, "")} ${bracket}${src.slice(eol)}`;
}

const paramLine = ({ name, value, range, options, description }: AddedParam): string => {
  const said = [range ? bracketOf(range) : options ? `[${options.join(", ")}]` : "", description ?? ""].filter(Boolean).join(" ");
  return `${name} = ${pyValue(value)}${said ? `  # ${said}` : ""}`;
};

const groupLine = (group: string): string => `# [${group}]`;

export async function addPython(src: string, group: string, added: readonly AddedParam[]): Promise<string> {
  const { raw, reading } = await readOf(src);
  const inGroup = reading.params.filter((p) => p.group.toLowerCase() === group.toLowerCase());
  const have = new Set(inGroup.map((p) => p.name));
  const lines = added.filter(({ name }) => !have.has(name)).map(paramLine);
  if (!lines.length) return src;
  const eol = src.includes("\r\n") ? "\r\n" : "\n";
  const after = (end: number, more: string[]) => {
    const at = lineEnd(src, src.slice(0, end).replace(/\r?\n$/, "").length);
    return src.slice(0, at) + more.map((l) => eol + l).join("") + src.slice(at);
  };
  const last = inGroup.at(-1);
  if (last) return after(last.valueEnd, lines);
  const block = ["", groupLine(group), ...lines];
  const anyLast = reading.params.at(-1);
  if (anyLast) return after(anyLast.valueEnd, block);
  if (raw.head !== null) return after(raw.head, block);
  return [...block.slice(1), "", ""].join(eol) + src;
}
