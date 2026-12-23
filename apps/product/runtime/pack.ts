import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import { serverRuntime } from "@platform/desktop/contract.ts";
import { rewriteSearchPaths, searchPaths } from "@platform/desktop/elf.ts";
import { fromItsFolder, loadsOf, ofTheSystem, rewriteLoads } from "@platform/desktop/macho.ts";
import type { System } from "@platform/desktop/manifest.ts";
import { type Notice, writeNotices } from "@platform/desktop/notices.ts";
import { readPin } from "@platform/desktop/pins.ts";
import { checkManifestDir, makeSigningKey, PRIVATE_KEY, PUBLIC_KEY, signManifestDir } from "@platform/desktop/signing.ts";
import { brandOf } from "@platform/shared/brand.ts";
import { sourcesOf } from "../../../src/engine/build/sources.ts";
import { condaNotices, npmNotices, printComponents, pythonNotices, runtimeComponents, windowsLibraries } from "./notices.ts";
import { desktopVersion, NODE_PIN, ROOT } from "./pins.ts";
import { tryPack } from "./try.ts";

/**
 * The runtime pack of the app whose folder this is in: built from what this
 * checkout's setups built in .cache (`pnpm setup:engine`, `setup:build123d`,
 * `setup:orca`) and the built server; Windows x64's cross-built on Linux
 * (`APP_SYSTEM=win-64`). Releases pack these into content-addressed layers
 * (`layers.ts`) referenced by a single Ed25519-signed `manifest.json` (`sign`).
 * Its commands: README.md beside it.
 */

/** The app's folder, whose brand, version and server the pack is of. */
export const APP = resolve(import.meta.dirname, "..");
/** Where the pack is made, a folder of each system's, and Node's download kept. */
const OUT = join(ROOT, ".cache", "runtime");
/** Whether the pack is made for Windows x64, on Linux, from what the setups cross-built (APP_SYSTEM=win-64, as they are told). */
const WINDOWS = process.env.APP_SYSTEM === "win-64";
/** The system the pack is made for, as the desktop app names it: process.platform and process.arch (linux-x64), or Windows x64's. */
const SYSTEM = WINDOWS ? "win32-x64" : `${process.platform}-${process.arch}`;
/** Whether the pack is made for a Mac: its programs and libraries Mach-O. */
const MACOS = !WINDOWS && process.platform === "darwin";
/** Where the setups built what a pack copies: this checkout's .cache, or what a Windows install keeps in its own, cross-built into .cache/win-64. */
export const installsDirFor = (system: System) => join(ROOT, ".cache", ...(system === "win32-x64" ? ["win-64"] : []));
const INSTALLS = installsDirFor(SYSTEM as System);
export const brandInfo = () => brandOf(APP).brand;

/** How the desktop app starts a pack's server (contract.ts `serverRuntime`): Node as its release lays it out, on Windows node/node.exe. */
const COMMAND = [WINDOWS ? "node/node.exe" : "node/bin/node", "app/server/index.mjs"];

/** The folder of a pack's list of contents (`runtime.json`). */
const CONTENTS = "contents";

const say = (line: string) => console.log(`pack: ${line}`);
/** Why what was asked is not done: said by the command line, which ends with it (`main`). */
const fail = (line: string): never => {
  throw new Error(line);
};
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
export const run = (cmd: string, args: string[], cwd = ROOT) => execFileSync(cmd, args, { cwd, encoding: "utf8", maxBuffer: 1 << 26 }).trim();
const megabytes = (bytes: number) => `${Math.round(bytes / 1e6)} MB`;

/** A folder's files, links and size, walked without following a link (on Windows a junction is one): each by its path from `root`, its separators `/` on every system, as the contents list names it, in the byte order of the paths. */
export function walk(root: string, dir = root, out: { files: string[]; links: string[]; bytes: number } = { files: [], links: [], bytes: 0 }) {
  const from = (path: string) => relative(root, path).split(sep).join("/");
  for (const name of readdirSync(dir).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))) {
    const path = join(dir, name);
    const st = lstatSync(path);
    if (st.isSymbolicLink()) out.links.push(from(path));
    else if (st.isDirectory()) walk(root, path, out);
    else if (st.isFile()) {
      out.files.push(from(path));
      out.bytes += st.size;
    }
  }
  return out;
}

