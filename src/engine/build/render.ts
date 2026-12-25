import { readPython } from "../../cad/build123d/program";
import { printedAs } from "../../cad/print/group";
import { afterBuild, meshName, readBuild } from "../../cad/read";
import type { BuildReport, Diagnostic } from "../../shared/types";
import { buildIdOf } from "../../store/files";
import { filesAdded, type Linked, projectFiles, refOf, withProject } from "../../store/project";
import { readByEchoes, readEchoes, talliesOf } from "./echoes";
import { JobFailed } from "./jobs";
import { keepAs, keepBuild } from "./outputs";
import { keptRender, outputKey, programVersion, timeoutFrom } from "./runner";
import type { Build } from "./state";

/**
 * Builds a build123d project into `.objects`, measures it and builds its viewport
 * mesh in the box, and returns the report and Build (caching both in outputs.ts).
 * `from`: the build it is an edit of, whose time says how long it may need.
 */
export async function renderProject({ code, filesId, linked, from }: { code: string; filesId?: string; linked?: Linked; from?: Pick<Build, "ms"> }, signal?: AbortSignal): Promise<{ report: BuildReport; build?: Build; unfinished?: true }> {
  const build = buildIdOf(code, filesId, linked?.key);
  const as = printedAs(await readPython(code));
  const ran = await withProject(refOf({ filesId, linked }), () =>
    keptRender(code, { format: "objects", timeoutMs: timeoutFrom(from?.ms), signal, now: true, after: (key: string, kept?: Readonly<Record<string, unknown>>) => afterBuild(key, build, as, kept) }),
  ).catch(unreadBy(build));
  if ("report" in ran) return ran;
  const { run: r, key } = ran;
  const diagnostics: Diagnostic[] = [...r.diagnostics];
  const echoes = readEchoes(r.echo, { files: await projectFiles(filesId, readByEchoes).catch(() => new Map<string, Uint8Array>()), ...(r.kept ? { kept: r.kept } : {}) }, r.moreEchoes ?? 0);
  diagnostics.push(...echoes.diagnostics);
  const readings = { ...echoes.read, ...r.kept };

  if (!r.ok || !r.made || !key) return { report: { ok: false, build, error: r.errors.join("\n"), diagnostics }, ...(r.unfinished ? { unfinished: r.unfinished } : {}) };
  diagnostics.push(...talliesOf(echoes.read));

  const reading = await readBuild(key, code, r.made, readings).catch(unreadBy(build));
  if ("report" in reading) return reading;
  // Preserve report field order (`ok`, `build`, measured fields with `diagnostics` placed before `colors`).
  const report: BuildReport = Object.assign({ ok: true, build }, reading.fields, { ok: true, build, diagnostics: [...diagnostics, ...reading.diagnostics] });
  const ms = r.ms + reading.ms;
  const made: Build = { code, ...(filesId ? { filesId } : {}), output: key, report, read: readings, values: echoes.values, points: echoes.points, unread: echoes.unread, ms, ...(linked ? { linked } : {}) };
  keepBuild(made);
  return { report, build: made };
}

const unreadBy =
  (build: string) =>
  (e: unknown): { report: BuildReport } => {
    if (!(e instanceof JobFailed)) throw e;
    const error = `What the program made could not be read: ${e.message}. A part this heavy needs fewer or simpler shapes.`;
    return { report: { ok: false, build, error, diagnostics: [{ code: "unread", category: "compilation", severity: "error", message: error }] } };
  };

/**
 * Reuses a build when only new files were added beside it (e.g. a photo) and
 * none of them are read by echo readers (like how-to-print.md).
 */
export async function sameBuild(built: Build | undefined, { code, filesId, linked }: { code: string; filesId?: string; linked?: Linked }): Promise<{ report: BuildReport; build: Build } | undefined> {
  if (!built || built.code !== code || built.linked?.key !== linked?.key) return undefined;
  const added = await filesAdded(built.filesId, filesId).catch(() => undefined);
  if (!added || added.some(readByEchoes)) return undefined;
  const key = await outputKey(code, filesId, linked?.key);
  if (!key || built.output !== (await outputKey(built.code, built.filesId, built.linked?.key))) return undefined;
  await keepAs(built.output, key, [meshName], "objects", await programVersion());
  const report: BuildReport = { ...built.report, build: buildIdOf(code, filesId, linked?.key) };
  const { filesId: _files, ...same } = built;
  const build: Build = { ...same, ...(filesId ? { filesId } : {}), output: key, report };
  keepBuild(build);
  return { report, build };
}
