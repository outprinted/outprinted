import { fmt } from "@platform/shared/fmt.ts";
import type { PanelParam } from "../../shared/types";
import type { Value } from "../../shared/echo";

/**
 * Parser and evaluator for `how-to-print.md` step cards: supports `# Group` /
 * `## Step` headings, `*Parameter*` inline controls, `{value}` interpolation,
 * `<!-- if ... -->` / `<!-- else -->` / `<!-- end -->` conditionals, and
 * `<!-- picture ... -->` directives. Browser-safe.
 */

/** What a plate, from 1, is ticked off as printed by, on the Print tab and in Build it (`Session.ticked`). */
export const plateTick = (plate: number): string => `plate ${plate}`;

/** What the steps can name: each value, and how a `{name}` shows it (a choice's label, a number without float noise). */
export type Scope = Map<string, { value: Value; text: string }>;

/** What the steps can name: the values the build echoes, under each parameter's own value, a choice's by its label. */
export function scopeOf(values: Record<string, Value>, params: Array<Pick<PanelParam, "name" | "value" | "options">>): Scope {
  const scope: Scope = new Map(Object.entries(values).map(([name, v]) => [name, { value: v, text: valueText(v) }]));
  for (const { name, value: v, options } of params) if (v.kind !== "vector") scope.set(name, { value: v.value, text: options?.find((o) => o.value === v.value)?.label ?? valueText(v.value) });
  return scope;
}

/** A value as `{name}` shows it. */
export function valueText(v: Value): string {
  return typeof v === "number" ? fmt(v, 4) : typeof v === "boolean" ? (v ? "yes" : "no") : v;
}

const DIRECTIVE = /^\s*<!--\s*(if\s+(.+?)|else|end)\s*-->\s*$/;
const NAME = /\{([A-Za-z_$][\w$]*)\}/g;
const SINGLE_NAME = /^\{([A-Za-z_$][\w$]*)\}$/;

/** Each line of the steps, whether the passage it is in shows now — every passage where no scope is given — and a line that only says which passages show, with an `if`'s condition. */
function* passages(text: string, scope: Scope | null): Generator<{ line: string; fenced: boolean; shows: boolean; mark?: { condition?: string } }> {
  /** For each open `if`: whether its passage shows, and whether its `else` would. */
  const open: Array<{ shows: boolean; other: boolean }> = [];
  let fenced = false;
  for (const line of text.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    const d = fenced ? null : DIRECTIVE.exec(line);
    const shows = open.every((o) => o.shows);
    if (d?.[2] !== undefined) {
      const holds = scope ? truth(d[2], scope) : undefined;
      yield { line, fenced, shows, mark: { condition: d[2] } };
      open.push({ shows: holds !== false, other: holds !== true });
    } else if (d?.[1] === "else" && open.length) {
      yield { line, fenced, shows, mark: {} };
      open[open.length - 1].shows = open[open.length - 1].other;
    } else if (d?.[1] === "end" && open.length) {
      yield { line, fenced, shows, mark: {} };
      open.pop();
    } else yield { line, fenced, shows };
  }
}

/**
 * The steps as they read now: the passages whose condition does not hold
 * left out, and each `{name}` the scope has replaced by its value's text.
 * Single-token `` `{name}` `` spans interpolate in place (keeping backticks);
 * fenced code blocks and multi-token code spans are left untouched.
 */
export function stepsOf(text: string, scope: Scope): string {
  return [...passages(text, scope)].flatMap(({ line, fenced, shows, mark }) => (mark || !shows ? [] : [fenced ? line : withValues(line, scope)])).join("\n");
}

/**
 * Longest word count a card's body can render to across its `<!-- if -->` / `<!-- else -->`
 * branches, so mutually exclusive passages are not summed together.
 */
