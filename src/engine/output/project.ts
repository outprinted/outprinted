import { BUILD123D } from "../../cad/build123d/names";
import { PROJECT_EXPORT } from "../../shared/exports";
import { zip } from "@platform/shared/zip.ts";
import type { Files } from "../../store/files";
import { filesOf } from "../../store/project";
import { type BuildState, builtVersion } from "../build/state";
import type { Exporter } from "./exporter";

const README = `Run it with Python build123d (https://build123d.readthedocs.io): install \`build123d\`, \`bd_warehouse\` and \`ocp_vscode\` (or replace \`show(...)\` with \`export_step(..., "out.step")\`). A .py file beside main.py is a module it imports.`;

/** The project as a ZIP, the core's own export: the program and every file beside it of the last good build, never broken draft code beside a previous version's mesh. */
export const PROJECT_EXPORTER: Exporter = { id: PROJECT_EXPORT, ofBuild: false, make: async (s) => ({ body: await projectZip(s), contentType: "application/zip" }) };

function describeLibraries(files: Files, filesId: string | undefined) {
  const dirs = new Map<string, string[]>();
  for (const path of files.keys()) {
    const slash = path.indexOf("/");
    if (slash < 0) continue;
    const name = path.slice(0, slash);
    dirs.set(name, [...(dirs.get(name) ?? []), path.slice(slash + 1)]);
  }
  return [...dirs]
    .filter(([, inside]) => inside.some((f) => BUILD123D.sources.some((extension) => f.endsWith(extension))))
    .map(([name, inside]) => {
      const license = inside.find((x) => /^(licen[cs]e|copying)(\.[a-z]+)?$/i.test(x));
      return { name, revision: `project files ${filesId ?? "none"}`, license: license ? `see ${name}/${license}` : "not stated" };
    });
}

async function projectZip(s: BuildState): Promise<Uint8Array> {
  const built = builtVersion(s);
  const files = await filesOf(built.filesId);
  const main = BUILD123D.main;
  const entries: Array<{ name: string; data: string | Uint8Array }> = [{ name: main, data: built.code }];
  for (const [path, body] of [...files].sort(([a], [b]) => (a < b ? -1 : 1))) entries.push({ name: path, data: body });
  const libraries = describeLibraries(files, built.filesId);
  if (!files.has("dependencies.json")) entries.push({ name: "dependencies.json", data: JSON.stringify({ program: main, libraries }, null, 2) });
  if (!files.has("README.txt")) {
    entries.push({
      name: "README.txt",
      data: `${main} is the program. ${README}\n\n${libraries.length ? libraries.map((l) => `${l.name} ${l.revision} — ${l.license}`).join("\n") : "It loads no libraries."}${files.has("SOURCES.md") ? "\n\nWhere each file came from is in SOURCES.md." : ""}\n`,
    });
  }
  return zip(entries);
}
