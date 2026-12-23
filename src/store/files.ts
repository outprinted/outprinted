import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
// .env is loaded before LIMITS reads it.
import "../shared/env";
import { size } from "@platform/shared/fmt.ts";

/**
 * Project directory capture, materialization, and validation.
 * A saved version is `{ code, filesId }`: `code` is `main.py` and `filesId` is
 * the content-addressed manifest of supporting files beside it. One validator
 * guards every boundary so escaping paths, symlinks, `.git` paths, and
 * oversized projects are consistently rejected.
 */

// Code points HFS+ ignores when matching `.git`, plus NTFS `.git.` / `git~1` aliases.
const HFS_IGNORED = /[‌-‏‪-‮⁪-⁯﻿]/g;
function isDotGit(name: string): boolean {
  if (name.replace(HFS_IGNORED, "").toLowerCase() === ".git") return true;
  const m = /^(?:\.git|git~1)(.*)$/i.exec(name);
  return !!m && /^[. ]*(?:[:\\].*)?$/.test(m[1]);
}

/** Path → bytes, the main file excluded. */
export type Files = Map<string, Uint8Array>;

/** The limits on a saved project; a project past them is refused with the figures. */
const LIMITS = {
  bytes: Number(process.env.APP_MAX_PROJECT_MB ?? 128) * 1024 * 1024,
  files: 20_000,
};

/**
 * What a draft may hold that a saved project does not: environments, package
 * caches, version control, render output, raw chat video attachments (.attachments),
 * and the commands' $HOME (.home). They are never saved with project files
 * or counted against project size limits.
 */
export const EXCLUDED_DIRS: ReadonlySet<string> = new Set([".git", "node_modules", ".venv", "venv", "__pycache__", ".cache", ".npm", ".pnpm-store", ".mypy_cache", ".pytest_cache", ".ruff_cache", ".cad-render", ".home", ".tmp", ".attachments"]);
/** Compiled Python, left out wherever it lies. */
const EXCLUDED_SUFFIX = ".pyc";

export class ProjectError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProjectError";
  }
}

/** A relative path inside the project, or the reason it is not one. None may hold a control character. */
export function pathProblem(path: string): string | undefined {
  if (typeof path !== "string" || !path) return "an empty path";
  if (path.length > 1024) return `a path longer than 1024 characters (${path.slice(0, 60)}…)`;
  if (/[\u0000-\u001f\u007f]/.test(path)) return `a path with a control character (${JSON.stringify(path)})`;
  if (path.startsWith("/") || /^[A-Za-z]:/.test(path) || path.includes("\\")) return `an absolute or Windows path (${path})`;
  const parts = path.split("/");
  if (parts.some((s) => s === "" || s === "." || s === "..")) return `a path that is not plainly inside the project (${path})`;
  // A disk's names are 255 bytes at most (NAME_MAX), however few characters they spell: a longer one was a server error naming the folder it was written in.
  // UTF-8 is at most 3 bytes per UTF-16 code unit (85 * 3 = 255), so shorter segments cannot exceed 255 bytes.
  const long = parts.find((s) => s.length > 85 && Buffer.byteLength(s) > 255);
  if (long) return `a name longer than 255 bytes (${long.slice(0, 60)}…)`;
  // Asked here, not as the repository writes the tree: a file uploaded into .git/ was a 500 there.
  if (parts.some(isDotGit)) return `a path git keeps for itself (${path})`;
  return undefined;
}

/** Whether a relative path is left out of a saved project (an environment, a cache, render output). */
function excluded(path: string): boolean {
  const parts = path.split("/");
  return parts.slice(0, -1).some((p) => EXCLUDED_DIRS.has(p)) || EXCLUDED_DIRS.has(parts[parts.length - 1]) || path.endsWith(EXCLUDED_SUFFIX);
}

/** The largest project a document may save: its bytes and its files. */
export const projectLimits = () => LIMITS;

/**
 * Throws a ProjectError naming every problem: bad paths, too many files,
 * too many bytes, and, where the caller knows the program's main file
 * (`main`), that file among the supporting ones. A set read back is
 * checked without it: a set of files is content, whichever document's.
 */
export function checkFiles(files: Files, main?: string): void {
  const problems: string[] = [];
  let bytes = 0;
  for (const [path, body] of files) {
    const bad = pathProblem(path);
    if (bad) problems.push(bad);
    else if (path === main) problems.push(`${main} among the supporting files`);
    bytes += body.length;
  }
  // A name can be a file or a folder of files, not both: written, the second of them failed on the disk as a server error.
  for (const path of files.keys()) {
    const parts = path.split("/");
    const file = parts.slice(1).map((_, i) => parts.slice(0, i + 1).join("/")).find((folder) => files.has(folder));
    if (file) problems.push(`${file} both a file and the folder of ${path}`);
  }
  if (files.size > LIMITS.files) problems.push(`${files.size} files, over the limit of ${LIMITS.files}`);
  if (bytes > LIMITS.bytes) problems.push(`${size(bytes)}, over the limit of ${size(LIMITS.bytes)}`);
  if (problems.length) throw new ProjectError(`the project cannot be saved: ${problems.slice(0, 8).join("; ")}${problems.length > 8 ? `; and ${problems.length - 8} more` : ""}`);
}