/** A path of a toolchain list as a regular expression: `**` any folders, `*` any name. */
const globbed = (pattern: string) => new RegExp(`^${pattern.split("**").map((part) => part.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[^/]*")).join(".*")}$`);

/**
 * What a pack carries of its toolchain, as its system's list says it
 * (toolchain/<system>.txt, `list`): in each folder the list's paths are of
 * (their first two names, from the pack's .cache at `cache`: the engine's
 * toolchain), every
 * file and link no path of the list names left out, a link left to
 * nothing with it, and the folders left empty. Returns what was left out.
 */
export function toolchainKept(cache: string, list: string): { files: number; bytes: number } {
  const paths = list.split("\n").map((line) => line.trim()).filter((line) => line && !line.startsWith("#"));
  const kept = paths.map(globbed);
  const out = { files: 0, bytes: 0 };
  for (const root of new Set(paths.map((path) => path.split("/").slice(0, 2).join("/")))) {
    const dir = join(cache, root);
    if (!existsSync(dir) || lstatSync(dir).isSymbolicLink()) continue;
    const { files, links } = walk(dir);
    for (const f of [...files, ...links]) {
      if (kept.some((k) => k.test(`${root}/${f}`))) continue;
      const st = lstatSync(join(dir, f));
      out.files++;
      out.bytes += st.isFile() ? st.size : 0;
      rmSync(join(dir, f));
    }
    for (const l of walk(dir).links) if (!existsSync(join(dir, l))) rmSync(join(dir, l));
    const emptied = (at: string): boolean => {
      const all = readdirSync(at, { withFileTypes: true }).map((e) => (e.isDirectory() ? emptied(join(at, e.name)) : false));
      if (all.every(Boolean) && at !== dir) rmSync(at, { recursive: true });
      return all.every(Boolean);
    };
    emptied(dir);
  }
  return out;
}

/** Copied with its links as links and its hard links as one file, never linked to the copy it came from: strip and the search paths write into the copy. */
function copy(from: string, to: string) {
  if (!existsSync(from)) fail(`${relative(ROOT, from)} is not there: run the setup that makes it (CONTRIBUTING.md, "Run it from source")`);
  mkdirSync(dirname(to), { recursive: true });
  run("cp", ["-a", from, to]);
}

/** Whether a search path's entry finds its folder from the pack: by where the file is, not a folder of the machine. */
const fromThePack = (entry: string) => entry.startsWith("$ORIGIN") || entry.startsWith("${ORIGIN}");

/** The folder of an install a checkout keeps, as a path names it: what follows its .cache/ (engine/toolchain/lib), or null. */
const ofAnInstall = (entry: string) => {
  const at = entry.lastIndexOf("/.cache/");
  return isAbsolute(entry) && at >= 0 ? entry.slice(at + "/.cache/".length) : null;
};

/**
 * The search path of `file`, a file of the pack in `pack`, as the pack holds
 * it (@platform/desktop/elf.ts): each entry that finds its folder by where the file is
 * ($ORIGIN) as it is; one that names a folder of an install under a
 * checkout's .cache — the setups' builds write the folders of the
 * toolchain and libraries they were built with, absolute paths into the
 * checkout that built them — named by where that folder is in the pack,
 * from the file's; any other dropped (a folder of the machine that built a
 * downloaded program, an empty entry, which is the working directory). Where
 * none is left, the file's own folder.
 */
export function packed(pack: string, file: string, refCache?: string): (text: string) => string {
  return (text) => {
    const entries = text.split(":").flatMap((entry) => {
      if (fromThePack(entry)) return [entry];
      const now = inThePack(pack, file, entry, "$ORIGIN", refCache);
      return now === null ? [] : [now];
    });
    return [...new Set(entries)].join(":") || "$ORIGIN";
  };
}

/** A path that names a file or folder of an install under a checkout's .cache, named by where it is in the pack from the folder of `file` (`origin`, as the file's format says it); null where neither the pack nor `refCache` has such an install. */
function inThePack(pack: string, file: string, path: string, origin: string, refCache?: string): string | null {
  const install = ofAnInstall(path);
  if (!install) return null;
  if (!existsSync(join(pack, ".cache", install)) && !(refCache && existsSync(join(refCache, install)))) return null;
  const from = relative(dirname(file), join(pack, ".cache", install));
  return from ? `${origin}/${from}` : origin;
}

