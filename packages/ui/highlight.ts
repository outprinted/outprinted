/**
 * Zero-dependency syntax highlighting for Python, JSON, and Bash in GitHub
 * Dark Default colors. Synchronous from the first render so code blocks and
 * inline diffs never flash plain text while waiting on grammar chunks.
 */

const LANGS: Record<string, "python" | "json" | "bash"> = {
  python: "python",
  py: "python",
  json: "json",
  jsonc: "json",
  sh: "bash",
  bash: "bash",
  shell: "bash",
  zsh: "bash",
  console: "bash",
};

/** GitHub Dark Default token palette. */
const COLOR = {
  comment: "#8b949e",
  keyword: "#ff7b72",
  string: "#a5d6ff",
  constant: "#79c0ff",
  entity: "#d2a8ff",
  property: "#7ee787",
  variable: "#ffa657",
} as const;

/** Fallback language for untagged code fences, empty (plain text) unless an app sets one (`setDefaultLanguage`). */
let untagged = "";

/** Set the language used for untagged code fences (e.g. `"python"` for an app whose programs are Python). */
export function setDefaultLanguage(lang: string): void {
  untagged = lang;
}

/** Language used for untagged code fences, or `""` for plain text. */
export const defaultLanguage = (): string => untagged;

/** The grammar name for a fence's language tag, or undefined if we have none. */
export function language(tag: string | undefined): string | undefined {
  return tag ? LANGS[tag.toLowerCase()] : undefined;
}

/** Code as plain HTML: used for tags with no grammar and uncolored spans. */
export function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

const span = (color: string, text: string) => `<span style="color:${color}">${escapeHtml(text)}</span>`;

const PY_KEYWORDS = new Set([
  "and", "as", "assert", "async", "await", "break", "case", "class", "continue", "def", "del", "elif", "else",
  "except", "finally", "for", "from", "global", "if", "import", "in", "is", "lambda", "match", "nonlocal",
  "not", "or", "pass", "raise", "return", "try", "while", "with", "yield",
]);

const PY_CONSTANTS = new Set(["True", "False", "None", "Ellipsis", "NotImplemented"]);

const PY_BUILTINS = new Set([
  "abs", "all", "any", "bool", "bytes", "dict", "enumerate", "filter", "float", "int", "isinstance", "len",
  "list", "map", "max", "min", "open", "print", "range", "reversed", "round", "set", "sorted", "str", "sum",
  "super", "tuple", "type", "zip",
]);

const PY_TOKEN =
  /#[^\n]*|(?:[rRbBuUfF]{1,2})?(?:"""[\s\S]*?(?:"""|$)|'''[\s\S]*?(?:'''|$)|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')|@[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*|\b(?:0[xX][0-9a-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|\d[\d_]*(?:\.[\d_]*)?(?:[eE][+-]?\d+)?|\.\d[\d_]*(?:[eE][+-]?\d+)?)\b|\b[A-Za-z_]\w*\b/g;

