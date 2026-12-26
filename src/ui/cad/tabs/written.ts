/**
 * What the program says of a tab over the stage: the calls of the helpers
 * that fill it (`build_step`, `trial`, `@study`), read out of its text. The
 * bar compares them with what they were when the tab was last open, and
 * finds the ones an agent is writing in the text of its edits, before
 * anything is built.
 */
export interface Statement {
  /** The helper called. */
  helper: string;
  /** Its first argument where that is a string: a study's name, a step's title. */
  names?: string;
  /** The call, and the function under it where it decorates one, its spacing evened. */
  text: string;
}

/** Past the string that opens at `i`. */
function afterString(code: string, i: number): number {
  const quote = code[i]!;
  const fence = code.startsWith(quote.repeat(3), i) ? quote.repeat(3) : quote;
  for (let at = i + fence.length; at < code.length; at++) {
    if (code[at] === "\\") at++;
    else if (code.startsWith(fence, at)) return at + fence.length;
    else if (fence.length === 1 && code[at] === "\n") return at;
  }
  return code.length;
}

/** Past the bracket that closes the one at `i`, or the text's end where an edit under way has not written it yet. */
function afterCall(code: string, i: number): number {
  let depth = 0;
  for (let at = i; at < code.length; at++) {
    const c = code[at]!;
    if (c === '"' || c === "'") at = afterString(code, at) - 1;
    else if (c === "#") at = (code.indexOf("\n", at) + 1 || code.length + 1) - 1;
    else if ("([{".includes(c)) depth++;
    else if (")]}".includes(c) && --depth === 0) return at + 1;
  }
  return code.length;
}

/** Past the function a decorator ending at `i` is over: the lines after its `def` that are indented under it. */
function afterFunction(code: string, i: number): number {
  const lines = code.slice(i).split("\n");
  const def = lines.findIndex((l) => /^\s*(async\s+)?def\b/.test(l));
  if (def < 0) return i;
  const depth = /^\s*/.exec(lines[def]!)![0].length;
  let last = def;
  for (let n = def + 1; n < lines.length; n++) {
    const line = lines[n]!;
    if (!line.trim()) continue;
    if (/^\s*/.exec(line)![0].length <= depth) break;
    last = n;
  }
  return i + lines.slice(0, last + 1).join("\n").length;
}

/** Every call of `helpers` in `code`, in its order; none where one is only imported, defined or written of in a comment. */
export function statements(code: string, helpers: readonly string[]): Statement[] {
  const found: Statement[] = [];
  const call = new RegExp(String.raw`(?<![\w.])(@?)(${helpers.join("|")})\s*\(`, "g");
  for (let m = call.exec(code); m; m = call.exec(code)) {
    const before = code.slice(code.lastIndexOf("\n", m.index - 1) + 1, m.index);
    if (before.includes("#") || /\bdef\s+$/.test(before)) continue;
    const open = m.index + m[0].length - 1;
    const closed = afterCall(code, open);
    const end = m[1] ? afterFunction(code, closed) : closed;
    const names = /^\(\s*(?:name\s*=\s*)?(["'])((?:(?!\1)[^\\\n]|\\.)*)\1/.exec(code.slice(open, closed))?.[2];
    found.push({ helper: m[2]!, ...(names === undefined ? {} : { names }), text: code.slice(m.index, end).replace(/\s+/g, " ") });
    call.lastIndex = end;
  }
  return found;
}

/** A short mark of what `said` says, the same for the same words: what this browser keeps of a tab it has shown. None where the program says nothing. */
export function markOf(said: readonly Statement[]): string | undefined {
  if (!said.length) return undefined;
  let hash = 0x811c9dc5;
  for (const c of said.map((s) => s.text).join("\n")) hash = Math.imul(hash ^ c.codePointAt(0)!, 0x01000193) >>> 0;
  return hash.toString(36);
}