export function packedMachO(pack: string, file: string, refCache?: string): boolean {
  const kept = new Set<string>();
  return rewriteLoads(file, {
    rpath: (name) => {
      const now = fromItsFolder(name) ? name : inThePack(pack, file, name, "@loader_path", refCache);
      if (now === null || kept.has(now)) return null;
      kept.add(now);
      return now;
    },
    dylib: (name) => (fromItsFolder(name) ? name : (inThePack(pack, file, name, "@loader_path", refCache) ?? name)),
    id: (name) => (fromItsFolder(name) ? name : `@rpath/${basename(name)}`),
  });
}

/** What of a Mach-O file's names the loader would look for on this machine, not in the pack: an rpath not from the file's folder, a library neither from there nor the system's. */
function machineNames(file: string): string[] {
  const loads = loadsOf(file);
  if (!loads) return [];
  return [
    ...loads.rpaths.filter((r) => !/^@(loader_path|executable_path)(\/|$)/.test(r)).map((r) => `its rpath ${r}`),
    ...[...loads.dylibs, ...(loads.id === undefined ? [] : [loads.id])].filter((d) => !fromItsFolder(d) && !ofTheSystem(d)).map((d) => `its library ${d}`),
  ];
}

/** What a pack holds, as its contents list says it: each file's SHA-256 and each link's target, by its path from the pack's folder. */
export interface Contents {
  files: Record<string, string>;
  links: Record<string, string>;
}

/** A pack's contents, every file and link of `dir`, read; a link that leaves the pack is refused. */
export function contentsOf(dir: string): Contents {
  const { files, links } = walk(dir);
  const out: Contents = { files: {}, links: {} };
  for (const f of files) out.files[f] = sha256(readFileSync(join(dir, f)));
  for (const l of links) {
    const target = readlinkSync(join(dir, l));
    if (isAbsolute(target) || normalize(join(dirname(l), target)).startsWith("..")) fail(`${l} links to ${target}, outside the pack`);
    out.links[l] = target;
  }
  return out;
}

/** The pack in `dir`, as its list says it: what is missing, changed or not in the list, and every search path of a program or library that names a folder of the machine. */
export function whole(dir: string): { wrong: string[]; extra: string[] } {
  const list = `${CONTENTS}/runtime.json`;
  if (!existsSync(join(dir, list))) return { wrong: [`${dir} has no ${list}: it is no pack`], extra: [] };
  const wrong: string[] = [];
  const known = new Set([list]);
  const { files, links } = JSON.parse(readFileSync(join(dir, list), "utf8")) as Contents;
  for (const [f, sum] of Object.entries(files)) {
    known.add(f);
    const path = join(dir, f);
    if (!existsSync(path) || lstatSync(path).isSymbolicLink()) wrong.push(`${f}: missing`);
    else if (sha256(readFileSync(path)) !== sum) wrong.push(`${f}: changed`);
    else {
      for (const { text } of searchPaths(path)) if (text.split(":").some((e) => !fromThePack(e))) wrong.push(`${f}: its search path ${text} names a folder of this machine`);
      for (const name of machineNames(path)) wrong.push(`${f}: ${name} names a folder of this machine`);
    }
  }
  for (const [l, target] of Object.entries(links)) {
    known.add(l);
    let now: string | null = null;
    try {
      now = readlinkSync(join(dir, l));
    } catch {
      // Not a link.
    }
    if (now !== target) wrong.push(`${l}: ${now === null ? "missing" : `links to ${now}, not ${target}`}`);
  }
  const all = walk(dir);
  return { wrong, extra: [...all.files, ...all.links].filter((f) => !known.has(f)) };
}

/** Node for `system`, by its pin, from nodejs.org, checked by SHA-256 and cached in .cache/runtime/downloads. */
export function fetchPinnedNode(to: string, system = SYSTEM) {
  const { version, file: name, sha256: sum } = readPin(NODE_PIN, system);
  const file = join(OUT, "downloads", name);
  if (!existsSync(file) || sha256(readFileSync(file)) !== sum) {
    say(`fetching Node ${version} (${name})`);
    mkdirSync(dirname(file), { recursive: true });
    run("curl", ["-fsSL", `https://nodejs.org/dist/v${version}/${name}`, "-o", `${file}.part`]);
    if (sha256(readFileSync(`${file}.part`)) !== sum) fail(`${name} from nodejs.org is not the one node.pin pins`);
    renameSync(`${file}.part`, file);
  }
  const top = name.replace(/\.(tar\.xz|zip)$/, "");
  mkdirSync(to, { recursive: true });
  if (name.endsWith(".zip")) run("unzip", ["-q", "-j", "-o", file, `${top}/node.exe`, `${top}/LICENSE`, "-d", to]);
  else run("tar", ["-xJf", file, "-C", to, "--strip-components=1", `${top}/bin/node`, `${top}/LICENSE`]);
}

