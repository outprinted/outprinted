import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join } from "node:path/posix";

/** The repository's own files, and their code apart from their comments, for the tests that hold a rule across it. */

export const ROOT = join(import.meta.dirname.replaceAll("\\", "/"), "..", "..");

const listed = (paths: string[]): string[] =>
  execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard", ...paths], { cwd: ROOT, encoding: "utf8" })
    .split("\0")
    .filter((f) => f && existsSync(join(ROOT, f)) && statSync(join(ROOT, f)).isFile());

/** The folders of the checkout that are workspaces of their own, held to their own checks. */
const APART = listed(["*/pnpm-workspace.yaml"]).map((f) => `${dirname(f)}/`);

/** Every file of the repository git sees, tracked or new, under these paths. */
export const repoFiles = (...paths: string[]): string[] => listed(paths).filter((f) => !APART.some((dir) => f.startsWith(dir)));

/** A file's text, or none for one that holds no text: a picture, a model or a font. */
export function textOf(f: string): string | undefined {
  const bytes = readFileSync(join(ROOT, f));
  return bytes.includes(0) ? undefined : bytes.toString("utf8");
}

/** A string or template, kept, and a comment of the languages that write theirs as C does (TypeScript, C++, JSON with comments, CSS). */
const C_LIKE = /("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`)|\/\/[^\n]*|\/\*[\s\S]*?\*\//g;
const C_LIKE_FILES = new Set([".ts", ".tsx", ".js", ".mjs", ".cjs", ".cpp", ".hpp", ".h", ".c", ".cc", ".json", ".jsonc", ".css"]);

/** A comment from a `#` at a line's start or after a space to its end, of the files that write theirs so (shell, YAML, CMake, locks and pins). */
const HASHED = /(^|\s)#(?!!).*$/gm;
const HASHED_FILES = new Set([".sh", ".py", ".yml", ".yaml", ".toml", ".tf", ".pin", ".lock", ".cmake", ".conf", ".example", ".gitignore", ".npmrc"]);
const HASHED_NAMES = new Set(["CMakeLists.txt", "Dockerfile", ".gitignore", ".npmrc"]);

const hashed = (f: string) => HASHED_NAMES.has(f.split("/").pop()!) || HASHED_FILES.has(extname(f));
const cLike = (f: string) => C_LIKE_FILES.has(extname(f));

/** A file's code, its comments dropped where its language writes them in a way read here; a file of another kind is all code. */
export function codeOf(f: string, text: string): string {
  if (hashed(f)) return text.replace(HASHED, "$1");
  if (cLike(f)) return text.replace(C_LIKE, (_, kept: string | undefined) => kept ?? " ");
  if (extname(f) === ".sql") return text.replace(/--.*$/gm, "");
  return text;
}

/** A file's comments, each with the line it starts on; none for a language not read here. */
export function commentsOf(f: string, text: string): Array<{ line: number; text: string }> {
  const found = hashed(f) ? [...text.matchAll(HASHED)] : cLike(f) ? [...text.matchAll(C_LIKE)].filter((m) => m[1] === undefined) : [];
  return found.map((m) => ({ line: text.slice(0, m.index).split("\n").length + (m[0].startsWith("\n") ? 1 : 0), text: m[0] }));
}

/** How many paragraphs of prose the comment a file opens with has, after a shebang. A usage or protocol block (every line indented, or an item of a list) is none, and parts the prose in two. */
export function headerParagraphs(f: string, text: string): number {
  const body = text.replace(/^#!.*\n/, "");
  const opening = hashed(f) ? /^(?:#.*\n)+/.exec(body) : cLike(f) ? /^\s*(?:\/\*[\s\S]*?\*\/|(?:\s*\/\/.*\n)+)/.exec(body) : null;
  const paragraphs = (opening?.[0] ?? "")
    .split("\n")
    .map((l) => l.replace(/^\s*(?:\/\*+|\*\/|\*|\/\/+|#) ?/, "").replace(/\*\/\s*$/, "").trimEnd())
    .join("\n")
    .split(/\n{2,}/)
    .filter((p) => p.trim());
  const prose = paragraphs.filter((p) => p.split("\n").some((l) => l && !/^(?:\s{2,}|[-*] |\d+\. )/.test(l)));
  return prose.length < paragraphs.length ? Math.max(1, prose.length - 1) : prose.length;
}
