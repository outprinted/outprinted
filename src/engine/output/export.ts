import { cadExported } from "../../cad/read";
import { exportName } from "../../shared/exports";
import { listed } from "@platform/shared/fmt.ts";
import { snapshotOf } from "../build/kept";
import { renderProject } from "../build/render";
import { type BuildState, builtVersion } from "../build/state";
import { atSetting, formatValue, type Setting } from "../params/params";
import { type Exporter, exporterOf, exporters, type Made } from "./exporter";

/** An export as it is handed over: the file its exporter made, and its name. */
interface ExportFile extends Made {
  filename: string;
}

/**
 * Exports a document in `format` (optionally rendered at `setting` without
 * saving). Build exports use `cadExported` (laid out to print) unless
 * `exporter.asBuilt` is set (STEP, GLB, print's project, which lays the
 * document out itself); project exports package the built program and files
 * as they stand. Runs on a `snapshotOf` copy so concurrent
 * versions never mix into the exported file.
 */
export async function exportFile(s: BuildState, format: string, setting?: Setting): Promise<ExportFile | { refused: string } | null> {
  const { copy, keep } = snapshotOf(s);
  try {
    return await exportOf(copy, format, setting);
  } finally {
    keep();
  }
}

async function exportOf(s: BuildState, format: string, setting?: Setting): Promise<ExportFile | { refused: string } | null> {
  const exporter = exporterOf(format);
  if (!exporter) return null;
  if (!setting) {
    if (!exporter.ofBuild || exporter.asBuilt) return fileOf(s, exporter);
    const made = cadExported(s);
    return "refused" in made ? made : fileOf(made, exporter);
  }
  const at = await programAt(s, format, setting);
  if ("refused" in at) return at;
  if (!s.shown) return null;
  const { filesId } = s.shown;
  const { code } = at;
  const { report, build } = await renderProject({ code, filesId, linked: s.shown.linked });
  if (!build) return { refused: `the part does not build at that setting: ${report.error?.split("\n")[0] || "the render failed"}` };
  const named = at.values.map(([name, v]) => `${name}=${v.kind === "string" ? v.value : formatValue(v)}`).join(", ");
  const doc: BuildState = { ...s, code, filesId, report, shown: build };
  const made = !exporter.asBuilt ? cadExported(doc) : doc;
  return "refused" in made ? made : fileOf(made, exporter, named);
}

export async function programAt(s: BuildState, format: string, setting: Setting): ReturnType<typeof atSetting> {
  if (!exporterOf(format)?.ofBuild) {
    const parts = exporters().filter((e) => e.ofBuild).map((e) => e.id);
    return { refused: `${format} is the project's files and takes no params: export it without them, or the part as ${listed(parts, "or")} with them` };
  }
  return atSetting(builtVersion(s).code, setting);
}

/** The file of a document as its exporter makes it, named after the document, its version and, for a part at a setting, the values it was built at. */
async function fileOf(s: BuildState, exporter: Exporter, setting?: string): Promise<ExportFile | { refused: string } | null> {
  const made = await exporter.make(s);
  if (!made || "refused" in made) return made;
  return { ...made, filename: exportName({ id: s.id, title: s.title, versions: s.history.length }, exporter, setting) };
}