/** The version a pack of this checkout is: the release's (`desktopVersion`), its commit, and "-dirty" where the working tree has changes the commit has not. */
function versionOf(): string {
  const app = desktopVersion();
  const commit = run("git", ["rev-parse", "HEAD"]).slice(0, 12);
  const dirty = run("git", ["status", "--porcelain"]) !== "";
  return `${app}-${commit}${dirty ? "-dirty" : ""}`;
}

/** Every link left in a Windows pack at `dir` a copy of what it names, since Windows makes no link without an administrator's right. */
export function linksCopied(dir: string) {
  for (const link of walk(dir).links) {
    const path = join(dir, link);
    const target = resolve(dirname(path), readlinkSync(path));
    if (!existsSync(target)) fail(`${link} links to ${readlinkSync(path)}, which is not there`);
    rmSync(path);
    if (statSync(target).isDirectory()) cpSync(target, path, { recursive: true, dereference: true });
    else copyFileSync(target, path);
  }
}

/** Check that `installs` holds a `cad-engine` built from this checkout's sources; returns its source hash. */
export function verifyEngine(system: System, installs: string): string {
  const windows = system === "win32-x64";
  const engine = join(installs, "engine", "prefix", "bin", windows ? "cad-engine.exe" : "cad-engine");
  const rev = sourcesOf(ROOT);
  // Windows's need not run where it is cross-built: the sources it names are looked for in it, as engine/setup.sh does.
  const names = existsSync(engine) && (windows ? readFileSync(engine).includes(rev) : run(engine, ["--version"]) === `cad-engine ${rev}`);
  if (!names) fail(`the engine in ${relative(ROOT, installs)} is not built from this checkout's sources: run ${windows ? "APP_SYSTEM=win-64 " : ""}pnpm setup:engine`);
  return rev;
}

/** Build the Node server and React page for the app. */
export function buildServer(stamp: string) {
  const built = spawnSync("pnpm", ["--dir", APP, "build"], { stdio: "inherit", env: { ...process.env, APP_COMMIT: stamp } });
  if (built.status !== 0) fail("the server did not build");
}

/** Copy the built server, public assets, and app license from `apps/product/.output` into `<dest>/app/`. */
export function stageApp(dest: string) {
  cpSync(join(APP, ".output", "server"), join(dest, "app", "server"), { recursive: true, verbatimSymlinks: true });
  cpSync(join(APP, ".output", "public"), join(dest, "app", "public"), { recursive: true, verbatimSymlinks: true });
  copyFileSync(join(ROOT, "LICENSE"), join(dest, "app", "LICENSE"));
}

/**
 * Copy static native deps into `<dest>/.cache`, prune the toolchain via
 * `toolchain/<system>.txt`, then slim what is left with
 * `scripts/slim-installs.sh`: pruned first, so the compilers it leaves out
 * are never stripped and signed.
 */
export function stageDeps(dest: string, system: System, installs: string): { files: number; bytes: number } {
  const parts = ["engine/toolchain", "build123d/python", "build123d/fonts", "build123d/docs.json", "build123d/.installed", "orcaslicer"];
  for (const part of parts) copy(join(installs, part), join(dest, ".cache", part));
  const left = toolchainKept(join(dest, ".cache"), readFileSync(join(import.meta.dirname, "toolchain", `${system}.txt`), "utf8"));
  run("bash", [join(ROOT, "scripts", "slim-installs.sh"), dest, system, installs]);
  return left;
}

/** The engine's tests' helper program (engine/CMakeLists.txt), which nothing in a pack runs. */
const STANDIN = ["standin", "standin.exe"];

