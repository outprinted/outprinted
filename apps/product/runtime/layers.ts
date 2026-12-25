import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";

import { electronShellHashFor, type ShellSource } from "@platform/desktop/electronPin.ts";
import type { AppRelease } from "@platform/desktop/release.ts";
import { type Descriptor, packTarGz, writeDescriptor } from "@platform/desktop/layers.ts";
import { type System, SYSTEMS } from "@platform/desktop/manifest.ts";
import { writeNotices } from "@platform/desktop/notices.ts";
import { readPin } from "@platform/desktop/pins.ts";
import { sourcesOf } from "../../../src/engine/build/sources.ts";
import { appAssetNotices, npmNotices, printComponents, runtimeComponents } from "./notices.ts";
import { feaNotices } from "./feaNotices.ts";
import { APP, brandInfo, buildServer, depsNotices, fetchPinnedNode, installsDirFor, linksCopied, relocateTree, run, stageApp, stageDeps, stageEngine, verifyEngine, walk } from "./pack.ts";
import { desktopVersion, NODE_PIN, ROOT } from "./pins.ts";
import { type SourceArchive, type StageSourcesOptions, stageSourceArchives } from "./sources.ts";

/**
 * Content-addressed layer builder for desktop releases:
 *
 *   node apps/product/runtime/layers.ts app <out-dir>                  # pure JS Node server + React UI
 *   node apps/product/runtime/layers.ts node <system> <out-dir>        # pinned Node binary
 *   node apps/product/runtime/layers.ts deps <system> <out-dir>        # Engine libs/Python build123d/OrcaSlicer
 *   node apps/product/runtime/layers.ts engine <system> <out-dir>      # cad-engine
 *   node apps/product/runtime/layers.ts fea <system> <out-dir>         # optional isolated Netgen/NGSolve FEA runtime
 *   node apps/product/runtime/layers.ts sources <out-dir> [--version]  # AGPL/GPL/LGPL source archives + SHA256SUMS (`source/*`)
 *
 * A layer goes into `<out-dir>/blobs/`, named by @platform/desktop/layers.ts `packTarGz`.
 * `computeSystemHashes(system)` computes deterministic 12-hex input hashes from tracked
 * repository pins and sources so CI checks R2 before waking runners or packing unchanged layers.
 * It is the app's release module (@platform/desktop/release.ts `AppRelease`), which the
 * shell's build, its smoke test and the publisher are given first:
 *
 *   node packages/desktop/build.ts apps/product/runtime/layers.ts shell --linux|--win|--mac --out <out-dir>
 *   node packages/desktop/try-report.ts apps/product/runtime/layers.ts
 *   node packages/desktop/publish.ts apps/product/runtime/layers.ts plan|upload-blobs|finalize ...
 */

interface SystemHashes {
  readonly shell: string;
  readonly node: string;
  readonly engine: string;
  readonly deps: string;
}

const say = (line: string) => console.log(`layers: ${line}`);

/** The Mac's hardened-runtime entitlements, the shell's (@platform/desktop/build.ts), which the engine's programs are signed with too. */
const ENTITLEMENTS = "packages/desktop/entitlements.mac.plist";

function hashFiles(paths: readonly string[]): string {
  const hash = createHash("sha256");
  const sorted = [...paths].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const rel of sorted) {
    const abs = join(ROOT, rel);
    if (!existsSync(abs)) throw new Error(`${rel}, which a layer's hash is of, is not there`);
    const st = lstatSync(abs);
    if (st.isDirectory()) {
      const nested = walk(abs).files.map((f) => `${rel}/${f}`);
      for (const child of nested) {
        hash.update(child).update("\0").update(readFileSync(join(ROOT, child))).update("\0");
      }
    } else if (st.isFile()) {
      hash.update(rel).update("\0").update(readFileSync(abs)).update("\0");
    }
  }
  return hash.digest("hex");
}

