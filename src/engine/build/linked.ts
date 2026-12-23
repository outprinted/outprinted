import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { abandonOnAbort, memo } from "@platform/shared/process.ts";
import type { Link, LinkSetting } from "../../shared/types";
import { blobFile, putBlob } from "../../store/blobs";
import { type Linked, refOf, withProject } from "../../store/project";
import { documentStore } from "../../store/store";
import { readBuild } from "./outputs";
import { unasked } from "./stop";

/**
 * The run folder's `.cad-project/` for a build that links other parts of
 * its project (src/document/links.ts): the runner's parts.json, each linked
 * build's binary `.vxpart` preserving tree metadata (made once and kept beside
 * that build), shared project Python modules in `shared/`, and the project's
 * measurements.json (build123d/links.py, sizes.py).
 */

/** The folder of a run that holds what it links; a project's own entry of that name is not linked beside the main file. */
export const LINKED_DIR = ".cad-project";

const making = memo<string, Promise<string>>({ most: 64, keep: () => 0 });

/** A setting as one text, its values in the order of their names: the same setting written in another order is the same. */
const settingKey = (params: LinkSetting): string => JSON.stringify(Object.keys(params).sort().map((name) => [name, params[name]]));

/** Where a run finds a linked build, in its folder: `parts/<name>.vxpart`, and a part read at other values under a name of that setting's (build123d/links.py). */
export const linkedFile = (link: Pick<Link, "name" | "params">): string => `parts/${link.name}${link.params ? `@${createHash("sha256").update(settingKey(link.params)).digest("hex").slice(0, 12)}` : ""}.vxpart`;

/** One of `settings` for each setting of each thing `same` tells apart, the first written. */
export const settingsOnce = <T extends { params: LinkSetting }>(settings: T[], same: (a: T, b: T) => boolean): T[] => settings.filter((x, i) => settings.findIndex((y) => same(x, y) && settingKey(y.params) === settingKey(x.params)) === i);

/** A STEP a run links in place, which its program could otherwise write through to the one kept: read only, as the project's own files are (store/project.ts `filesDir`); kept files are replaced whole (blobs.ts `putBlob`), never written in place. */
function readOnly(path: string): string {
  if (process.platform !== "win32") chmodSync(path, 0o444);
  return path;
}

/**
 * The binary `.vxpart` of the build kept under `output`, on disk (`<output>.vxpart`):
 * preserves exact BRep geometry, tree hierarchy, labels, colors, and part attributes
 * (`bought`, `finish`, `press_fit`, `one_piece`, `url`, `have`, `price`, `pack`,
 * `specs`, `listings`). Made once for every build that waits on it (`unasked`).
 */
function partFileOf(output: string): Promise<string> {
  const name = `outputs/${output}.vxpart`;
  const path = blobFile(name);
  if (existsSync(path)) return Promise.resolve(readOnly(path));
  return making.get(output, () => unasked(async () => {
    const build = await readBuild(output);
    if (!build) throw new Error(`its build ${output.slice(0, 12)} is no longer kept: build that part again`);
    const { renderProgram, timeoutFrom } = await import("./runner");
    const ran = await withProject(refOf(build), () => renderProgram(build.code, { format: "vxpart", timeoutMs: timeoutFrom(build.ms), now: true }));
    if (!ran.ok || !ran.output.length) throw new Error(`its linked part could not be written: ${ran.errors[0] ?? "it wrote none"}`);
    await putBlob(name, ran.output);
    return readOnly(path);
  }));
}

/** Lay what a run links in its folder `dir`: `.vxpart` files linked read-only, plus project shared Python modules and measurements.json. */
export async function layLinked(dir: string, linked: Linked, signal?: AbortSignal): Promise<void> {
  const folder = join(dir, LINKED_DIR);
  mkdirSync(join(folder, "parts"), { recursive: true });
  writeFileSync(join(folder, "parts.json"), linked.about);
  const partFiles = await abandonOnAbort(Promise.all(linked.links.map((link) => partFileOf(link.output))), signal);
  linked.links.forEach((link, i) => {
    const to = join(folder, linkedFile(link));
    if (process.platform === "win32") cpSync(partFiles[i]!, to);
    else symlinkSync(partFiles[i]!, to);
  });
  if (linked.measurements) {
    const body = (await documentStore.readBlobs([linked.measurements])).get(linked.measurements);
    if (body) writeFileSync(join(folder, "measurements.json"), body);
  }
  if (linked.sharedFiles && Object.keys(linked.sharedFiles).length) {
    const sharedDir = join(folder, "shared");
    const blobs = await documentStore.readBlobs([...new Set(Object.values(linked.sharedFiles))]);
    for (const [relPath, hash] of Object.entries(linked.sharedFiles)) {
      const body = blobs.get(hash);
      if (!body) continue;
      const dest = join(sharedDir, relPath);
      mkdirSync(join(dest, ".."), { recursive: true });
      writeFileSync(dest, body);
      readOnly(dest);
    }
  }
}