function highlightPython(code: string): string {
  let out = "";
  let at = 0;
  let afterDefOrClass = false;
  for (const m of code.matchAll(PY_TOKEN)) {
    const start = m.index!;
    if (start > at) {
      const gap = code.slice(at, start);
      if (gap.trim()) afterDefOrClass = false;
      out += escapeHtml(gap);
    }
    const tok = m[0];
    const next = code[start + tok.length];
    if (tok[0] === "#") {
      out += span(COLOR.comment, tok);
      afterDefOrClass = false;
    } else if (tok[0] === "@") {
      out += span(COLOR.entity, tok);
      afterDefOrClass = false;
    } else if (/^(?:[rRbBuUfF]{0,2})["']/.test(tok)) {
      out += span(COLOR.string, tok);
      afterDefOrClass = false;
    } else if (/^[0-9.]/.test(tok)) {
      out += span(COLOR.constant, tok);
      afterDefOrClass = false;
    } else if (afterDefOrClass) {
      out += span(COLOR.entity, tok);
      afterDefOrClass = false;
    } else if (PY_KEYWORDS.has(tok)) {
      out += span(COLOR.keyword, tok);
      afterDefOrClass = tok === "def" || tok === "class";
    } else if (PY_CONSTANTS.has(tok)) {
      out += span(COLOR.constant, tok);
    } else if (next === "(" || PY_BUILTINS.has(tok) || /^[A-Z][A-Za-z0-9_]*[a-z][A-Za-z0-9_]*$/.test(tok)) {
      out += span(COLOR.entity, tok);
    } else {
      out += escapeHtml(tok);
    }
    at = start + tok.length;
  }
  if (at < code.length) out += escapeHtml(code.slice(at));
  return out;
}

const JSON_TOKEN = /\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\.|[^"\\\n])*"|-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b|\b(?:true|false|null)\b/g;

function highlightJson(code: string): string {
  let out = "";
  let at = 0;
  for (const m of code.matchAll(JSON_TOKEN)) {
    const start = m.index!;
    if (start > at) out += escapeHtml(code.slice(at, start));
    const tok = m[0];
    if (tok[0] === "/") {
      out += span(COLOR.comment, tok);
    } else if (tok[0] === '"') {
      const rest = code.slice(start + tok.length);
      out += span(/^\s*:/.test(rest) ? COLOR.property : COLOR.string, tok);
    } else {
      out += span(COLOR.constant, tok);
    }
    at = start + tok.length;
  }
  if (at < code.length) out += escapeHtml(code.slice(at));
  return out;
}

const BASH_KEYWORDS = new Set([
  "case", "do", "done", "elif", "else", "esac", "exec", "exit", "export", "fi", "for", "function", "if", "in",
  "local", "readonly", "return", "set", "then", "unset", "until", "while",
]);

const BASH_TOKEN =
  /#[^\n]*|"(?:\\.|[^"\\])*"|'[^']*'|\$(?:\{[^}\n]*\}|[A-Za-z_]\w*|[0-9@#?$!*-])|&&|\|\||[|;\n]|--?[A-Za-z0-9][\w-]*|\b[A-Za-z_]\w*(?==)|[A-Za-z0-9_./:~+-]+/g;

function highlightBash(code: string): string {
  let out = "";
  let at = 0;
  let cmdPos = true;
  for (const m of code.matchAll(BASH_TOKEN)) {
    const start = m.index!;
    if (start > at) out += escapeHtml(code.slice(at, start));
    const tok = m[0];
    if (tok[0] === "#") {
      out += span(COLOR.comment, tok);
    } else if (tok === "\n" || tok === ";" || tok === "|" || tok === "&&" || tok === "||") {
      out += escapeHtml(tok);
      cmdPos = true;
    } else if (tok[0] === '"' || tok[0] === "'") {
      out += span(COLOR.string, tok);
      cmdPos = false;
    } else if (tok[0] === "$") {
      out += span(COLOR.variable, tok);
      cmdPos = false;
    } else if (code[start + tok.length] === "=" && /^[A-Za-z_]\w*$/.test(tok)) {
      out += span(COLOR.variable, tok);
    } else if (BASH_KEYWORDS.has(tok)) {
      out += span(COLOR.keyword, tok);
      cmdPos = tok === "then" || tok === "do" || tok === "else" || tok === "elif";
    } else if (tok.startsWith("-")) {
      out += span(COLOR.constant, tok);
      cmdPos = false;
    } else if (cmdPos) {
      out += span(COLOR.entity, tok);
      cmdPos = false;
    } else if (/^\d+(?:\.\d+)?$/.test(tok)) {
      out += span(COLOR.constant, tok);
    } else {
      out += escapeHtml(tok);
    }
    at = start + tok.length;
  }
  if (at < code.length) out += escapeHtml(code.slice(at));
  return out;
}

/** The highlighted lines of `code` as HTML, without a <pre><code> wrapper so the caller keeps its own layout. */
export function highlight(code: string, lang: string): string {
  const grammar = LANGS[lang.toLowerCase()];
  if (grammar === "python") return highlightPython(code);
  if (grammar === "json") return highlightJson(code);
  if (grammar === "bash") return highlightBash(code);
  return escapeHtml(code);
}