/** The identity of a whole project as built: its program, its files, and what it was built against where it links other parts (Linked `key`). What caches and renders are keyed by. */
export function buildIdOf(code: string, filesId: string | undefined, linked?: string): string {
  const hash = createHash("sha256").update(code).update("\0").update(filesId ?? "");
  if (linked) hash.update("\0").update(linked);
  return hash.digest("hex").slice(0, 16);
}

/** Paths sorted by their UTF-8 bytes for deterministic manifests. */
const byBytes = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));

/** A draft directory as a project would save it (surveyDir). */
interface Survey {
  /** Each file the project keeps, the main file among them, by path: its size and modification time, which tell a change. */
  files: Map<string, { size: number; mtime: number }>;
  /** What is left out (EXCLUDED_DIRS), by path: its modification time, which moves when something is made or removed in it. */
  excluded: Map<string, number>;
  /** What stops the project being saved: a link, a device, a bad path, too many files or bytes. */
  problems: string[];
}

/**
 * Walk a draft directory as a project: the files it keeps, what it leaves
 * out, and what stops it being saved. A link or a device is refused rather
 * than followed or skipped: a project is plain files, and a link out of it
 * would save or render something that is not in it. `main` is the
 * program's main file, which the limits do not count.
 */
function surveyDir(dir: string, main: string): Survey {
  const files: Survey["files"] = new Map();
  const skipped: Survey["excluded"] = new Map();
  const problems: string[] = [];
  let bytes = 0;
  let count = 0;
  let full = false;
  const walk = (rel: string) => {
    for (const name of readdirSync(join(dir, rel)).sort()) {
      if (full || problems.length > 20) return;
      const path = rel ? `${rel}/${name}` : name;
      const st = lstatSync(join(dir, path));
      if (excluded(path)) {
        skipped.set(path, st.mtimeMs);
        continue;
      }
      const bad = pathProblem(path);
      if (bad) problems.push(bad);
      else if (st.isSymbolicLink()) problems.push(`${path} is a symbolic link`);
      else if (st.isDirectory()) walk(path);
      else if (!st.isFile()) problems.push(`${path} is not a regular file`);
      else {
        // The main file is the program, not one of the files the limits count.
        if (path !== main) {
          bytes += st.size;
          count++;
        }
        if (bytes > LIMITS.bytes || count > LIMITS.files) {
          problems.push(`more than ${LIMITS.files} files or ${size(LIMITS.bytes)}`);
          full = true;
          return;
        }
        files.set(path, { size: st.size, mtime: st.mtimeMs });
      }
    }
  };
  walk("");
  return { files, excluded: skipped, problems: [...new Set(problems)] };
}

/**
 * Read a draft directory as a project: its main file's text (`main`) and
 * the relative paths of the files beside it, sorted, without the excluded
 * directories. The files themselves are not read here: the caller stores
 * them from disk (project.ts storeDir).
 */
export function captureDir(dir: string, main: string): { code: string; paths: string[] } {
  const { files, problems } = surveyDir(dir, main);
  if (problems.length) throw new ProjectError(`the project cannot be saved: ${problems.slice(0, 8).join("; ")}`);
  const code = files.has(main) ? readFileSync(join(dir, main), "utf8") : "";
  return { code, paths: [...files.keys()].filter((p) => p !== main).sort(byBytes) };
}

/** Write a project into a directory that exists and is empty: its files, and its program under its main file's name where there is one. */
export function writeProject(dir: string, files: Files, program?: { main: string; code: string }): void {
  for (const [path, body] of files) {
    const bad = pathProblem(path);
    if (bad) throw new ProjectError(`refusing to write ${bad}`);
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), body);
  }
  if (program) writeFileSync(join(dir, program.main), program.code);
}

/** Remove everything in a directory but the excluded directories at its top, then write the project into it, its program as `main`: gone first and written last, so a directory that holds one was not left half written. */
export function replaceDir(dir: string, main: string, code: string, files: Files): void {
  mkdirSync(dir, { recursive: true });
  rmSync(join(dir, main), { recursive: true, force: true });
  for (const name of readdirSync(dir)) if (!EXCLUDED_DIRS.has(name)) rmSync(join(dir, name), { recursive: true, force: true });
  writeProject(dir, files, { main, code });
}