function nodeHashFor(system: System): string {
  const { version, line } = readPin(NODE_PIN, system);
  // v2, as the file its releases had of v1 on Linux is not the one they say it is: another hash packs it again.
  return createHash("sha256").update(`node-v2\0${version}\0${line}`).digest("hex").slice(0, 12);
}

function depsHashFor(system: System): string {
  const lock = { "linux-x64": "engine/linux-64.lock", "win32-x64": "engine/win-64.lock", "darwin-arm64": "engine/osx-arm64.lock" }[system];
  const files = [
    lock,
    "build123d/python.pin",
    "build123d/requirements.lock",
    "build123d/occt.pin",
    "build123d/stubs",
    "build123d/fonts.pin",
    "build123d/docs.py",
    "build123d/sizes.py",
    "build123d/links.py",
    "build123d/queries.py",
    "build123d/supports.py",
    "build123d/loads.py",
    "build123d/physics.py",
    "build123d/assembly.py",
    "build123d/setup.sh",
    "scripts/setup-helpers.sh",
    "scripts/orcaslicer/.orcaslicer-version",
    "scripts/orcaslicer/source.pin",
    "scripts/orcaslicer/setup.sh",
    "scripts/orcaslicer/orca-slicer-cli.c",
    "scripts/orcaslicer/stubs/empty.c",
    "scripts/orcaslicer/stubs/gstreamer.c",
    `apps/product/runtime/toolchain/${system}.txt`,
    "scripts/slim-installs.sh",
    "packages/desktop/elf.ts",
    "packages/desktop/macho.ts",
    "packages/desktop/notices.ts",
    "apps/product/runtime/notices.ts",
  ];
  return createHash("sha256").update(`deps-v1\0${system}\0`).update(hashFiles(files)).digest("hex").slice(0, 12);
}

function engineHashFor(system: System): string {
  const files = [
    "engine/manifold",
    "apps/product/runtime/node.pin",
    "src/fonts/space-grotesk-OFL.txt",
    "packages/agent/acp/marks-LICENSE",
    ...(system === "darwin-arm64" ? [ENTITLEMENTS] : []),
  ];
  return createHash("sha256")
    .update(`engine-v3\0${system}\0${depsHashFor(system)}\0${sourcesOf(ROOT)}\0`)
    .update(hashFiles(files))
    .digest("hex")
    .slice(0, 12);
}

/** Deterministic input hash for the optional isolated FEA runtime layer (Netgen + NGSolve); never alters core release hashes. */
export function feaHashFor(system: System): string {
  const files = [
    "build123d/python.pin",
    "build123d/fea/requirements.lock",
    "build123d/fea/sources.pin",
    "build123d/fea/setup.sh",
    "packages/desktop/elf.ts",
    "packages/desktop/macho.ts",
    "packages/desktop/notices.ts",
    "apps/product/runtime/feaNotices.ts",
  ];
  return createHash("sha256").update(`fea-v1\0${system}\0`).update(hashFiles(files)).digest("hex").slice(0, 12);
}

/**
 * What the desktop shell is built from: the app's folder, what it tells the
 * shell of itself (desktop/shell.ts), the checkout's LICENSE and copyright
 * notice, what the Mac is told of it, and the measuring sheet, whose done
 * photos' paths the phone's door lets in (desktop/phone.ts `letIn`, sheet.ts
 * `photoPath`).
 */
export const SOURCE: ShellSource = {
  root: ROOT,
  app: "apps/product",
  shell: "apps/product/desktop/shell.ts",
  license: "LICENSE",
  copyright: "Copyright (C) 2026 Aner Cohen",
  mac: {
    category: "public.app-category.graphics-design",
    // Asked the first time the chat's mic is pressed.
    microphone: `${brandInfo().name} uses your microphone when you dictate or start a live voice conversation.`,
  },
  madeWith: ["src/cad/measure/sheet.ts"],
};

export const VERSION = desktopVersion();