export function maxCardWords(body: string): number {
  const stack: Array<{ thenWords: number; elseWords: number; inElse: boolean }> = [{ thenWords: 0, elseWords: 0, inElse: false }];
  const add = (n: number) => {
    const top = stack[stack.length - 1]!;
    if (top.inElse) top.elseWords += n;
    else top.thenWords += n;
  };
  let fenced = false;
  for (const line of body.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    const d = fenced ? null : DIRECTIVE.exec(line);
    if (d?.[2] !== undefined) {
      stack.push({ thenWords: 0, elseWords: 0, inElse: false });
    } else if (d?.[1] === "else" && stack.length > 1) {
      stack[stack.length - 1]!.inElse = true;
    } else if (d?.[1] === "end" && stack.length > 1) {
      const done = stack.pop()!;
      add(Math.max(done.thenWords, done.elseWords));
    } else {
      const stripped = line.replace(/<!--[\s\S]*?-->/g, " ");
      add(stripped.split(/\s+/).filter(Boolean).length);
    }
  }
  while (stack.length > 1) {
    const done = stack.pop()!;
    add(Math.max(done.thenWords, done.elseWords));
  }
  return Math.max(stack[0]!.thenWords, stack[0]!.elseWords);
}

/** A line with its `{name}`s filled in, including single-token `` `{name}` `` spans while leaving multi-token code spans untouched. */
function withValues(line: string, scope: Scope): string {
  const parts = line.split("`");
  return parts
    .map((part, i) => {
      if (i % 2 && i < parts.length - 1) {
        const single = SINGLE_NAME.exec(part);
        return single && scope.has(single[1]) ? scope.get(single[1])!.text : part;
      }
      return part.replace(NAME, (all, name: string) => (scope.has(name) ? escape(scope.get(name)!.text) : all));
    })
    .join("`");
}

/** Text that reads as itself in Markdown. */
const escape = (s: string) => s.replace(/([\\`*_[\]<>#|~])/g, "\\$1");

/**
 * The names the steps read, in `{name}`s (including single-token `` `{name}` ``
 * spans) and conditions, in the order they first come: every passage's, or
 * with a scope those of the passages it shows now, or of those it leaves out.
 */
export function namesRead(text: string, scope?: Scope, out = false): string[] {
  const names = new Set<string>();
  for (const { line, fenced, shows, mark } of passages(text, scope ?? null)) {
    if (fenced || (scope && shows === out)) continue;
    if (mark?.condition !== undefined) {
      for (const t of tokens(mark.condition) ?? []) if (t.kind === "name") names.add(t.name);
    } else {
      const parts = line.split("`");
      for (const [i, part] of parts.entries()) {
        if (i % 2 && i < parts.length - 1) {
          const single = SINGLE_NAME.exec(part);
          if (single) names.add(single[1]);
        } else for (const m of part.matchAll(NAME)) names.add(m[1]);
      }
    }
  }
  return [...names];
}

/**
 * The conditions in the passages that show now that hold neither way though
 * the scope has every name they read: `pull > 5` with pull echoed as the
 * string "4.2 N". The tab shows both sides of such an `if`.
 */
export function undecided(text: string, scope: Scope): Array<{ condition: string; names: string[] }> {
  const out: Array<{ condition: string; names: string[] }> = [];
  for (const { shows, mark } of passages(text, scope)) {
    const condition = mark?.condition;
    if (condition === undefined || !shows) continue;
    const names = (tokens(condition) ?? []).flatMap((t) => (t.kind === "name" ? [t.name] : []));
    if (names.every((n) => scope.has(n)) && truth(condition, scope) === undefined) out.push({ condition, names: [...new Set(names)] });
  }
  return out;
}

/** The sides a picture is seen from. */
const SIDES = ["top", "bottom", "front", "back", "left", "right"] as const;
type Side = (typeof SIDES)[number];

