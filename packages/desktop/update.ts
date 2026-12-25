import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { downloadArtifact, errorReason, readManifest } from "./feed.ts";
import { envValue, readJson, runtimePaths, writeJson } from "./home.ts";
import { type InstalledState, type ManifestDiff, NO_UPDATE, type ReleaseManifest, type System, diffManifest } from "./manifest.ts";
import type { UpdateState } from "./protocol.ts";
import { alive } from "./sidecar.ts";
import { extractTarGz, pruneStore, readActiveNodeHash, readInstalled, storePaths, syncLayers, writeActiveNode, writeInstalled } from "./store.ts";
import { compareVersions } from "./version.ts";

/**
 * Self-updater driven by the single Ed25519-signed `manifest.json`:
 *
 * - Checks every 4 hours (and on startup / when a page asks), every 10 minutes while the server does not answer.
 * - Says where it stands (`changed`) for the app's pages alone, which show it and ask for what is next.
 * - Downloads only the layers whose hash changed (`app`, `engine`, `deps`, `node`, `shell`),
 *   a remote backend's (WSL's) into its own store, all verified and unpacked while the server
 *   goes on running: an update is ready only then, so installing it only switches.
 * - Applies JS/engine/deps-only updates via in-process server hot-swap (shell stays up).
 * - Applies rare `shell`/`node` updates via atomic shell directory swap (macOS `.app`,
 *   Linux install dir, Windows post-exit directory swap) and detached relaunch.
 * - Asks whether an agent turn runs once the download is done, right before the switch, and
 *   defers a manual install while one does unless told to stop it.
 */

const CHECK_EVERY_MS = 4 * 60 * 60_000;
/** While the server does not answer: the release that fixes it is taken within minutes of its publishing. */
const UNANSWERED_CHECK_EVERY_MS = 10 * 60_000;
const QUIET_INPUT_MS = 10 * 60_000;
/** Backoff after a shell restart-update did not stick (e.g. locked install folder) so the old shell never loops. */
const SHELL_RETRY_BACKOFF_MS = [15 * 60_000, 60 * 60_000, 4 * 60 * 60_000, 24 * 60 * 60_000];
/** Backoff after a background check/download error so `tick()` does not hammer the feed every minute. */
const ERROR_RETRY_BACKOFF_MS = [5 * 60_000, 15 * 60_000, 60 * 60_000, 4 * 60 * 60_000];

export interface Activity {
  readonly turns: number;
  readonly inputAgoMs: number | null;
}

export const isQuiet = (a: Activity) => a.turns === 0 && (a.inputAgoMs === null || a.inputAgoMs >= QUIET_INPUT_MS);

export async function askActivity(origin: string, fetcher: typeof fetch = fetch): Promise<Activity | null> {
  const ask = async (path: string): Promise<unknown> => {
    const answer = await fetcher(`${origin}${path}`, { signal: AbortSignal.timeout(10_000) });
    if (answer.status === 404) return {};
    if (!answer.ok) throw new Error(`${path} answered ${answer.status}`);
    return answer.json();
  };
  try {
    const [busy, quiet] = (await Promise.all([ask("/api/busy"), ask("/api/quiet")])) as [{ turns?: unknown }, { inputAgoMs?: unknown }];
    return { turns: typeof busy.turns === "number" ? busy.turns : 0, inputAgoMs: typeof quiet.inputAgoMs === "number" ? quiet.inputAgoMs : null };
  } catch {
    return null;
  }
}

export interface Updater {
  readonly tick: () => Promise<void>;
  readonly checkNow: () => Promise<void>;
  /** Install the update there is: at once, or, unless it is to `stopTurn`, once no agent's turn runs. */
  readonly installNow: (stopTurn?: boolean) => Promise<void>;
  /** The server runs in another place now, which may be of another version: what was found for the one before is forgotten, and looked for again. An update asked for goes on being. */
  readonly moved: () => Promise<void>;
  readonly state: () => UpdateState;
}

interface RemoteBackend {
  readonly system: System;
  readonly installed?: InstalledState;
  /** Fetches a release's layers where the backend runs, beside the server running there: `onHotSwap` or the next start only switches to them. */
  readonly prepare: (manifest: ReleaseManifest) => Promise<void>;
}