/** Copy `engine/libraries` and `engine/prefix`, less its `STANDIN`, into `<dest>/.cache`, stripping engine binaries and optionally `engine/libraries`. */
export function stageEngine(dest: string, system: System, installs: string, stripLibs = true) {
  for (const part of ["engine/libraries", "engine/prefix"]) copy(join(installs, part), join(dest, ".cache", part));
  const binDir = join(dest, ".cache", "engine", "prefix", "bin");
  for (const name of STANDIN) rmSync(join(binDir, name), { force: true });
  const engineBins = system === "win32-x64" ? ["cad-engine.exe", "print-agpl.exe"] : ["cad-engine", "print-agpl"];
  if (system === "darwin-arm64") {
    for (const name of engineBins) {
      const p = join(binDir, name);
      if (!existsSync(p)) continue;
      // Bare strip removes non-dyld global C++ symbols on Mach-O executables; ad-hoc re-sign is required on arm64 so macOS does not SIGKILL it.
      run("/usr/bin/strip", [p]);
      run("/usr/bin/codesign", ["--force", "--sign", "-", p]);
    }
  } else {
    const stripBin = system === "win32-x64" ? join(installs, "cross", "bin", "llvm-strip") : join(installs, "engine", "toolchain", "bin", "x86_64-conda-linux-gnu-strip");
    if (existsSync(stripBin)) {
      for (const name of engineBins) {
        const p = join(binDir, name);
        if (existsSync(p)) spawnSync(stripBin, ["--strip-all", p], { stdio: "ignore" });
      }
    }
  }
  const libsDir = join(dest, ".cache", "engine", "libraries");
  if (!stripLibs || system === "win32-x64" || !existsSync(libsDir)) return;
  if (system === "darwin-arm64") {
    for (const f of walk(libsDir).files) {
      if (!f.endsWith(".dylib")) continue;
      const p = join(libsDir, f);
      spawnSync("/usr/bin/strip", ["-x", "-S", p], { stdio: "ignore" });
      spawnSync("/usr/bin/codesign", ["--force", "--sign", "-", p], { stdio: "ignore" });
    }
  } else {
    const stripBin = join(installs, "engine", "toolchain", "bin", "x86_64-conda-linux-gnu-strip");
    if (existsSync(stripBin)) {
      for (const f of walk(libsDir).files) {
        if (f.endsWith(".so") || f.includes(".so.")) spawnSync(stripBin, ["--strip-unneeded", join(libsDir, f)], { stdio: "ignore" });
      }
    }
  }
}

/** Materialize symlinks on Windows, or rewrite ELF/Mach-O search paths relative to `dir` (using `refCache` for cross-layer lookups). */
export function relocateTree(dir: string, system: System, refCache?: string): number {
  if (system === "win32-x64") {
    linksCopied(dir);
    return 0;
  }
  const macos = system === "darwin-arm64";
  let cut = 0;
  for (const f of walk(dir).files) {
    const path = join(dir, f);
    cut += macos ? Number(packedMachO(dir, path, refCache)) : rewriteSearchPaths(path, packed(dir, path, refCache));
  }
  return cut;
}

/** Collect toolchain (pruned to `stagedRoot` when provided) and Python build123d notices for `system`. */
export function depsNotices(system: System, installs: string, stagedRoot?: string): Notice[] {
  const shippedToolchain = stagedRoot ? join(stagedRoot, ".cache", "engine", "toolchain") : undefined;
  return [
    ...(system === "win32-x64" ? windowsLibraries(ROOT, installs) : condaNotices(join(installs, "engine", "toolchain"), "the engine's toolchain", shippedToolchain)),
    ...pythonNotices(ROOT, installs, system),
  ];
}