/**
 * What a step's picture line names: the export's pause in a piece
 * (`pause lid part`, or `pause` alone for any pause no other step names),
 * or the part — its bought parts drawn — close up at a point the program
 * echoes (`pin_entry`), from a side (`from left`, else from outside the part
 * towards the point), pulled apart (`apart`, the point moving with its
 * piece); with no point, the whole part.
 */
export type Picture = { pause: string } | { at?: string; from?: Side; apart?: boolean };

export function readPicture(spec: string): Picture | { wrong: string } {
  const words = spec.trim().split(/\s+/).filter(Boolean);
  if (words[0] === "pause") return { pause: words.slice(1).join(" ") };
  const out: { at?: string; from?: Side; apart?: boolean } = {};
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (w === "apart") out.apart = true;
    else if (w === "from") {
      const side = words[++i];
      if (!SIDES.includes(side as Side)) return { wrong: `from takes one of ${SIDES.join(", ")}` };
      out.from = side as Side;
    } else if (out.at === undefined && /^[A-Za-z_$][\w$]*$/.test(w)) out.at = w;
    else return { wrong: `"${w}" is not a point's name, from and a side, or apart` };
  }
  return out;
}

/** The piece a card's picture is the pause in — "" for any — or null when its picture is no pause. */
export function pausePicture(card: Card): string | null {
  const p = card.picture === undefined ? null : readPicture(card.picture);
  return p && "pause" in p ? p.pause : null;
}

/** A piece's name as words, to match a pause's picture with the piece the export names: `lid_part`, "Lid part" and "lid part" are one. */
export const pieceWords = (name: string) => name.replace(/[_\s]+/g, " ").trim().toLowerCase();

/**
 * Which step words each pause, by the pieces it pauses in, in the plates'
 * order: the first step whose picture is a pause in one of them, or, for a
 * pause no step names, the first step whose picture is `pause` alone. A
 * step words every pause in its piece; one that words none stays a step of
 * its own.
 */
export function pauseWords<P extends { pieces: string[] }>(pauses: P[], cards: Card[]): { words: Array<Card | undefined>; rest: Card[] } {
  const piece = (c: Card) => {
    const p = pausePicture(c);
    return p === null ? null : pieceWords(p);
  };
  const named = (p: P) => cards.find((c) => { const w = piece(c); return !!w && p.pieces.some((n) => pieceWords(n) === w); });
  const words = pauses.map((p) => named(p) ?? cards.find((c) => piece(c) === ""));
  return { words, rest: cards.filter((c) => !words.includes(c)) };
}

/** One step as its card shows it. */
export interface Card {
  /** Its heading, as the step reads now. */
  title: string;
  /** The words under it, as Markdown, without its picture's line. */
  body: string;
  /** What its picture's line names, after `picture` (readPicture reads it); absent when it names none. */
  picture?: string;
}

/** Steps under one `# heading`, which the Print tab shows under its title with how many of them are done. */
export interface Group {
  /** Its heading, as it reads now. */
  title: string;
  /** What comes between its heading and its first step, shown under the title as written. */
  intro: string;
  cards: Card[];
}

/** The group the Print tab puts the plates and their pauses in. */
const PRINT = "Print";

const GROUP = /^#\s+(.*?)(?:\s+#+)?\s*$/;
const STEP = /^##\s+(.*?)(?:\s+#+)?\s*$/;
const PICTURE = /^\s*<!--\s*picture\b\s*(.*?)\s*-->\s*$/;

/**
 * The steps as cards in their groups, from the text as it reads now
 * (stepsOf): each `## heading` and what follows it up to the next, in the
 * group of the `# heading` above it. The first group is always Print, the
 * one the Print tab puts the plates and their pauses in: the steps under
 * `# Print`, and any written before the first `# heading`. The others
 * follow in the order first written; a heading written again, in any case,
 * goes on with its group. A step's first picture line is its picture;
 * nothing in a fence is a heading or a picture.
 */