export const stageSources: AppRelease["stageSources"] = (out, version) => stageSourceArchives(out, { root: ROOT, version });

export async function computeSystemHashes(system: System): Promise<SystemHashes> {
  return {
    shell: await electronShellHashFor(system, SOURCE),
    node: nodeHashFor(system),
    engine: engineHashFor(system),
    deps: depsHashFor(system),
  };
}

export async function computeOptionalHashes(system: System): Promise<{ readonly fea: string }> {
  return { fea: feaHashFor(system) };
}

function packLayer(stage: string, outDir: string, kind: "app" | "node" | "deps" | "engine", system: System | undefined, hash: string): Descriptor {
  const artifact = packTarGz(stage, outDir, system ? `${kind}-${system}` : kind, hash);
  rmSync(stage, { recursive: true, force: true });
  const desc: Descriptor = system ? { kind, system, artifact } : { kind, artifact };
  writeDescriptor(outDir, desc);
  say(`packed ${artifact.file} (${(artifact.size / 1e6).toFixed(1)} MB)`);
  return desc;
}

/** Build the platform-independent app layer (Node server + React UI + server npm notices, zero symlinks). */
function buildAppLayer(outDir: string): Descriptor {
  const stamp = `${desktopVersion()}-${run("git", ["rev-parse", "HEAD"]).slice(0, 12)}`;
  say(`building platform-independent app layer (${stamp})`);
  buildServer(stamp);

  const stage = join(outDir, ".stage-app");
  rmSync(stage, { recursive: true, force: true });
  stageApp(stage);
  // Materialize any symlinks so Windows tar.exe extracts without admin privileges.
  linksCopied(stage);

  writeNotices(stage, "THIRD_PARTY_NOTICES", `Third-party software notices for ${brandInfo().name} app (${stamp})`, [...npmNotices(APP, ROOT, join(stage, "app", "server")), ...appAssetNotices(ROOT)]);

  const treeHash = createHash("sha256");
  for (const rel of walk(stage).files) {
    treeHash.update(rel.split(sep).join("/")).update("\0").update(readFileSync(join(stage, rel))).update("\0");
  }
  return packLayer(stage, outDir, "app", undefined, treeHash.digest("hex").slice(0, 12));
}

/** Pack pinned Node binary for `system`. */
function buildNodeLayer(system: System, outDir: string): Descriptor {
  const stage = join(outDir, `.stage-node-${system}`);
  rmSync(stage, { recursive: true, force: true });
  fetchPinnedNode(join(stage, "node"), system);
  return packLayer(stage, outDir, "node", system, nodeHashFor(system));
}

/** Pack static native dependencies (engine runtime libs, Python build123d, fonts, OrcaSlicer) for `system`. */
function buildDepsLayer(system: System, outDir: string): Descriptor {
  const hash = depsHashFor(system);
  const installs = installsDirFor(system);
  const stage = join(outDir, `.stage-deps-${system}`);
  rmSync(stage, { recursive: true, force: true });

  const left = stageDeps(stage, system, installs);
  say(`deps (${system}): slimmed ${left.files} files (${Math.round(left.bytes / 1e6)} MB)`);
  const cut = relocateTree(stage, system, installs);
  if (system !== "win32-x64") say(`deps (${system}): rewrote search paths in ${cut} files`);

  const brand = brandInfo();
  const sources = { root: ROOT, installs, system, pack: stage, version: hash, repo: brand.repo };
  writeNotices(join(stage, "notices"), "THIRD_PARTY_NOTICES-deps", `Third-party software notices for ${brand.name} dependencies (${system})`, [...depsNotices(system, installs, stage), ...printComponents(sources)]);
  return packLayer(stage, outDir, "deps", system, hash);
}

