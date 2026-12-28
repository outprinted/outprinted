import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { constants } from "node:os";
import { join } from "node:path";
import { isDesktop } from "../../account/desktop";
import type { Ran } from "../../engine/build/direct";
import type { RenderResult } from "../../engine/build/runner";
import { type EchoArg, type EchoLine, echoLine } from "../../shared/echo";
import { ROOT } from "../../shared/env";
import { shortened } from "@platform/shared/fmt.ts";
import type { Diagnostic } from "../../shared/types";
import { FINISHES } from "../mesh/triangles";
import ASSEMBLY_PY from "../../../build123d/assembly.py?raw";
import BLUEPRINT_PY from "../../../build123d/blueprint.py?raw";
import ERRORS_PY from "../../../build123d/errors.py?raw";
import GUIDE_SVG_PY from "../../../build123d/guide_svg.py?raw";
import KEPT_PY from "../../../build123d/kept.py?raw";
import LETTERS_PY from "../../../build123d/letters.py?raw";
import LINKS_PY from "../../../build123d/links.py?raw";
import MAKING_PY from "../../../build123d/making.py?raw";
import LOADS_PY from "../../../build123d/loads.py?raw";
import MESH_PY from "../../../build123d/mesh.py?raw";
import OPCACHE_PY from "../../../build123d/opcache.py?raw";
import PARSE_PY from "../../../build123d/parse.py?raw";
import PATCHES_PY from "../../../build123d/patches.py?raw";
import PHYSICS_PY from "../../../build123d/physics.py?raw";
import POSES_PY from "../../../build123d/poses.py?raw";
import QUERIES_PY from "../../../build123d/queries.py?raw";
import RUNNER_PY from "../../../build123d/runner.py?raw";
import SIZES_PY from "../../../build123d/sizes.py?raw";
import SOURCES_PY from "../../../build123d/sources.py?raw";
import STUDIES_PY from "../../../build123d/studies.py?raw";
import SUPPORTS_PY from "../../../build123d/supports.py?raw";
import WARM_PY from "../../../build123d/warm.py?raw";
import { fontsIn, pythonBootstrap, type PythonInstall, pythonUnder } from "./locate";
import { BUILD123D } from "./names";
import { madeSaid } from "./poses";

/**
 * build123d's run: locates `.cache/build123d`, launches builds via the
 * persistent warm Python daemon (`build123d/warm.py` + `runner.py`), and
 * parses structured JSON ERROR:/WARNING:/ECHO:/MADE: output.
 */

/** A completed build run passed to `said()` to extract diagnostics, echoes, and output. */
export type Run = Pick<Ran, "end" | "code" | "signal" | "error" | "stderr" | "ms"> & { output: Uint8Array | null; timeoutMs: number; /** The time the same program gets if it is built again, where that is more. */ longerMs?: number; folders: RegExp; projectDir?: string };

/** Files included in build hashes and workspace staging (everything except markdown). */
export const isBuiltFile = (path: string): boolean => !/\.md$/i.test(path);

/** Example call for using an uploaded font file in build123d. */
export const fontHint = (path: string): string[] => [`Text("…", 10, font_path="${path}")`];

const MAIN = BUILD123D.main;

export const setupHint = (): string =>
  isDesktop()
    ? "The CAD runtime (build123d) is missing or could not be loaded. Restart the app, or reinstall it if the problem persists."
    : "build123d is not installed. Run `pnpm setup:build123d`, which installs standalone Python, build123d, bd_warehouse and fonts into .cache/build123d.";

const FINISHED = JSON.stringify(Object.keys(FINISHES));
const hashed = (text: string | Buffer) => createHash("sha256").update(text).digest("hex").slice(0, 12);

/** Sibling helper modules bundled alongside runner.py and pre-loaded in warm.py as `_cad_runner.*`. */
const RUNNER_MODULES: Record<string, string> = {
  assembly: ASSEMBLY_PY,
  blueprint: BLUEPRINT_PY,
  errors: ERRORS_PY,
  guide_svg: GUIDE_SVG_PY,
  kept: KEPT_PY,
  letters: LETTERS_PY,
  links: LINKS_PY,
  making: MAKING_PY,
  loads: LOADS_PY,
  mesh: MESH_PY,
  opcache: OPCACHE_PY,
  parse: PARSE_PY,
  patches: PATCHES_PY,
  physics: PHYSICS_PY,
  poses: POSES_PY,
  queries: QUERIES_PY,
  sizes: SIZES_PY,
  sources: SOURCES_PY,
  studies: STUDIES_PY,
  supports: SUPPORTS_PY,
};