export function cardsOf(text: string): Group[] {
  type Open = { title: string; intro: string[]; cards: Array<{ title: string; lines: string[]; picture?: string }> };
  const groups: Open[] = [{ title: PRINT, intro: [], cards: [] }];
  let group = groups[0];
  /** The step being read; none between a group's heading and its first step, its intro. */
  let card: Open["cards"][number] | undefined;
  let fenced = false;
  for (const line of text.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    const heading = fenced ? null : GROUP.exec(line);
    const step = fenced ? null : STEP.exec(line);
    const picture = fenced ? null : PICTURE.exec(line);
    if (heading) {
      const title = heading[1];
      group = groups.find((g) => g.title.toLowerCase() === title.toLowerCase()) ?? groups[groups.push({ title, intro: [], cards: [] }) - 1];
      card = undefined;
    } else if (step) group.cards.push((card = { title: step[1], lines: [] }));
    else if (picture) {
      if (card) card.picture ??= picture[1];
    } else (card?.lines ?? group.intro).push(line);
  }
  return groups.map((g) => ({
    title: g.title,
    intro: g.intro.join("\n").trim(),
    cards: g.cards.map(({ title, lines, picture }) => ({ title, body: lines.join("\n").trim(), ...(picture !== undefined ? { picture } : {}) })),
  }));
}

/** Every picture line of the text as written, every passage's, with the step it is in, and `off` where the scope leaves its passage out now: what the build report checks. */
export function picturesNamed(text: string, scope?: Scope): Array<{ step?: string; spec: string; off?: true }> {
  const out: Array<{ step?: string; spec: string; off?: true }> = [];
  /** The step last headed in a passage that shows, and in any. */
  let shown: string | undefined;
  let any: string | undefined;
  for (const { line, fenced, shows } of passages(text, scope ?? null)) {
    if (fenced) continue;
    const heading = STEP.exec(line);
    const picture = PICTURE.exec(line);
    if (heading) {
      any = heading[1];
      if (shows) shown = any;
    } else if (picture) {
      const step = shows ? shown : any;
      out.push({ ...(step !== undefined ? { step } : {}), spec: picture[1], ...(shows ? {} : { off: true as const }) });
    }
  }
  return out;
}

type Token = { kind: "name"; name: string } | { kind: "value"; value: Value } | { kind: "op"; op: string };

/** The words a condition reads as values or operators, Python's, never as names. */
const WORDS = new Map<string, Token>([
  ["True", { kind: "value", value: true }],
  ["False", { kind: "value", value: false }],
  ["and", { kind: "op", op: "and" }],
  ["or", { kind: "op", op: "or" }],
  ["not", { kind: "op", op: "not" }],
  ["in", { kind: "op", op: "in" }],
]);