/** Pack compiled CAD engine (`cad-engine` + `engine/libraries`) for `system`. */
function buildEngineLayer(system: System, outDir: string): Descriptor {
  const hash = engineHashFor(system);
  const installs = installsDirFor(system);
  const rev = verifyEngine(system, installs);

  const stage = join(outDir, `.stage-engine-${system}`);
  rmSync(stage, { recursive: true, force: true });
  stageEngine(stage, system, installs);
  const cut = relocateTree(stage, system, installs);
  if (system !== "win32-x64") say(`engine (${system}): rewrote search paths in ${cut} files`);
  const macSignIdentity = system === "darwin-arm64" && process.platform === "darwin" ? process.env.APPLE_SIGN_IDENTITY?.trim() : undefined;
  if (macSignIdentity) {
    // Hardened runtime engine binaries load ad-hoc-signed dylibs from the deps layer (e.g. libtbb), so they need disable-library-validation.
    const entitlements = join(ROOT, ENTITLEMENTS);
    for (const bin of ["cad-engine", "print-agpl"]) {
      const target = join(stage, ".cache", "engine", "prefix", "bin", bin);
      if (existsSync(target)) {
        execFileSync("/usr/bin/codesign", ["--force", "--options", "runtime", "--timestamp", "--entitlements", entitlements, "--sign", macSignIdentity, target], { stdio: "inherit" });
      }
    }
    say("engine (darwin-arm64): signed native engine binaries with Developer ID");
  }

  // Provide Node's LICENSE for runtimeComponents() notice collection without bundling Node in engine.
  const tmpNode = join(outDir, `.stage-node-lic-${system}`);
  rmSync(tmpNode, { recursive: true, force: true });
  fetchPinnedNode(join(tmpNode, "node"), system);
  const brand = brandInfo();
  const sources = { root: ROOT, installs, system, pack: tmpNode, version: rev, repo: brand.repo };
  const engineNotices = runtimeComponents(sources);
  rmSync(tmpNode, { recursive: true, force: true });
  writeNotices(join(stage, "notices"), "THIRD_PARTY_NOTICES-engine", `Third-party software notices for ${brand.name} engine (${system})`, engineNotices);
  return packLayer(stage, outDir, "engine", system, hash);
}

/** Bundle `libquadmath.so.0` beside `ngsolve_openblas`'s `libgfortran` (whose RPATH is `$ORIGIN/.`) so Linux FEA runs on stock Ubuntu without `libquadmath0`. */
function bundleLinuxQuadmath(stage: string) {
  const libDir = join(stage, ".cache", "fea", "python", "lib");
  if (!existsSync(libDir)) return;
  const pyDir = readdirSync(libDir).find((d) => /^python\d+\.\d+$/.test(d));
  if (!pyDir) return;
  const blasDir = join(libDir, pyDir, "site-packages", "ngsolve_openblas");
  if (!existsSync(blasDir)) return;
  const files = readdirSync(blasDir);
  if (!files.some((f) => /^libgfortran/i.test(f)) || files.some((f) => /^libquadmath\.so\.0$/i.test(f))) return;
  const candidates = [
    join(ROOT, ".cache", "engine", "toolchain", "lib", "libquadmath.so.0"),
    "/usr/lib/x86_64-linux-gnu/libquadmath.so.0",
    "/lib/x86_64-linux-gnu/libquadmath.so.0",
    "/usr/lib64/libquadmath.so.0",
    "/usr/lib/libquadmath.so.0",
  ];
  const found = candidates.find((p) => existsSync(p));
  if (!found) {
    throw new Error("libquadmath.so.0 not found (required by ngsolve_openblas/libgfortran on Linux): install libquadmath0");
  }
  copyFileSync(found, join(blasDir, "libquadmath.so.0"));
  say(`fea (linux-x64): bundled libquadmath.so.0 from ${found}`);
}