/** Hash of runner scripts and finishes, folded into output keys so runner edits invalidate cached renders. */
const RUNS = hashed([RUNNER_PY, WARM_PY, ...Object.entries(RUNNER_MODULES).sort(([a], [b]) => a.localeCompare(b)).flat(), FINISHED].join("\0"));

/** This checkout's install (`pnpm setup:build123d`), or null where it is not set up. */
export const locatePython = (): PythonInstall | null => pythonUnder(ROOT);

/** Verify the installed interpreter runs and read its `.installed` stamp. */
export function version(where: PythonInstall): Promise<string | null> {
  return new Promise((res) => {
    // An empty environment, as every run of it has: what it says owes nothing to this machine's.
    execFile(where.bin, ["-V"], { env: {}, timeout: 30_000, windowsHide: true }, (err) => {
      if (err) return res(null);
      try {
        const stamp = readFileSync(join(where.dir, ".installed"), "utf8").trim();
        res(stamp ? `${stamp}, runner ${RUNS}` : null);
      } catch {
        res(null);
      }
    });
  });
}

/** A tiny bootstrap, well under Windows's 32 KB CreateProcess command-line limit; sent in the init too, for warm.py's Windows workers to start the same way. */
const WARM_ARGS = ["-I", "-B", "-X", "utf8", "-c", pythonBootstrap("_CAD_INIT", "<warm>")];

export const warm = {
  args: WARM_ARGS,
  init: (where: PythonInstall): Record<string, unknown> => ({ code: WARM_PY, runner: RUNNER_PY, modules: RUNNER_MODULES, finishes: FINISHED, fonts: fontsIn(where.dir), args: WARM_ARGS }),
};

function told(json: string): { where: { file?: string; line?: number }; message: string } {
  try {
    const { file, line, message } = JSON.parse(json) as { file?: string; line?: number; message: string };
    return { where: file === undefined ? {} : file === MAIN ? { line } : { file, line }, message: shortened(message) };
  } catch {
    return { where: {}, message: shortened(json) };
  }
}

const QUOTED = 200;
const MOST_WARNINGS = 100;
const MOST_ECHOES = 500;
const STDERR_PARSE_CAP = 2 * 1024 * 1024;

function helperLine(projectDir: string | undefined, file: string, lineNo: number): string | undefined {
  if (!projectDir || !file || file.includes("..") || file.startsWith("/")) return undefined;
  try {
    return readFileSync(join(projectDir, file), "utf8").split("\n")[lineNo - 1]?.trim();
  } catch {
    return undefined;
  }
}

function echoed(json: string): EchoLine | null {
  try {
    const line = JSON.parse(json) as { file?: string; args: Array<{ name?: string; value: string }> };
    const args = line.args.map(({ name, value }): EchoArg => (name === undefined ? { raw: value } : { name, raw: value }));
    // Files beside main.py (no subdirectory slash) are the program's own; subdirectories hold libraries whose chatter is filtered.
    return echoLine(args, line.file !== undefined && !line.file.includes("/"));
  } catch {
    return null;
  }
}

function unsaid(ran: Run): string {
  if (ran.signal !== undefined) {
    const name = Object.entries(constants.signals).find(([, n]) => n === ran.signal)?.[0] ?? `signal ${ran.signal}`;
    return name === "SIGKILL" ? "the build was killed (SIGKILL) before it could say why: the system kills a build that takes more memory than the machine has — build fewer or simpler shapes at once" : `the build was ended by ${name} before it could say why`;
  }
  if (ran.code !== null) return `the program ended itself (exit ${ran.code}) before finishing, so nothing was built: do not call exit() or sys.exit()`;
  const action = isDesktop() ? "restart the app, or reinstall it if the problem persists" : "run `pnpm setup:build123d`";
  return `build123d wrote nothing${ran.stderr.trim() ? `: ${ran.stderr.trim().split("\n").at(-1)}` : ""} — ${action}`;
}