function tokens(src: string): Token[] | null {
  const out: Token[] = [];
  const re = /\s*(?:([A-Za-z_$][\w$]*)|(\d+(?:\.\d*)?(?:e[+-]?\d+)?|\.\d+)|"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|(==|!=|<=|>=|[<>()+\-*/,[\]]))/y;
  let m: RegExpExecArray | null;
  while (re.lastIndex < src.length && (m = re.exec(src))) {
    const quoted = m[3] ?? m[4];
    if (m[1]) out.push(WORDS.get(m[1]) ?? { kind: "name", name: m[1] });
    else if (m[2]) out.push({ kind: "value", value: Number(m[2]) });
    else if (quoted !== undefined) out.push({ kind: "value", value: quoted.replace(/\\(.)/g, "$1") });
    else out.push({ kind: "op", op: m[5] });
  }
  return src.slice(re.lastIndex).trim() ? null : out;
}

/** Whether a condition holds, or undefined when it names what the scope has not or does not read as one. */
function truth(src: string, scope: Scope): boolean | undefined {
  const ts = tokens(src);
  if (!ts?.length) return undefined;
  let i = 0;
  const unknown = Symbol();
  type ListValue = Value[];
  type V = Value | ListValue | typeof unknown;
  const peek = (ahead = 0) => (ts[i + ahead]?.kind === "op" ? (ts[i + ahead] as { op: string }).op : null);
  const truthy = (v: Value | ListValue) => (Array.isArray(v) ? v.length > 0 : v !== false && v !== 0 && v !== "");
  const or = (): V => {
    let l = and();
    while (peek() === "or") {
      i++;
      const r = and();
      l = l === unknown || r === unknown ? unknown : truthy(l) || truthy(r);
    }
    return l;
  };
  const and = (): V => {
    let l = not();
    while (peek() === "and") {
      i++;
      const r = not();
      l = l === unknown || r === unknown ? unknown : truthy(l) && truthy(r);
    }
    return l;
  };
  const not = (): V => {
    if (peek() === "not") {
      i++;
      const v = not();
      return v === unknown ? unknown : !truthy(v);
    }
    return compare();
  };
  const compare = (): V => {
    let left = add();
    const isCmp = () => {
      const op = peek();
      if (op && ["==", "!=", "<", "<=", ">", ">=", "in"].includes(op)) return op;
      if (op === "not" && peek(1) === "in") return "not in";
      return null;
    };
    let op = isCmp();
    if (!op) return left;
    let ok = true;
    while (op) {
      i += op === "not in" ? 2 : 1;
      const right = add();
      if (left === unknown || right === unknown) return unknown;
      let step: boolean;
      if (op === "in" || op === "not in") {
        if (Array.isArray(right)) step = right.includes(left as Value);
        else if (typeof left === "string" && typeof right === "string") step = right.includes(left);
        else return unknown;
        if (op === "not in") step = !step;
      } else if (op === "==") {
        step = left === right;
      } else if (op === "!=") {
        step = left !== right;
      } else {
        if (Array.isArray(left) || Array.isArray(right) || typeof left !== typeof right || typeof left === "boolean") return unknown;
        step = op === "<" ? left < right : op === "<=" ? left <= right : op === ">" ? left > right : left >= right;
      }
      ok = ok && step;
      left = right;
      op = isCmp();
    }
    return ok;
  };
  const add = (): V => {
    let l = mul();
    while (peek() === "+" || peek() === "-") {
      const op = peek()!;
      i++;
      const r = mul();
      if (l === unknown || r === unknown || typeof l !== "number" || typeof r !== "number") return unknown;
      l = op === "+" ? l + r : l - r;
    }
    return l;
  };
  const mul = (): V => {
    let l = unary();
    while (peek() === "*" || peek() === "/") {
      const op = peek()!;
      i++;
      const r = unary();
      if (l === unknown || r === unknown || typeof l !== "number" || typeof r !== "number") return unknown;
      if (op === "/" && r === 0) return unknown;
      l = op === "*" ? l * r : l / r;
    }
    return l;
  };
  const unary = (): V => {
    if (peek() === "-" || peek() === "+") {
      const op = peek()!;
      i++;
      const v = unary();
      if (v === unknown || typeof v !== "number") return unknown;
      return op === "-" ? -v : v;
    }
    return primary();
  };
  const primary = (): V => {
    const t = ts[i++];
    if (!t) return unknown;
    if (t.kind === "value") return t.value;
    if (t.kind === "name") return scope.get(t.name)?.value ?? unknown;
    if (t.op === "(") {
      const v = or();
      if (peek() !== ")") return unknown;
      i++;
      return v;
    }
    if (t.op === "[") {
      const list: Value[] = [];
      if (peek() !== "]") {
        for (;;) {
          const item = or();
          if (item === unknown || Array.isArray(item)) return unknown;
          list.push(item);
          if (peek() === ",") i++;
          else break;
        }
      }
      if (peek() !== "]") return unknown;
      i++;
      return list;
    }
    return unknown;
  };
  const v = or();
  return i === ts.length && v !== unknown ? truthy(v) : undefined;
}
