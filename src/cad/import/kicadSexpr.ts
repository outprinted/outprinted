/**
 * KiCad's S-expressions (`.kicad_pcb`) read into nested lists, iteratively and
 * within bounds of nesting and tokens, skipping the board's routing and text
 * at its top level, and the readers of the nodes the import takes.
 */

export type KicadExpr = string | KicadExpr[];
export type P2 = readonly [number, number];

const MAX_DEPTH = 128;
const MAX_TOKENS = 2_000_000;
const SKIP_TOP_FORMS = new Set(["zone", "segment", "via", "gr_text", "gr_text_box", "gr_dimension"]);

/** Parse a KiCad S-expression buffer iteratively with bounded nesting and token count. */
export function parseSexpr(text: string): KicadExpr[] | { error: string } {
  const src = text.startsWith("\uFEFF") ? text.slice(1) : text;
  const stack: KicadExpr[][] = [];
  let root: KicadExpr[] | undefined;
  let tokens = 0;
  let i = 0;
  const len = src.length;

  const pushAtom = (value: string): string | undefined => {
    if (++tokens > MAX_TOKENS) return "KiCad PCB file exceeds token limit";
    const top = stack[stack.length - 1];
    if (!top) return "unexpected content outside top-level form";
    top.push(value);
    return undefined;
  };

  while (i < len) {
    const ch = src[i]!;
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      i++;
      continue;
    }
    if (ch === ";") {
      while (i < len && src[i] !== "\n") i++;
      continue;
    }
    if (ch === "(") {
      // Skip non-mechanical top-level forms before counting tokens so dense routed boards stay fast.
      if (stack.length === 1) {
        let j = i + 1;
        while (j < len && (src[j] === " " || src[j] === "\t" || src[j] === "\r" || src[j] === "\n")) j++;
        const headStart = j;
        while (j < len) {
          const c = src[j]!;
          if (c === " " || c === "\t" || c === "\r" || c === "\n" || c === "(" || c === ")" || c === '"' || c === ";") break;
          j++;
        }
        if (SKIP_TOP_FORMS.has(src.slice(headStart, j))) {
          let depth = 1;
          i = j;
          while (i < len && depth > 0) {
            const c = src[i]!;
            if (c === ";") {
              while (i < len && src[i] !== "\n") i++;
            } else if (c === '"') {
              i++;
              let closed = false;
              while (i < len) {
                const sc = src[i]!;
                if (sc === '"') {
                  i++;
                  closed = true;
                  break;
                }
                if (sc === "\\") {
                  i += 2;
                  if (i > len) return { error: "unterminated string escape in KiCad PCB file" };
                } else {
                  i++;
                }
              }
              if (!closed) return { error: "unterminated string literal in KiCad PCB file" };
            } else if (c === "(") {
              depth++;
              if (stack.length + depth > MAX_DEPTH) return { error: "KiCad PCB file exceeds nesting depth limit" };
              i++;
            } else if (c === ")") {
              depth--;
              i++;
            } else {
              i++;
            }
          }
          if (depth > 0) return { error: "unclosed '(' in KiCad PCB file" };
          continue;
        }
      }
      if (++tokens > MAX_TOKENS) return { error: "KiCad PCB file exceeds token limit" };
      if (stack.length >= MAX_DEPTH) return { error: "KiCad PCB file exceeds nesting depth limit" };
      const list: KicadExpr[] = [];
      if (stack.length > 0) stack[stack.length - 1]!.push(list);
      else if (root) return { error: "multiple top-level expressions in KiCad PCB file" };
      stack.push(list);
      i++;
      continue;
    }
    if (ch === ")") {
      const done = stack.pop();
      if (!done) return { error: "unexpected ')' in KiCad PCB file" };
      if (stack.length === 0) root = done;
      i++;
      continue;
    }
    if (ch === '"') {
      i++;
      let out = "";
      let closed = false;
      while (i < len) {
        const c = src[i]!;
        if (c === '"') {
          i++;
          closed = true;
          break;
        }
        if (c === "\\") {
          i++;
          if (i >= len) return { error: "unterminated string escape in KiCad PCB file" };
          const esc = src[i]!;
          i++;
          out += esc === "n" ? "\n" : esc === "r" ? "\r" : esc === "t" ? "\t" : esc;
        } else {
          out += c;
          i++;
        }
      }
      if (!closed) return { error: "unterminated string literal in KiCad PCB file" };
      const err = pushAtom(out);
      if (err) return { error: err };
      continue;
    }
    const start = i;
    while (i < len) {
      const c = src[i]!;
      if (c === " " || c === "\t" || c === "\r" || c === "\n" || c === "(" || c === ")" || c === '"' || c === ";") break;
      i++;
    }
    const err = pushAtom(src.slice(start, i));
    if (err) return { error: err };
  }

  if (stack.length > 0) return { error: "unclosed '(' in KiCad PCB file" };
  if (!root || root[0] !== "kicad_pcb") return { error: "not a valid KiCad PCB file (missing kicad_pcb header)" };
  return root;
}

export const isList = (e: KicadExpr | undefined): e is KicadExpr[] => Array.isArray(e);
export const atom = (e: KicadExpr | undefined): string | undefined => (typeof e === "string" ? e : undefined);
export const num = (e: KicadExpr | undefined): number | undefined => {
  if (typeof e !== "string") return undefined;
  const v = Number(e);
  return Number.isFinite(v) ? v : undefined;
};
export const child = (list: KicadExpr[], head: string): KicadExpr[] | undefined => {
  for (let i = 1; i < list.length; i++) {
    const item = list[i];
    if (isList(item) && item[0] === head) return item;
  }
  return undefined;
};
export const children = (list: KicadExpr[], head: string): KicadExpr[][] => {
  const out: KicadExpr[][] = [];
  for (let i = 1; i < list.length; i++) {
    const item = list[i];
    if (isList(item) && item[0] === head) out.push(item);
  }
  return out;
};

export function readXy(node: KicadExpr[] | undefined): P2 | undefined {
  if (!node) return undefined;
  const x = num(node[1]);
  const y = num(node[2]);
  return x !== undefined && y !== undefined ? [x, y] : undefined;
}

export function readXyz(node: KicadExpr[] | undefined): readonly [number, number, number] | undefined {
  if (!node) return undefined;
  const x = num(node[1]);
  const y = num(node[2]);
  const z = num(node[3]);
  return x !== undefined && y !== undefined && z !== undefined ? [x, y, z] : undefined;
}

export function readAt(node: KicadExpr[] | undefined): { x: number; y: number; angle?: number } | undefined {
  if (!node) return undefined;
  const x = num(node[1]);
  const y = num(node[2]);
  if (x === undefined || y === undefined) return undefined;
  const angle = num(node[3]);
  return angle === undefined ? { x, y } : { x, y, angle };
}

export function hasLayer(node: KicadExpr[], name: string): boolean {
  const l = child(node, "layer");
  if (l && l.slice(1).some((x) => atom(x) === name)) return true;
  const ls = child(node, "layers");
  return !!ls && ls.slice(1).some((x) => atom(x) === name);
}