export function said(code: string, ran: Run): RenderResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const echo: EchoLine[] = [];
  const diagnostics: Diagnostic[] = [];
  const lines = code.split("\n");
  const error = (diagCode: string, { where, message }: { where: { file?: string; line?: number }; message: string }) => {
    const own = where.line ? (where.file ? helperLine(ran.projectDir, where.file, where.line) : lines[where.line - 1]?.trim()) : undefined;
    const quoted = own && shortened(own, QUOTED);
    const loc = where.file && where.line ? `${where.file}:${where.line}` : where.line ? `line ${where.line}` : "";
    const text = loc ? `${message.replace(/\.$/, "")}, at ${loc}${quoted ? `: \`${quoted}\`` : ""}` : message;
    errors.push(text);
    diagnostics.push({ code: diagCode, category: "compilation", severity: "error", message: text, ...where });
  };
  const unplaced = (message: string) => ({ where: {}, message });
  let unlisted = 0;
  let unlistedEchoes = 0;
  if (ran.end === "failed") error("python-failed", unplaced(`build123d did not start: ${ran.error}`));
  else if (ran.end === "stopped") error("python-failed", unplaced("the build was stopped"));
  else if (ran.end === "timeout") error("timeout", unplaced(`the build took longer than ${ran.timeoutMs / 1000}s — ${ran.longerMs ? `a loop that never ends, or a part that needs longer: built again as it is, it gets ${ran.longerMs / 60_000} minutes` : "look for a loop that never ends, or build fewer or simpler shapes"}`));
  else if (ran.end === "overflow") error("python-failed", unplaced("the build printed more than a run may and was stopped — look for a print() or echo() that runs in a loop"));
  else if (ran.end === "wrote") error("python-failed", unplaced(`the build ${ran.error ?? "wrote more than a run may"} and was stopped — look for a file it writes in a loop, or one larger than a part needs`));
  // Stream through stderr lines without allocating a huge intermediate array when a program floods echo/print; always keep the tail for MADE:/ERROR:.
  const rawStderr = ran.stderr;
  let pos = 0;
  let parsedBytes = 0;
  while (pos < rawStderr.length) {
    const nl = rawStderr.indexOf("\n", pos);
    const end = nl === -1 ? rawStderr.length : nl;
    const lineLen = end - pos;
    const rawLine = rawStderr.slice(pos, end);
    pos = nl === -1 ? rawStderr.length : nl + 1;
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const isCritical = trimmed.startsWith("ERROR: ") || trimmed.startsWith("MADE: ");
    if (!isCritical && parsedBytes >= STDERR_PARSE_CAP) {
      if (trimmed.startsWith("ECHO: ")) unlistedEchoes++;
      else if (trimmed.startsWith("WARNING: ")) unlisted++;
      continue;
    }
    parsedBytes += lineLen;
    const line = trimmed.replace(ran.folders, "");
    if (line.startsWith("ERROR: ")) {
      const parsed = told(line.slice(7));
      error(/\bMemoryError\b|\bstd::bad_alloc\b|out of memory/i.test(parsed.message) ? "out-of-memory" : "python-error", parsed);
    } else if (line.startsWith("WARNING: ") && warnings.length === MOST_WARNINGS) {
      unlisted++;
    } else if (line.startsWith("WARNING: ")) {
      const { where, message } = told(line.slice(9));
      warnings.push(message);
      diagnostics.push({ code: "python-warning", category: "compilation", severity: "warning", message, ...where });
    } else if (line.startsWith("ECHO: ")) {
      if (echo.length >= MOST_ECHOES) {
        unlistedEchoes++;
      } else {
        const read = echoed(line.slice(6));
        if (read) echo.push(read);
      }
    }
  }
  if (unlisted) diagnostics.push({ code: "python-warning", category: "compilation", severity: "warning", message: `${unlisted.toLocaleString("en-US")} more warnings, not listed` });
  if (!ran.output && !errors.length && ran.end === "exited") error("python-failed", unplaced(unsaid(ran)));
  const output = ran.output ? new Uint8Array(ran.output) : new Uint8Array();
  const { kept, diagnostics: moves } = madeSaid(ran.stderr);
  return { ok: errors.length === 0, errors, warnings, echo, ...(unlistedEchoes ? { moreEchoes: unlistedEchoes } : {}), output, ms: ran.ms, diagnostics: [...diagnostics, ...moves], ...(kept ? { kept } : {}), stderr: ran.stderr };
}

/** A program's own `assert` or explicit `raise ValueError(...)` refusing a setting: excludes library assertions (`AssertionError in <file>:`). */
export function refusal(errors: readonly string[]): { why: string; line?: number } | undefined {
  const first = errors[0] ?? "";
  const at = /^AssertionError: (.*?)(?:, at line (\d+)(: `.*)?)?$/s.exec(first);
  if (at) return { why: at[1], ...(at[3] ? { line: Number(at[2]) } : {}) };
  const val = /^ValueError: (.*?), at line (\d+): `raise\s+ValueError\b/s.exec(first);
  return val ? { why: val[1], line: Number(val[2]) } : undefined;
}