/** Pack optional isolated FEA Python runtime (`.cache/fea`) for `system` into `<outDir>/blobs/fea-<system>-...tar.gz`. */
function buildFeaLayer(system: System, outDir: string) {
  const hash = feaHashFor(system);
  const installs = installsDirFor(system);
  const feaSrc = join(installs, "fea");
  if (!existsSync(join(feaSrc, ".installed")) || !existsSync(join(feaSrc, "python"))) {
    throw new Error(`optional FEA runtime is not installed in ${feaSrc}: run ${system === "win32-x64" ? "APP_SYSTEM=win-64 " : ""}pnpm setup:fea`);
  }
  const stage = join(outDir, `.stage-fea-${system}`);
  rmSync(stage, { recursive: true, force: true });
  for (const part of ["python", ".installed"]) {
    const dest = join(stage, ".cache", "fea", part);
    mkdirSync(dirname(dest), { recursive: true });
    run("cp", ["-a", join(feaSrc, part), dest]);
  }
  if (system === "linux-x64") bundleLinuxQuadmath(stage);
  if (system === "win32-x64") linksCopied(stage);
  const cut = relocateTree(stage, system, installs);
  if (system !== "win32-x64") say(`fea (${system}): rewrote search paths in ${cut} files`);
  const brand = brandInfo();
  writeNotices(join(stage, "notices"), "THIRD_PARTY_NOTICES-fea", `Third-party software notices for ${brand.name} optional FEA runtime (${system})`, feaNotices(ROOT, join(stage, ".cache"), system, brand.repo));
  const artifact = packTarGz(stage, outDir, `fea-${system}`, hash);
  rmSync(stage, { recursive: true, force: true });
  const desc: Descriptor = { kind: "fea", system, artifact };
  writeDescriptor(outDir, desc);
  say(`packed ${artifact.file} (${(artifact.size / 1e6).toFixed(1)} MB)`);
  return desc;
}

function parseSystem(arg: string | undefined): System {
  if (arg && (SYSTEMS as readonly string[]).includes(arg)) return arg as System;
  throw new Error(`expected system (${SYSTEMS.join("|")}), got ${String(arg)}`);
}

if (import.meta.main) {
  const [cmd, ...rest] = process.argv.slice(2);
  const cwd = process.env.INIT_CWD ?? process.cwd();
  try {
    if (cmd === "app") {
      if (!rest[0]) throw new Error("usage: layers.ts app <out-dir>");
      buildAppLayer(resolve(cwd, rest[0]));
    } else if (cmd === "node") {
      if (!rest[1]) throw new Error("usage: layers.ts node <system> <out-dir>");
      buildNodeLayer(parseSystem(rest[0]), resolve(cwd, rest[1]));
    } else if (cmd === "deps") {
      if (!rest[1]) throw new Error("usage: layers.ts deps <system> <out-dir>");
      buildDepsLayer(parseSystem(rest[0]), resolve(cwd, rest[1]));
    } else if (cmd === "engine") {
      if (!rest[1]) throw new Error("usage: layers.ts engine <system> <out-dir>");
      buildEngineLayer(parseSystem(rest[0]), resolve(cwd, rest[1]));
    } else if (cmd === "fea") {
      if (!rest[1]) throw new Error("usage: layers.ts fea <system> <out-dir>");
      buildFeaLayer(parseSystem(rest[0]), resolve(cwd, rest[1]));
    } else if (cmd === "sources") {
      if (!rest[0]) throw new Error("usage: layers.ts sources <out-dir> [--version <ver>]");
      const versionIdx = rest.indexOf("--version");
      const version = versionIdx >= 0 ? rest[versionIdx + 1] : undefined;
      const opts: StageSourcesOptions = version ? { version } : {};
      const archives: SourceArchive[] = await stageSourceArchives(resolve(cwd, rest[0]), opts);
      for (const a of archives) say(`staged ${a.file} (${(a.size / 1e6).toFixed(2)} MB, ${a.sha256.slice(0, 12)})`);
    } else {
      throw new Error("usage: layers.ts <app|node|deps|engine|fea|sources> ...");
    }
  } catch (error) {
    console.error(`layers: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
