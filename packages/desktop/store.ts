import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { serverRuntime } from "./contract.ts";
import { downloadArtifact } from "./feed.ts";
import { runtimePaths } from "./home.ts";
import type { Artifact, InstalledState, ReleaseManifest, System } from "./manifest.ts";
import type { Pack, PackProgress } from "./runtime.ts";

/**
 * Local content-addressed layer store under `<home>/store/`:
 *
 *   store/
 *     app/<appHash>/            # The server and its pages (`app/server`, `app/public`)
 *     node/<nodeHash>/          # Pinned Node binary (`node/bin/node` or `node/node.exe`)
 *     engine/<engineHash>/      # The engine layer's `.cache/` folders: the app's native program
 *     deps/<depsHash>/          # The deps layer's `.cache/` folders: what that program runs with
 *     fea/<feaHash>/            # Optional Netgen/NGSolve FEA packages layer (`.cache/fea/site-packages`)
 *     native/<engine>-<deps>/   # Assembled APP_ROOT (`.cache/`), zero-copy linked from `deps/` and `engine/`
 *     current.json              # Active InstalledState snapshot
 *     active-node               # Absolute path to the active Node binary
 *
 * When only `app` changes (the common JS/UI release), `native/<engine>-<deps>/`
 * is untouched on disk: zero Gatekeeper re-scans and zero
 * re-extraction of native toolchains.
 */

export type LayerKind = "app" | "node" | "engine" | "deps" | "fea";

const READY_MARKER = ".ready";

export function storePaths(home: string) {
  const root = runtimePaths(home).store;
  return {
    root,
    current: NodePath.join(root, "current.json"),
    activeNode: NodePath.join(root, "active-node"),
    downloads: NodePath.join(root, "downloads"),
    kindDir: (kind: LayerKind) => NodePath.join(root, kind),
    layer: (kind: LayerKind, hash: string) => NodePath.join(root, kind, hash),
    nativeRoot: NodePath.join(root, "native"),
    native: (engineHash: string, depsHash: string) => NodePath.join(root, "native", `${engineHash}-${depsHash}`),
  };
}

function nodeBinaryIn(nodeDir: string, platform: string = process.platform): string {
  return platform === "win32" ? NodePath.join(nodeDir, "node", "node.exe") : NodePath.join(nodeDir, "node", "bin", "node");
}

function isLayerReady(dir: string): boolean {
  return NodeFS.existsSync(NodePath.join(dir, READY_MARKER));
}

/** Extract the active Node layer hash from `<home>/store/active-node`, if present. */
export function readActiveNodeHash(home: string): string | undefined {
  try {
    const line = NodeFS.readFileSync(storePaths(home).activeNode, "utf8").replace(/^\uFEFF/, "").trim().replaceAll("\\", "/");
    return /(?:^|\/)store\/node\/([0-9a-f]{8,64})\//.exec(line)?.[1];
  } catch {
    return undefined;
  }
}

export function readInstalled(home: string): InstalledState | undefined {
  try {
    const raw = JSON.parse(NodeFS.readFileSync(storePaths(home).current, "utf8")) as Partial<InstalledState>;
    if (
      raw.schema === 1 &&
      typeof raw.version === "string" &&
      typeof raw.system === "string" &&
      typeof raw.app === "string" &&
      typeof raw.shell === "string" &&
      typeof raw.node === "string" &&
      typeof raw.engine === "string" &&
      typeof raw.deps === "string" &&
      (raw.fea === undefined || typeof raw.fea === "string")
    ) {
      return raw as InstalledState;
    }
  } catch {
    // Not installed in the layer store yet.
  }
  return undefined;
}

export function writeActiveNode(home: string, nodeHash: string, platform: string = process.platform): void {
  const paths = storePaths(home);
  NodeFS.mkdirSync(paths.root, { recursive: true });
  const nodeBin = nodeBinaryIn(paths.layer("node", nodeHash), platform);
  if (!NodeFS.existsSync(nodeBin)) return;
  const tmpNode = `${paths.activeNode}.${process.pid}.tmp`;
  NodeFS.writeFileSync(tmpNode, `${nodeBin}\n`, "utf8");
  NodeFS.renameSync(tmpNode, paths.activeNode);
}

export function writeInstalled(home: string, state: InstalledState, platform: string = process.platform): void {
  const paths = storePaths(home);
  writeActiveNode(home, state.node, platform);
  const tmp = `${paths.current}.${process.pid}.tmp`;
  NodeFS.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  NodeFS.renameSync(tmp, paths.current);
}