/** This system's pack, made from the checkout as it stands in .cache/runtime/<system>, and tried where it is for this system. */
async function make() {
  if (SYSTEM !== "linux-x64" && SYSTEM !== "darwin-arm64" && !(WINDOWS && process.platform === "linux"))
    fail(`the pack is made for linux-x64 and darwin-arm64, and win32-x64 on linux-x64, not ${SYSTEM}${WINDOWS ? ` on ${process.platform}` : ""} (README.md beside this file)`);
  const sys = SYSTEM as System;
  verifyEngine(sys, INSTALLS);
  const version = versionOf();
  say(`making ${sys}'s pack, version ${version}`);

  say("building the server");
  buildServer(version);

  const pack = join(OUT, sys);
  rmSync(pack, { recursive: true, force: true });
  // Stage engine before deps so slim-installs.sh strips engine/libraries together with toolchain and orcaslicer in one pass.
  stageEngine(pack, sys, INSTALLS, false);
  say("slimming the installs (scripts/slim-installs.sh)");
  const left = stageDeps(pack, sys, INSTALLS);
  say(`${left.files} files of the toolchain left out, ${megabytes(left.bytes)}, as toolchain/${sys}.txt says`);
  fetchPinnedNode(join(pack, "node"), sys);
  stageApp(pack);
  const cut = relocateTree(pack, sys);
  if (!WINDOWS) say(`search paths written as the pack's own in ${cut} programs and libraries${MACOS ? ", each signed again" : ""}`);

  const brand = brandInfo();
  const sources = { root: ROOT, installs: INSTALLS, system: sys, pack, version, repo: brand.repo };
  const allNotices = [...runtimeComponents(sources), ...npmNotices(APP, ROOT, join(pack, "app", "server")), ...depsNotices(sys, INSTALLS, pack), ...printComponents(sources)];
  writeNotices(pack, "THIRD_PARTY_NOTICES", `Third-party software notices for ${brand.name} ${version} (${sys})`, allNotices);
  say(`notices of ${allNotices.length} things of others written (THIRD_PARTY_NOTICES.txt)`);
  writeFileSync(join(pack, "runtime.json"), `${JSON.stringify(serverRuntime(version, COMMAND), null, 1)}\n`);
  const contents = contentsOf(pack);
  mkdirSync(join(pack, CONTENTS));
  writeFileSync(join(pack, CONTENTS, "runtime.json"), `${JSON.stringify(contents)}\n`);
  const { files, bytes } = walk(pack);
  say(`${relative(ROOT, pack)}: ${files.length} files, ${megabytes(bytes)}`);

  // Tried as the desktop starts it: a toolchain that lacks what a build asks for fails here. Windows's is tried on Windows. Then the pack checked as
  // its list says, which the try leaves as it was: what a Mac's server makes where it runs is made in the try's engine's folder (try.ts).
  if (WINDOWS) return say("not tried here: Windows's pack is tried on Windows");
  await tryPack(pack);
  const { wrong } = whole(pack);
  if (wrong.length) fail(`${relative(ROOT, pack)} is not as made after its try:\n  ${wrong.slice(0, 40).join("\n  ")}`);
  say(`${relative(ROOT, pack)} tried, and whole`);
}

/** The command line: what it was asked (README.md says each). */
async function main([command, target, ...rest]: string[]) {
  if (command === undefined) return make();
  if (command === "key") return say(makeSigningKey());
  if ((command !== "check" && command !== "try" && command !== "sign") || !target) return fail("usage: pnpm pack:runtime [key | check <pack or feed folder> [--key <public key>] | try <pack folder> | sign <feed folder>]");
  // From where pnpm was run, not the app's folder it runs the script in.
  const at = resolve(process.env.INIT_CWD ?? process.cwd(), target);
  if (command === "try") return tryPack(at);
  if (command === "sign") {
    if (!existsSync(PRIVATE_KEY)) fail(`no signing key at ${PRIVATE_KEY}: pnpm pack:runtime key makes it, once`);
    say(`signed ${join(target, signManifestDir(at, readFileSync(PRIVATE_KEY, "utf8")))}`);
    return;
  }
  const key = rest[0] === "--key" && rest[1] ? resolve(process.env.INIT_CWD ?? process.cwd(), rest[1]) : PUBLIC_KEY;
  if (existsSync(join(at, CONTENTS))) {
    const { wrong, extra } = whole(at);
    for (const e of extra) say(`not of the pack: ${e}`);
    if (wrong.length) fail(`${target} is not whole:\n  ${wrong.slice(0, 40).join("\n  ")}${wrong.length > 40 ? `\n  and ${wrong.length - 40} more` : ""}`);
    say(`${target} is whole`);
  } else {
    const wrong = checkManifestDir(at, readFileSync(key, "utf8"));
    if (wrong.length) fail(`${target}:\n  ${wrong.join("\n  ")}`);
    say(`${target} is signed by ${key}, its artifacts as manifest.json says`);
  }
}

// Run as a program, not as its test imports it.
if (import.meta.main)
  await main(process.argv.slice(2)).catch((e: unknown) => {
    console.error(`pack: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  });