export interface UpdaterInput {
  readonly feed: string;
  readonly home: string;
  readonly system: System;
  readonly platform?: string;
  readonly tray: string;
  /** Process IDs the detached relaunch helper waits to exit before starting the updated tray. */
  readonly waitPids?: readonly number[];
  /** Optional log file where the detached relaunch helper appends any spawn error. */
  readonly logFile?: string;
  readonly currentVersion: () => string;
  /** The shell that runs; none where the app was started without one (core.ts `headless`), which takes a release's other layers alone, its Node too, and never restarts for them. */
  readonly shellHash: () => string | undefined;
  readonly now: () => number;
  readonly automatic: () => boolean;
  /** Whether the app is older than the shell around it, as where a newer one was installed by hand: that asked for the rest of it too, which comes as with `automatic` on. */
  readonly behind?: () => boolean;
  readonly busy?: () => Promise<boolean>;
  readonly quiet: () => Promise<boolean>;
  /** Whether the server does not answer (runtime.ts `unanswered`): updates are then looked for every 10 minutes. */
  readonly unanswered?: () => boolean;
  /** Present when the server runs in a remote backend (e.g. WSL), so host only tracks its own `shell`/`node` and diffs backend layers against `installed`. */
  readonly remoteBackend?: () => RemoteBackend | undefined;
  /** Hot-swap the running server sidecar when only `app`/`engine`/`deps` changed (no tray/Node restart). */
  readonly onHotSwap?: (manifest: ReleaseManifest) => Promise<void>;
  /** Stop the app for a shell/Node restart update, running `beforeExit` once the server and control socket are closed. */
  readonly quit: (beforeExit?: () => void) => Promise<void>;
  /** Where the updates stand, as it changes. */
  readonly changed: (state: UpdateState) => void;
  readonly log: (line: string) => void;
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

interface ShellAttempt {
  readonly hash: string;
  readonly attempts: number;
  readonly at: number;
}

const shellAttemptFile = (home: string) => NodePath.join(runtimePaths(home).dir, "shell-attempt.json");

function readShellAttempt(home: string): ShellAttempt | undefined {
  const raw = readJson(shellAttemptFile(home));
  if (typeof raw.hash === "string" && typeof raw.attempts === "number" && raw.attempts >= 1 && typeof raw.at === "number") {
    return { hash: raw.hash, attempts: raw.attempts, at: raw.at };
  }
  return undefined;
}

function writeShellAttempt(home: string, attempt: ShellAttempt): void {
  try {
    writeJson(shellAttemptFile(home), attempt);
  } catch {
    // Unwritable home.
  }
}

function clearShellAttempt(home: string): void {
  try {
    NodeFS.rmSync(shellAttemptFile(home), { force: true });
  } catch {
    // Ignore absent or unwritable attempt marker.
  }
}

function shellBackoffUntil(home: string, hash: string): number {
  const prev = readShellAttempt(home);
  if (!prev || prev.hash !== hash) return 0;
  const delay = SHELL_RETRY_BACKOFF_MS[Math.min(prev.attempts - 1, SHELL_RETRY_BACKOFF_MS.length - 1)]!;
  return prev.at + delay;
}

function looksLikeStagedShell(dir: string): boolean {
  try {
    const entries = NodeFS.readdirSync(dir);
    if (entries.length === 0) return true;
    if (NodeFS.existsSync(NodePath.join(dir, "resources", "shell.json")) || NodeFS.existsSync(NodePath.join(dir, "resources", "launcher.cjs"))) return true;
    return entries.some((entry) => entry.endsWith(".app"));
  } catch {
    return false;
  }
}

function removeOldFiles(dir: string, depth = 0): void {
  if (depth > 2) return;
  let entries: NodeFS.Dirent[];
  try {
    entries = NodeFS.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = NodePath.join(dir, entry.name);
    if (/\.old(?:\.\d+)?$/.test(entry.name)) {
      try {
        NodeFS.rmSync(full, { recursive: true, force: true });
      } catch {
        // Still locked; cleaned up on a later boot.
      }
    } else if (entry.isDirectory()) {
      removeOldFiles(full, depth + 1);
    }
  }
}

/**
 * Remove stale `.shell-pending-<pid>` / `.shell-stage-<pid>` directories left behind
 * by dead processes beside the install folder, plus `.old` leftovers from fallback swaps.
 */
export function pruneStaleShellDirs(tray: string, platform: string = process.platform): void {
  if (!tray) return;
  const installDir = platform === "darwin" ? NodePath.resolve(tray, "..", "..", "..") : NodePath.dirname(tray);
  if (platform === "darwin" && !installDir.endsWith(".app")) return;
  const parent = NodePath.dirname(installDir);
  try {
    for (const entry of NodeFS.readdirSync(parent, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const match = /^\.shell-(?:pending|stage)-(\d+)(?:-[0-9a-f]+)?$/.exec(entry.name);
      if (!match) continue;
      const pid = Number(match[1]);
      if (pid === process.pid || alive(pid)) continue;
      const full = NodePath.join(parent, entry.name);
      if (!looksLikeStagedShell(full)) continue;
      try {
        NodeFS.rmSync(full, { recursive: true, force: true });
      } catch {
        // Ignore transiently locked staging dir.
      }
    }
  } catch {
    // Unreadable install parent.
  }
  try {
    NodeFS.rmSync(`${installDir}.old`, { recursive: true, force: true });
  } catch {
    // Ignore locked backup dir.
  }
  if (platform === "win32") removeOldFiles(installDir);
}

/** Replace a locked Windows shell directory file-by-file, moving busy binaries/DLLs to `.old` for cleanup on next boot. */
function swapLockedWindowsTree(fs: typeof NodeFS, path: typeof NodePath, srcDir: string, destDir: string): void {
  fs.mkdirSync(destDir, { recursive: true });
  const incoming = new Set(fs.readdirSync(srcDir));
  const moveAside = (target: string) => {
    let old = `${target}.old`;
    for (let n = 1; fs.existsSync(old); n++) {
      try {
        fs.rmSync(old, { recursive: true, force: true });
        break;
      } catch {
        old = `${target}.old.${n}`;
      }
    }
    fs.renameSync(target, old);
  };
  for (const existing of fs.readdirSync(destDir)) {
    if (incoming.has(existing) || /\.old(?:\.\d+)?$/.test(existing)) continue;
    try {
      fs.rmSync(path.join(destDir, existing), { recursive: true, force: true });
    } catch {
      // Locked obsolete entry: cleared on next clean swap.
    }
  }
  for (const entry of incoming) {
    const from = path.join(srcDir, entry);
    const to = path.join(destDir, entry);
    const fromDir = fs.lstatSync(from).isDirectory();
    if (fromDir) {
      if (fs.existsSync(to) && !fs.lstatSync(to).isDirectory()) {
        try {
          fs.rmSync(to, { force: true });
        } catch {
          moveAside(to);
        }
      }
      swapLockedWindowsTree(fs, path, from, to);
      continue;
    }
    if (fs.existsSync(to)) {
      try {
        fs.rmSync(to, { recursive: true, force: true });
      } catch {
        moveAside(to);
      }
    }
    fs.renameSync(from, to);
  }
}

/** Extract and validate a multi-file shell archive into a sibling directory beside `installDir`. */
async function stageShellDir(archive: string, installDir: string, exeName: string, prefix: string, platform: string = process.platform): Promise<string> {
  pruneStaleShellDirs(NodePath.join(installDir, exeName), platform);
  const stageBase = NodePath.dirname(installDir);
  const stage = NodePath.join(stageBase, `${prefix}-${process.pid}-${NodeCrypto.randomBytes(6).toString("hex")}`);
  await NodeFS.promises.rm(stage, { recursive: true, force: true });
  try {
    await extractTarGz(archive, stage);
    await NodeFS.promises.rm(NodePath.join(stage, ".ready"), { force: true });
    if (!NodeFS.existsSync(NodePath.join(stage, exeName)) || !NodeFS.existsSync(NodePath.join(stage, "resources"))) {
      throw new Error(`shell archive missing ${exeName} or resources/`);
    }
    return stage;
  } catch (error) {
    await NodeFS.promises.rm(stage, { recursive: true, force: true });
    throw error;
  }
}

/** Atomically replace the installed multi-file Electron shell directory from a verified `shell-<hash>.tar.gz`. */
export async function applyShellArchive(archive: string, tray: string, platform: string): Promise<void> {
  if (!NodeFS.existsSync(tray)) return;
  if (platform === "darwin") {
    const appBundle = NodePath.resolve(tray, "..", "..", "..");
    if (!appBundle.endsWith(".app")) throw new Error(`unexpected macOS shell path: ${tray}`);
    // Stage beside the target so renameSync stays on the same filesystem and never fails with EXDEV.
    const stage = NodePath.join(NodePath.dirname(appBundle), `.shell-stage-${process.pid}-${NodeCrypto.randomBytes(6).toString("hex")}`);
    await NodeFS.promises.rm(stage, { recursive: true, force: true });
    try {
      await extractTarGz(archive, stage);
      const newBundleName = (await NodeFS.promises.readdir(stage)).find((entry) => entry.endsWith(".app"));
      if (!newBundleName) throw new Error("shell archive did not contain a .app bundle");
      const newBundle = NodePath.join(stage, newBundleName);
      const backup = `${appBundle}.old`;
      NodeFS.rmSync(backup, { recursive: true, force: true });
      NodeFS.renameSync(appBundle, backup);
      try {
        NodeFS.renameSync(newBundle, appBundle);
      } catch (error) {
        NodeFS.renameSync(backup, appBundle);
        throw error;
      }
      try {
        NodeFS.rmSync(backup, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch {
        // Backup stays inert beside the replaced bundle if temporarily locked.
      }
      return;
    } finally {
      await NodeFS.promises.rm(stage, { recursive: true, force: true });
    }
  }

  const installDir = NodePath.dirname(tray);
  const exeName = NodePath.basename(tray);
  const stage = await stageShellDir(archive, installDir, exeName, ".shell-stage", platform);
  try {
    if (platform !== "win32") {
      NodeFS.chmodSync(NodePath.join(stage, exeName), 0o755);
      const realBin = NodePath.join(stage, `${exeName}-bin`);
      if (NodeFS.existsSync(realBin)) NodeFS.chmodSync(realBin, 0o755);
    }
    const backup = `${installDir}.old`;
    try {
      NodeFS.rmSync(backup, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // Transient scanner lock on Windows must not abort swapping the shell.
    }
    try {
      NodeFS.renameSync(installDir, backup);
      try {
        NodeFS.renameSync(stage, installDir);
      } catch (error) {
        NodeFS.renameSync(backup, installDir);
        throw error;
      }
      try {
        NodeFS.rmSync(backup, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch {
        // Transient scanner lock on Windows must not abort swapping the shell.
      }
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (platform !== "win32" || (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES")) throw error;
      swapLockedWindowsTree(NodeFS, NodePath, stage, installDir);
    }
  } finally {
    await NodeFS.promises.rm(stage, { recursive: true, force: true });
  }
}

const RELAUNCH_HELPER = [
  'const cp = require("node:child_process");',
  'const fs = require("node:fs");',
  'const path = require("node:path");',
  "const [target, mode, silent, logFile, swapDir, installDir, ...rawPids] = process.argv.slice(1);",
  "const pids = rawPids.map(Number).filter((p) => Number.isInteger(p) && p > 0);",
  'const alive = (p) => { try { process.kill(p, 0); return true; } catch (e) { return e && e.code === "EPERM"; } };',
  'const fail = (err) => { if (!logFile) return; try { fs.appendFileSync(logFile, `${new Date().toISOString()} relaunch failed: ${(err && err.message) || err}\\n`); } catch {} };',
  // Move off installDir so this helper itself never holds a CWD lock on Windows when renaming installDir.
  "const outside = installDir ? path.dirname(installDir) : undefined;",
  "if (outside) { try { process.chdir(outside); } catch {} }",
  // Inlined as plain JS so bundlers or minifiers cannot break Function.prototype.toString serialization.
  "const swapTree = (fsMod, pathMod, srcDir, destDir) => {",
  "  fsMod.mkdirSync(destDir, { recursive: true });",
  "  const incoming = new Set(fsMod.readdirSync(srcDir));",
  "  const moveAside = (target) => {",
  "    let old = `${target}.old`;",
  "    for (let n = 1; fsMod.existsSync(old); n++) {",
  "      try { fsMod.rmSync(old, { recursive: true, force: true }); break; } catch { old = `${target}.old.${n}`; }",
  "    }",
  "    fsMod.renameSync(target, old);",
  "  };",
  "  for (const existing of fsMod.readdirSync(destDir)) {",
  '    if (incoming.has(existing) || /\\.old(?:\\.\\d+)?$/.test(existing)) continue;',
  "    try { fsMod.rmSync(pathMod.join(destDir, existing), { recursive: true, force: true }); } catch {}",
  "  }",
  "  for (const entry of incoming) {",
  "    const from = pathMod.join(srcDir, entry);",
  "    const to = pathMod.join(destDir, entry);",
  "    if (fsMod.lstatSync(from).isDirectory()) {",
  "      if (fsMod.existsSync(to) && !fsMod.lstatSync(to).isDirectory()) { try { fsMod.rmSync(to, { force: true }); } catch { moveAside(to); } }",
  "      swapTree(fsMod, pathMod, from, to);",
  "      continue;",
  "    }",
  "    if (fsMod.existsSync(to)) {",
  "      try { fsMod.rmSync(to, { recursive: true, force: true }); } catch { moveAside(to); }",
  "    }",
  "    fsMod.renameSync(from, to);",
  "  }",
  "};",
  "const deadline = Date.now() + 15_000;",
  "const swapAndLaunch = (attempt = 0) => {",
  "  if (swapDir && installDir && fs.existsSync(swapDir)) {",
  "    const backup = `${installDir}.old`;",
  "    try {",
  "      if (fs.existsSync(installDir)) {",
  "        fs.rmSync(backup, { recursive: true, force: true });",
  "        fs.renameSync(installDir, backup);",
  "      }",
  "      try {",
  "        fs.renameSync(swapDir, installDir);",
  "      } catch (err) {",
  "        if (fs.existsSync(backup) && !fs.existsSync(installDir)) { try { fs.renameSync(backup, installDir); } catch {} }",
  "        throw err;",
  "      }",
  "      try { fs.rmSync(backup, { recursive: true, force: true }); } catch {}",
  "    } catch (err) {",
  "      if (attempt < 25) return setTimeout(() => swapAndLaunch(attempt + 1), 200);",
  '      const code = err && err.code;',
  '      if (code === "EBUSY" || code === "EPERM" || code === "EACCES") {',
  "        try { swapTree(fs, path, swapDir, installDir); } catch (treeErr) { fail(treeErr); }",
  "      } else {",
  "        fail(err);",
  "      }",
  "      try { fs.rmSync(swapDir, { recursive: true, force: true }); } catch {}",
  "    }",
  "  }",
  '  const appArgs = silent === "1" ? ["--login"] : [];',
  '  const cmd = mode === "darwin" ? "/usr/bin/open" : target;',
  '  const args = mode === "darwin" ? ["-n", "-a", target, ...(appArgs.length ? ["--args", ...appArgs] : [])] : appArgs;',
  "  const env = { ...process.env };",
  "  delete env.ELECTRON_RUN_AS_NODE;",
  "  try {",
  '    const child = cp.spawn(cmd, args, { detached: true, stdio: "ignore", windowsHide: true, env, ...(outside ? { cwd: outside } : {}) });',
  '    child.on("error", fail);',
  "    child.unref();",
  "  } catch (err) {",
  "    fail(err);",
  "  }",
  "};",
  "const go = () => {",
  "  if (pids.some(alive) && Date.now() < deadline) return setTimeout(go, 100);",
  "  swapAndLaunch();",
  "};",
  "go();",
].join("\n");

/** Pick a Node runner outside the shell directory when Electron itself is running so Windows can swap the shell folder cleanly. */
function helperNodeExecutable(home: string): { readonly program: string; readonly env: NodeJS.ProcessEnv } {
  if (process.versions.electron) {
    try {
      const candidate = NodeFS.readFileSync(storePaths(home).activeNode, "utf8").replace(/^\uFEFF/, "").trim();
      if (candidate && NodeFS.existsSync(candidate)) {
        if (process.platform === "win32") return { program: candidate, env: process.env };
        NodeFS.accessSync(candidate, NodeFS.constants.X_OK);
        return { program: candidate, env: process.env };
      }
    } catch {
      // Fall back to Electron running as Node.
    }
  }
  return { program: process.execPath, env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" } };
}

/**
 * Spawn a detached Node helper that waits for the old process PIDs to exit,
 * completes any deferred Windows directory swap, and launches the updated shell.
 */
function relaunchTray(
  home: string,
  tray: string,
  platform: string,
  silent: boolean,
  waitPids: readonly number[] = [process.pid],
  logFile = "",
  pendingSwap?: { readonly swapDir: string; readonly installDir: string },
  log?: (line: string) => void,
): void {
  if (!NodeFS.existsSync(tray) && !pendingSwap) return;
  const appBundle = platform === "darwin" ? NodePath.resolve(tray, "..", "..", "..") : "";
  const isMacBundle = platform === "darwin" && appBundle.endsWith(".app");
  const target = isMacBundle ? appBundle : tray;
  const mode = isMacBundle ? "darwin" : "direct";
  const helper = helperNodeExecutable(home);
  const candidateCwd = pendingSwap ? NodePath.dirname(pendingSwap.installDir) : NodePath.dirname(NodePath.dirname(tray));
  const cwd = NodeFS.existsSync(candidateCwd) ? candidateCwd : NodeFS.existsSync(home) ? home : NodeOS.tmpdir();
  const child = NodeChildProcess.spawn(
    helper.program,
    ["-e", RELAUNCH_HELPER, "--", target, mode, silent ? "1" : "0", logFile, pendingSwap?.swapDir ?? "", pendingSwap?.installDir ?? "", ...waitPids.map(String)],
    {
      cwd,
      stdio: "ignore",
      detached: true,
      windowsHide: true,
      env: helper.env,
    },
  );
  child.once("error", (error) => log?.(`relaunch: ${error.message}`));
  child.unref();
}

export function createUpdater(input: UpdaterInput): Updater {
  const platform = input.platform ?? process.platform;
  let lastLook: number | undefined;
  let checkedAt: number | undefined;
  let failed: string | undefined;
  /** The update found, `remote` whether it is fetched for a remote backend's server or for this system's. */
  let offer: { readonly manifest: ReleaseManifest; readonly diff: ManifestDiff; readonly remote: boolean; shellArchive?: string } | undefined;
  let ready = false;
  let pendingInstall = false;
  let errorCount = 0;
  let retryAfter = 0;
  let working: Promise<void> | undefined;
  let doing: string | undefined;
  const deferredShell = new Set<string>();
  const version = () => offer?.manifest.version;
  const byItself = () => input.automatic() || Boolean(input.behind?.());
  const state = (): UpdateState => ({
    runs: input.currentVersion(),
    automatic: input.automatic(),
    ...(offer ? { version: offer.manifest.version, ready, waiting: pendingInstall } : {}),
    ...(doing ? { doing } : {}),
    ...(checkedAt !== undefined ? { checkedAt } : {}),
    ...(failed ? { failed } : {}),
  });
  const say = (words: string | undefined) => {
    doing = words;
    input.changed(state());
  };

  function diffAgainst(manifest: ReleaseManifest): { readonly diff: ManifestDiff; readonly remote: RemoteBackend | undefined } {
    const sys = manifest.systems[input.system]!;
    const allowDowngrade = envValue(process.env, "ALLOW_DOWNGRADE") === "1";
    const remote = input.remoteBackend?.();
    if (remote) {
      if (!allowDowngrade && compareVersions(manifest.version, remote.installed?.version ?? input.currentVersion()) < 0) return { remote, diff: NO_UPDATE };
      const shell = input.shellHash();
      const node = readActiveNodeHash(input.home);
      const shellChanged = Boolean(shell) && shell !== sys.shell.hash;
      // The Node here is the shell's: with none, no one's.
      const nodeChanged = Boolean(shell) && Boolean(node) && node !== sys.node.hash;
      const remoteDiff = remote.installed ? diffManifest(remote.installed, manifest, remote.system, { allowDowngrade }) : undefined;
      const appChanged = remoteDiff?.appChanged ?? false;
      const engineChanged = remoteDiff?.engineChanged ?? false;
      const depsChanged = remoteDiff?.depsChanged ?? false;
      const requiresRestart = shellChanged || nodeChanged;
      return {
        remote,
        diff: {
          needsUpdate: requiresRestart || Boolean(remoteDiff?.needsUpdate),
          requiresRestart,
          appChanged,
          shellChanged,
          nodeChanged,
          engineChanged,
          depsChanged,
        },
      };
    }
    const kept = readInstalled(input.home);
    const shell = input.shellHash();
    const node = readActiveNodeHash(input.home);
    // Prefer the running shell binary and active-node over current.json so a manual reinstall never triggers a duplicate restart.
    const current: InstalledState | undefined = kept
      ? { ...kept, shell: shell ?? sys.shell.hash, ...(node ? { node } : {}) }
      : shell
        ? {
            schema: 1,
            version: input.currentVersion(),
            system: input.system,
            app: "",
            shell,
            node: node ?? sys.node.hash,
            engine: "",
            deps: "",
          }
        : undefined;
    const diff = diffManifest(current, manifest, input.system, { allowDowngrade });
    // With no shell, the launcher runs on a Node of its own: the store's is the server's alone, switched with it.
    return { remote: undefined, diff: shell ? diff : { ...diff, shellChanged: false, requiresRestart: false } };
  }

  async function look(download: boolean, manual = false) {
    const { manifest } = await readManifest(input.feed);
    const sys = manifest.systems[input.system];
    // Once the feed answered: a look it did not answer, as one offline at login, is tried again after its pause, not in 4 hours.
    checkedAt = lastLook = input.now();
    failed = undefined;
    if (!sys) {
      offer = undefined;
      ready = false;
      return;
    }
    const { diff, remote } = diffAgainst(manifest);
    if (!diff.shellChanged) clearShellAttempt(input.home);
    if (!diff.needsUpdate) {
      offer = undefined;
      ready = false;
      return;
    }
    const prevSys = offer?.manifest.systems[input.system];
    const sameOffer =
      offer?.manifest.version === manifest.version &&
      offer.manifest.app.hash === manifest.app.hash &&
      prevSys?.shell.hash === sys.shell.hash &&
      prevSys?.node.hash === sys.node.hash &&
      prevSys?.engine.hash === sys.engine.hash &&
      prevSys?.deps.hash === sys.deps.hash &&
      offer.remote === Boolean(remote);
    const keptShell = prevSys?.shell.hash === sys.shell.hash && offer?.shellArchive && NodeFS.existsSync(offer.shellArchive) ? offer.shellArchive : undefined;
    if (!sameOffer || (diff.shellChanged && !keptShell)) {
      ready = false;
    }
    offer = { manifest, diff, remote: Boolean(remote), ...(keptShell ? { shellArchive: keptShell } : {}) };
    if (!download || ready) return;
    if (!manual && diff.shellChanged) {
      const until = shellBackoffUntil(input.home, sys.shell.hash);
      if (input.now() < until) {
        if (!deferredShell.has(sys.shell.hash)) {
          deferredShell.add(sys.shell.hash);
          const mins = Math.max(1, Math.ceil((until - input.now()) / 60_000));
          input.log(`deferring automatic shell update ${manifest.version} (${sys.shell.hash}) for ${mins} min after a prior restart did not replace the shell`);
        }
        return;
      }
    }
    say(`Downloading ${manifest.version}…`);

    if (!remote) {
      await syncLayers({
        home: input.home,
        feed: input.feed,
        manifest,
        system: input.system,
        platform,
        includeNode: diff.nodeChanged,
        log: input.log,
      });
    } else {
      if (diff.nodeChanged) {
        const paths = storePaths(input.home);
        const nodeDir = paths.layer("node", sys.node.hash);
        if (!NodeFS.existsSync(NodePath.join(nodeDir, ".ready"))) {
          NodeFS.mkdirSync(paths.downloads, { recursive: true });
          const archive = NodePath.join(paths.downloads, `node-${sys.node.hash}.tar.gz`);
          try {
            await downloadArtifact(input.feed, sys.node, archive);
            await extractTarGz(archive, nodeDir);
          } finally {
            await NodeFS.promises.rm(archive, { force: true });
          }
        }
      }
      // A restart as much as a hot-swap starts the backend on these: fetched now, the switch waits on no download.
      await remote.prepare(manifest);
    }

    if (diff.shellChanged) {
      const paths = storePaths(input.home);
      NodeFS.mkdirSync(paths.downloads, { recursive: true });
      const archive = NodePath.join(paths.downloads, `shell-${sys.shell.hash}.tar.gz`);
      input.log(`downloading shell ${manifest.version} (${(sys.shell.size / 1e6).toFixed(1)} MB)`);
      await downloadArtifact(input.feed, sys.shell, archive);
      offer.shellArchive = archive;
    }

    ready = true;
    errorCount = 0;
    retryAfter = 0;
    input.log(`downloaded update ${manifest.version}${diff.requiresRestart ? " (restart required)" : " (hot-swap ready)"}`);
  }

  async function install(silent: boolean) {
    if (!offer || !ready) return;
    const { manifest, diff, shellArchive } = offer;
    const sys = manifest.systems[input.system]!;
    const remote = Boolean(input.remoteBackend?.());
    // The server moved since its layers were fetched: they are fetched again where it runs now, never at the switch.
    if (remote !== offer.remote) {
      ready = false;
      return;
    }
    const prev = readInstalled(input.home);
    const nextState: InstalledState = {
      schema: 1,
      version: manifest.version,
      system: input.system,
      app: manifest.app.hash,
      shell: diff.shellChanged ? sys.shell.hash : (input.shellHash() ?? prev?.shell ?? sys.shell.hash),
      node: diff.nodeChanged ? sys.node.hash : (readActiveNodeHash(input.home) ?? prev?.node ?? sys.node.hash),
      engine: sys.engine.hash,
      deps: sys.deps.hash,
      ...(prev?.fea ? { fea: prev.fea } : {}),
    };

    if (!diff.requiresRestart && input.onHotSwap) {
      input.log(`hot-swapping to ${manifest.version}`);
      say(`Updating to ${manifest.version}…`);
      if (!remote) writeInstalled(input.home, nextState, platform);
      // Before the switch: a version that then does not start is the one there is now, not one to update to.
      offer = undefined;
      ready = false;
      pendingInstall = false;
      await input.onHotSwap(manifest);
      if (!remote) pruneStore(input.home, nextState);
      return;
    }

    input.log(`installing ${manifest.version} (restarting shell)`);
    say(`Restarting to update to ${manifest.version}…`);
    let pendingSwap: { readonly swapDir: string; readonly installDir: string } | undefined;
    if (diff.shellChanged && shellArchive) {
      try {
        if (platform === "win32" && NodeFS.existsSync(input.tray)) {
          const installDir = NodePath.dirname(input.tray);
          const swapDir = await stageShellDir(shellArchive, installDir, NodePath.basename(input.tray), ".shell-pending", platform);
          pendingSwap = { swapDir, installDir };
        } else {
          await applyShellArchive(shellArchive, input.tray, platform);
        }
      } catch (error) {
        offer.shellArchive = undefined;
        ready = false;
        throw error;
      } finally {
        NodeFS.rmSync(shellArchive, { force: true });
      }
    }
    if (remote) {
      if (diff.nodeChanged) writeActiveNode(input.home, sys.node.hash, platform);
    } else {
      writeInstalled(input.home, nextState, platform);
    }
    if (diff.shellChanged) {
      const prevAttempt = readShellAttempt(input.home);
      const attempts = prevAttempt?.hash === sys.shell.hash ? prevAttempt.attempts + 1 : 1;
      writeShellAttempt(input.home, { hash: sys.shell.hash, attempts, at: input.now() });
    }
    await input.quit(() => {
      // Prune after the running server stops so Windows file locks on old engine/deps binaries never abort the restart,
      // keeping the currently executing Node directory until the new shell cleans it up on next start.
      if (!remote) pruneStore(input.home, nextState, prev ? { node: prev.node } : undefined);
      relaunchTray(input.home, input.tray, platform, silent, input.waitPids, input.logFile, pendingSwap, input.log);
    });
  }

  const once = async (work: () => Promise<void>, asked = false) => {
    // What went wrong before is not said of what is asked now, also while that waits for a look under way.
    if (asked) failed = undefined;
    while (working) {
      if (!asked) return;
      await working;
    }
    working = (async () => {
      if (asked) {
        errorCount = 0;
        retryAfter = 0;
        failed = undefined;
      }
      try {
        await work();
      } catch (error) {
        failed = message(error);
        if (!asked) {
          errorCount += 1;
          const delay = ERROR_RETRY_BACKOFF_MS[Math.min(errorCount - 1, ERROR_RETRY_BACKOFF_MS.length - 1)]!;
          retryAfter = input.now() + delay;
        }
        const cause = error instanceof Error && error.cause !== undefined ? errorReason(error.cause) : "";
        input.log(`update: ${failed}${cause && !failed.includes(cause) ? ` (${cause})` : ""}`);
      } finally {
        working = undefined;
        say(undefined);
      }
    })();
    await working;
  };

  const tick = () =>
    once(async () => {
      const now = input.now();
      const every = input.unanswered?.() ? UNANSWERED_CHECK_EVERY_MS : CHECK_EVERY_MS;
      const shellDeferred =
        !pendingInstall &&
        Boolean(offer?.diff.shellChanged) &&
        now < shellBackoffUntil(input.home, offer!.manifest.systems[input.system]!.shell.hash);
      const periodicDue = lastLook === undefined || now - lastLook >= every;
      const retryOfferDue = !ready && offer !== undefined && (byItself() || pendingInstall) && !shellDeferred;
      const due = (now >= retryAfter || pendingInstall) && (periodicDue || retryOfferDue);
      if (due) await look(byItself() || pendingInstall, pendingInstall);
      if (!offer) {
        pendingInstall = false;
        return;
      }
      if (ready && pendingInstall) {
        if (!(await input.busy?.())) {
          pendingInstall = false;
          await install(false);
        }
        return;
      }
      if (ready && byItself() && (await input.quiet())) await install(true);
    });

  return {
    tick,
    moved: async () => {
      // What is under way is of the place before, and would say it again here.
      while (working) await working;
      offer = undefined;
      ready = false;
      failed = undefined;
      lastLook = undefined;
      checkedAt = undefined;
      retryAfter = 0;
      input.changed(state());
      await tick();
    },
    checkNow: () =>
      once(async () => {
        say("Checking for updates…");
        await look(true, true);
        if (!offer) pendingInstall = false;
      }, true),
    installNow: (stopTurn = false) =>
      once(async () => {
        say(version() ? `Updating to ${version()}…` : "Checking for updates…");
        clearShellAttempt(input.home);
        // It waits no more: where this goes wrong, that is what is said, not that it waits.
        if (stopTurn) pendingInstall = false;
        await look(true, true);
        pendingInstall = offer !== undefined && !stopTurn && Boolean(await input.busy?.());
        if (!pendingInstall) await install(false);
      }, true),
    state,
  };
}

export function automaticChoice(file: string) {
  return {
    get: () => readJson(file).automatic !== false,
    set: (on: boolean) => {
      try {
        writeJson(file, { automatic: on });
      } catch {
        // Unwritable home.
      }
    },
  };
}