/** Run `tar -xzf` asynchronously without blocking Electron's main-process event loop. */
function runTar(tar: string, args: readonly string[], archive: string, timeoutMs = 10 * 60_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = NodeChildProcess.spawn(tar, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let output = "";
    const collect = (chunk: Buffer) => {
      if (output.length < 8_192) output += chunk.toString("utf8");
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      if (code === 0) return resolve();
      const why = timedOut ? "timed out" : String(code ?? signal);
      reject(new Error(`tar -xzf ${NodePath.basename(archive)} failed (${why}): ${output.trim()}`));
    });
  });
}

/** Extract a `.tar.gz` archive atomically into `destDir` using the OS's stock `tar` (Linux, macOS, Windows 10/11). */
export async function extractTarGz(archive: string, destDir: string): Promise<void> {
  await NodeFS.promises.mkdir(NodePath.dirname(destDir), { recursive: true });
  const partial = `${destDir}.${process.pid}.${NodeCrypto.randomBytes(4).toString("hex")}.partial`;
  await NodeFS.promises.rm(partial, { recursive: true, force: true });
  await NodeFS.promises.mkdir(partial, { recursive: true });
  try {
    const tar = process.platform === "win32" ? NodePath.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";
    await runTar(tar, ["-xzf", archive, "-C", partial], archive);
    await NodeFS.promises.writeFile(NodePath.join(partial, READY_MARKER), "ok\n", "utf8");
    await NodeFS.promises.rm(destDir, { recursive: true, force: true });
    await NodeFS.promises.rename(partial, destDir);
  } catch (error) {
    await NodeFS.promises.rm(partial, { recursive: true, force: true });
    throw error;
  }
}

const MERGE_CONCURRENCY = 16;

async function runBounded(tasks: ReadonlyArray<() => Promise<void>>, limit: number): Promise<void> {
  const workers = Math.min(limit, tasks.length);
  let next = 0;
  let aborted = false;
  let hasError = false;
  let firstError: unknown;
  await Promise.allSettled(
    Array.from({ length: workers }, async () => {
      while (!aborted && next < tasks.length) {
        const index = next++;
        try {
          await tasks[index]!();
        } catch (error) {
          if (!hasError) {
            hasError = true;
            firstError = error;
          }
          aborted = true;
          return;
        }
      }
    }),
  );
  if (hasError) throw firstError;
}

