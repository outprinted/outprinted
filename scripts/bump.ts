/**
 * Moves every pin to the newest version that is at least five days old, the age
 * pnpm-workspace.yaml's minimumReleaseAge holds npm packages to:
 *
 * - the models.dev snapshot (scripts/update-catalog.ts; data, so no age),
 * - OrcaSlicer (scripts/orcaslicer/.orcaslicer-version), its newest release,
 *   and with it its source archive (scripts/orcaslicer/source.pin),
 * - pnpm itself (package.json "packageManager"), within its major version,
 * - the npm dependencies of the app and its packages, and the catalog
 *   they share (pnpm-workspace.yaml), within their ranges,
 *
 * then installs the new OrcaSlicer and build123d, and the Chromium the
 * updated Playwright runs the browser tests in. It commits nothing: the diff is
 * for `pnpm check` and a commit. build123d's pins (`build123d/python.pin`,
 * `build123d/requirements.lock`, `build123d/fonts.pin`, `build123d/occt.pin`) and the engine's toolchain
 * locks (`engine/linux-64.lock`, `engine/osx-arm64.lock`, `engine/win-64.lock`)
 * are moved by hand.
 *
 *   pnpm bump
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

const ROOT = new URL("..", import.meta.url);
const read = (f: string) => readFileSync(new URL(f, ROOT), "utf8");
const write = (f: string, text: string) => writeFileSync(new URL(f, ROOT), text);
const run = (cmd: string, args: string[]) => execFileSync(cmd, args, { cwd: ROOT, stdio: "inherit" });
const get = async (url: string) => {
  const res = await fetch(url, { headers: { "user-agent": "cad-bump" } });
  if (!res.ok || !res.body) throw new Error(`${url}: ${res.status}`);
  return res;
};

const workspace = read("pnpm-workspace.yaml");
const minutes = Number(workspace.match(/^minimumReleaseAge:\s*(\d+)/m)?.[1]);
if (!minutes) throw new Error("pnpm-workspace.yaml has no minimumReleaseAge");
const cutoff = new Date(Date.now() - minutes * 60_000);
const changes: string[] = [];
const pin = (file: string, value: string) => {
  const was = read(file).trim();
  if (was !== value) (write(file, `${value}\n`), changes.push(`${file}: ${was} → ${value}`));
};
console.log(`pins move to the newest release from before ${cutoff.toISOString().slice(0, 10)}`);

await import("./update-catalog.ts");

// A release, not a nightly or a beta: GitHub marks those prereleases.
const orcaReleases = (await (await get("https://api.github.com/repos/OrcaSlicer/OrcaSlicer/releases?per_page=50")).json()) as Array<{ tag_name: string; prerelease: boolean; draft: boolean; published_at: string }>;
const orca = orcaReleases
  .filter((r) => !r.prerelease && !r.draft && /^v\d+\.\d+\.\d+$/.test(r.tag_name) && new Date(r.published_at) <= cutoff)
  .map((r) => r.tag_name.slice(1))
  .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
  .at(-1);
if (!orca) throw new Error("no OrcaSlicer release old enough on GitHub");
pin("scripts/orcaslicer/.orcaslicer-version", orca);
const sourcePin = read("scripts/orcaslicer/source.pin");
const source = `https://github.com/OrcaSlicer/OrcaSlicer/archive/refs/tags/v${orca}.tar.gz`;
if (!sourcePin.includes(`source ${source} `)) {
  const sha = createHash("sha256");
  for await (const chunk of (await get(source)).body!) sha.update(chunk);
  const line = `source ${source} ${sha.digest("hex")}`;
  const moved = sourcePin.replace(/^source \S+ [0-9a-f]{64}$/m, line);
  if (moved === sourcePin) throw new Error("scripts/orcaslicer/source.pin has no `source <url> <sha256>` line");
  write("scripts/orcaslicer/source.pin", moved);
  changes.push(`scripts/orcaslicer/source.pin: ${line}`);
}

run("pnpm", ["update", "--recursive"]);

run("pnpm", ["setup:orca"]);
run("pnpm", ["setup:build123d"]);
// A Playwright update requires its matching Chromium build for browser tests (no-op if already present).
run("pnpm", ["exec", "playwright", "install", "chromium"]);

// Last: once packageManager changes, a pnpm started from inside this `pnpm bump`
// fails to fetch the new version; the next pnpm from a shell fetches it.
const pkg = read("package.json");
const current = pkg.match(/"packageManager": "pnpm@([^"]+)"/)![1];
const { time } = (await (await get("https://registry.npmjs.org/pnpm")).json()) as { time: Record<string, string> };
const pnpm = Object.keys(time)
  .filter((v) => /^\d+\.\d+\.\d+$/.test(v) && v.split(".")[0] === current.split(".")[0] && new Date(time[v]) <= cutoff)
  .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
  .at(-1)!;
if (pnpm !== current) (write("package.json", pkg.replace(`pnpm@${current}`, `pnpm@${pnpm}`)), changes.push(`pnpm: ${current} → ${pnpm}`));

console.log(changes.length ? `\n${changes.join("\n")}` : "\nno pin moved");
run("git", ["diff", "--stat"]);