/** Merge `src` tree into `dest` asynchronously without duplicating bytes on disk (APFS clone on macOS, hardlinks on Linux/Windows). */
async function mergeTree(src: string, dest: string, platform: string): Promise<void> {
  let rootEntries: string[];
  try {
    rootEntries = await NodeFS.promises.readdir(src);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  await NodeFS.promises.mkdir(dest, { recursive: true });
  if (platform === "darwin") {
    for (const entry of rootEntries) {
      if (entry === READY_MARKER) continue;
      const from = NodePath.join(src, entry);
      const to = NodePath.join(dest, entry);
      const st = await NodeFS.promises.lstat(from);
      const toIsDir = st.isDirectory() && (await NodeFS.promises.lstat(to).then((s) => s.isDirectory(), () => false));
      if (toIsDir) {
        await mergeTree(from, to, platform);
      } else {
        await NodeFS.promises.rm(to, { recursive: true, force: true });
        await NodeFS.promises.cp(from, to, { recursive: true, verbatimSymlinks: true, mode: NodeFS.constants.COPYFILE_FICLONE });
      }
    }
    return;
  }

  const dirs: Array<[string, string]> = [[src, dest]];
  const batch: Array<() => Promise<void>> = [];
  const flush = async () => {
    if (batch.length === 0) return;
    const work = batch.splice(0, batch.length);
    await runBounded(work, MERGE_CONCURRENCY);
  };

  while (dirs.length > 0) {
    const [curSrc, curDest] = dirs.pop()!;
    await NodeFS.promises.mkdir(curDest, { recursive: true });
    const entries = curSrc === src ? rootEntries : await NodeFS.promises.readdir(curSrc);
    for (const entry of entries) {
      if (entry === READY_MARKER) continue;
      const from = NodePath.join(curSrc, entry);
      const to = NodePath.join(curDest, entry);
      const st = await NodeFS.promises.lstat(from);
      if (st.isDirectory()) {
        dirs.push([from, to]);
      } else if (st.isSymbolicLink()) {
        batch.push(async () => {
          await NodeFS.promises.rm(to, { recursive: true, force: true });
          await NodeFS.promises.symlink(await NodeFS.promises.readlink(from), to);
        });
      } else if (st.isFile()) {
        batch.push(async () => {
          await NodeFS.promises.rm(to, { recursive: true, force: true });
          try {
            await NodeFS.promises.link(from, to);
          } catch {
            await NodeFS.promises.copyFile(from, to);
          }
        });
      }
      if (batch.length >= 64) await flush();
    }
  }
  await flush();
}

/** Assemble `<home>/store/native/<engineHash>-<depsHash>/` if not already assembled. */
async function assembleNative(home: string, engineHash: string, depsHash: string, platform: string = process.platform): Promise<string> {
  const paths = storePaths(home);
  const target = paths.native(engineHash, depsHash);
  if (!isLayerReady(target)) {
    await NodeFS.promises.mkdir(paths.nativeRoot, { recursive: true });
    const partial = `${target}.${process.pid}.${NodeCrypto.randomBytes(4).toString("hex")}.partial`;
    await NodeFS.promises.rm(partial, { recursive: true, force: true });
    try {
      await mergeTree(paths.layer("deps", depsHash), partial, platform);
      await mergeTree(paths.layer("engine", engineHash), partial, platform);
      await NodeFS.promises.writeFile(NodePath.join(partial, READY_MARKER), "ok\n", "utf8");
      await NodeFS.promises.rm(target, { recursive: true, force: true });
      await NodeFS.promises.rename(partial, target);
    } catch (error) {
      await NodeFS.promises.rm(partial, { recursive: true, force: true });
      throw error;
    }
  }
  return target;
}

/** Build the runtime `Pack` descriptor for an already-installed store state. */
export function packFromStore(home: string, state: InstalledState, platform: string = process.platform): Pack | undefined {
  const paths = storePaths(home);
  const appDir = paths.layer("app", state.app);
  const nodeDir = paths.layer("node", state.node);
  const nativeDir = paths.native(state.engine, state.deps);
  const nodeBin = nodeBinaryIn(nodeDir, platform);
  const serverEntry = NodePath.join(appDir, "app", "server", "index.mjs");
  if (!isLayerReady(appDir) || !isLayerReady(nativeDir) || !NodeFS.existsSync(serverEntry)) return undefined;
  const hasPinnedNode = NodeFS.existsSync(nodeBin);
  const program = hasPinnedNode ? nodeBin : process.execPath;
  const runAsNode = !hasPinnedNode && Boolean(process.versions.electron);
  const runtime = serverRuntime(`${state.version}-${state.app}`, [program, serverEntry], runAsNode ? { ELECTRON_RUN_AS_NODE: "1" } : {});
  return { dir: nativeDir, runtime };
}

export interface SyncLayersInput {
  readonly home: string;
  readonly feed: string;
  readonly manifest: ReleaseManifest;
  readonly system: System;
  readonly platform?: string;
  /** Whether `node` is fetched too, as it is unless this is false (an update whose release did not change it), missing or not. */
  readonly includeNode?: boolean;
  readonly log: (line: string) => void;
  readonly progress?: (progress: PackProgress) => void;
}

/**
 * Download and extract only the missing layers (`app`, `engine`, `deps`, and optionally `node`)
 * for `manifest` into `<home>/store/`, assemble the native root, and return the ready `Pack`.
 */
export async function syncLayers(input: SyncLayersInput): Promise<{ pack: Pack; downloaded: number }> {
  const platform = input.platform ?? process.platform;
  const sys = input.manifest.systems[input.system];
  if (!sys) throw new Error(`release ${input.manifest.version} has no build for ${input.system}`);
  const paths = storePaths(input.home);
  NodeFS.mkdirSync(paths.downloads, { recursive: true });

  const candidates: Array<{ kind: LayerKind; artifact: Artifact }> = [
    ...(input.includeNode !== false ? [{ kind: "node" as const, artifact: sys.node }] : []),
    { kind: "deps", artifact: sys.deps },
    { kind: "engine", artifact: sys.engine },
    { kind: "app", artifact: input.manifest.app },
  ];
  const missing = candidates.filter(({ kind, artifact }) => !isLayerReady(paths.layer(kind, artifact.hash)));
  const totalBytes = missing.reduce((sum, item) => sum + item.artifact.size, 0);

  if (missing.length > 0) {
    input.log(`downloading ${missing.length} layer(s) for ${input.manifest.version} (${Math.round(totalBytes / 1e6)} MB): ${missing.map((m) => m.kind).join(", ")}`);
  }

  let doneBytes = 0;
  for (let i = 0; i < missing.length; i++) {
    const item = missing[i]!;
    const archive = NodePath.join(paths.downloads, `${item.kind}-${item.artifact.hash}.tar.gz`);
    await downloadArtifact(input.feed, item.artifact, archive, (received) => {
      input.progress?.({ phase: "downloading", version: input.manifest.version, received: doneBytes + received, total: totalBytes });
    });
    doneBytes += item.artifact.size;
    input.progress?.({ phase: "unpacking", version: input.manifest.version, received: i, total: missing.length });
    try {
      await extractTarGz(archive, paths.layer(item.kind, item.artifact.hash));
    } finally {
      await NodeFS.promises.rm(archive, { force: true });
    }
  }
  if (missing.length > 0) {
    input.progress?.({ phase: "unpacking", version: input.manifest.version, received: missing.length, total: missing.length });
  }

  await assembleNative(input.home, sys.engine.hash, sys.deps.hash, platform);
  const existing = readInstalled(input.home);
  const state: InstalledState = {
    schema: 1,
    version: input.manifest.version,
    system: input.system,
    app: input.manifest.app.hash,
    shell: existing?.shell ?? sys.shell.hash,
    node: sys.node.hash,
    engine: sys.engine.hash,
    deps: sys.deps.hash,
    ...(existing?.fea ? { fea: existing.fea } : {}),
  };
  const pack = packFromStore(input.home, state, platform);
  if (!pack) throw new Error(`store layers for ${input.manifest.version} are incomplete after extraction`);
  return { pack, downloaded: totalBytes };
}

interface SyncOptionalLayerInput {
  readonly home: string;
  readonly feed: string;
  readonly manifest: ReleaseManifest;
  readonly system: System;
  readonly platform?: string;
  readonly log: (line: string) => void;
  readonly progress?: (progress: PackProgress) => void;
}

/**
 * Download, verify, and unpack the optional FEA packages layer (`systems[system].fea`)
 * into `<home>/store/fea/<hash>/`, updating `current.json` when installed.
 */
export async function syncOptionalFeaLayer(input: SyncOptionalLayerInput): Promise<{ dir: string; hash: string; downloaded: number }> {
  const artifact = input.manifest.systems[input.system]?.fea;
  if (!artifact) throw new Error(`release ${input.manifest.version} has no optional FEA layer for ${input.system}`);
  const paths = storePaths(input.home);
  const targetDir = paths.layer("fea", artifact.hash);
  let downloaded = 0;

  if (!isLayerReady(targetDir)) {
    NodeFS.mkdirSync(paths.downloads, { recursive: true });
    input.log(`downloading optional fea layer for ${input.manifest.version} (${Math.round(artifact.size / 1e6)} MB)`);
    const archive = NodePath.join(paths.downloads, `fea-${artifact.hash}.tar.gz`);
    await downloadArtifact(input.feed, artifact, archive, (received) => {
      input.progress?.({ phase: "downloading", version: input.manifest.version, received, total: artifact.size });
    });
    input.progress?.({ phase: "unpacking", version: input.manifest.version, received: 0, total: 1 });
    try {
      await extractTarGz(archive, targetDir);
    } finally {
      await NodeFS.promises.rm(archive, { force: true });
    }
    input.progress?.({ phase: "unpacking", version: input.manifest.version, received: 1, total: 1 });
    downloaded = artifact.size;
  }

  const installed = readInstalled(input.home);
  if (installed && installed.fea !== artifact.hash) {
    writeInstalled(input.home, { ...installed, fea: artifact.hash }, input.platform ?? process.platform);
  }
  return { dir: targetDir, hash: artifact.hash, downloaded };
}

/** Remove superseded layer directories while keeping everything referenced by `keep` (and optional `alsoKeep`). */
export function pruneStore(home: string, keep: InstalledState, alsoKeep?: Partial<InstalledState>): void {
  const paths = storePaths(home);
  const prune = (dir: string, retained: Set<string>) => {
    if (!NodeFS.existsSync(dir)) return;
    for (const entry of NodeFS.readdirSync(dir)) {
      if (retained.has(entry)) continue;
      try {
        NodeFS.rmSync(NodePath.join(dir, entry), { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {
        // Locked by an outgoing process or scanner on Windows; cleaned up on the next start.
      }
    }
  };
  const keepSet = (a: string, b?: string) => new Set([a, ...(b ? [b] : [])]);
  prune(paths.kindDir("app"), keepSet(keep.app, alsoKeep?.app));
  prune(paths.kindDir("node"), keepSet(keep.node, alsoKeep?.node));
  prune(paths.kindDir("engine"), keepSet(keep.engine, alsoKeep?.engine));
  prune(paths.kindDir("deps"), keepSet(keep.deps, alsoKeep?.deps));
  const feaKeep = new Set([...(keep.fea ? [keep.fea] : []), ...(alsoKeep?.fea ? [alsoKeep.fea] : [])]);
  if (feaKeep.size > 0) prune(paths.kindDir("fea"), feaKeep);
  const nativeKeep = new Set([`${keep.engine}-${keep.deps}`]);
  if (alsoKeep?.engine && alsoKeep?.deps) nativeKeep.add(`${alsoKeep.engine}-${alsoKeep.deps}`);
  prune(paths.nativeRoot, nativeKeep);
}
