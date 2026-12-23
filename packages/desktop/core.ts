import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";

import { type Shell, type ShellApp, shellOf } from "./app.ts";
import { brand } from "@platform/shared/built.ts";
import { appIcon, appVersion } from "./built.ts";
import { feedOf } from "./feed.ts";
import { type Front, type FrontInput, startFront } from "./front.ts";
import { appPort, envValue, homeFolder, readJson, rotateLog, runtimePaths, writeJson } from "./home.ts";
import { addToMenu, removeDesktopIntegration, setStartAtLogin, startsAtLogin, syncUninstallEntry } from "./login.ts";
import { type ReleaseManifest, type ShellMeta, currentSystem } from "./manifest.ts";
import type { UpdateAsked } from "./protocol.ts";
import { countsReceiver, receiver, sendStartReport, startReports } from "./reports.ts";
import { packOf, startRuntime, unanswered } from "./runtime.ts";
import { loginPath } from "./shellPath.ts";
import { readyNotice, stepOf, tooltip } from "./status.ts";
import { readInstalled, storePaths } from "./store.ts";
import { type TelemetryAsked, telemetryOf } from "./telemetry.ts";
import { type Updater, askActivity, automaticChoice, createUpdater, isQuiet } from "./update.ts";
import { compareVersions } from "./version.ts";
import { type WslRuntime, distros, prepareWsl, startWsl, wslProgram } from "./wsl.ts";

/**
 * Shared desktop lifecycle core used both in-process by the Electron main
 * process (`electron.ts`) and out-of-process by the CLI/headless/test launcher
 * (`launcher.ts`). Manages the loopback front proxy (`front.ts`), local or WSL
 * sidecar (`runtime.ts`, `wsl.ts`), single-instance control socket, login
 * registration, signed-manifest updates (`update.ts`), and clean uninstall.
 */

const HERE = "here";
const WSL_AGAIN_MS = [5_000, 30_000, 120_000];
const TAB_BACK_MS = 3_500;
/** How often the usage counts are sent, with what their receiver did not answer before. */
const COUNTS_EVERY_MS = 15 * 60_000;
/** Headless, how long nothing uses the server before it rests: no page open, no call of an agent's, none of its turns. */
const REST_AFTER_MS = 30 * 60_000;
/** What a start asks one that runs already (`askWay`), and what that answers: headless, it leaves; otherwise it stays. */
const MAKE_WAY = "make way";
const LEAVING = "leaving";
const STAYING = "staying";
const WSL = "wsl:";

const hereTitle = (platform: string) => (platform === "win32" ? "Windows" : platform === "darwin" ? "macOS" : "Linux");
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export interface DesktopState {
  readonly tooltip?: string;
  readonly login?: boolean;
  readonly runs?: { readonly on: string; readonly title: string; readonly places: ReadonlyArray<{ readonly id: string; readonly title: string }> };
  readonly open?: string;
}

interface DesktopCallbacks {
  /** Open or focus the app's primary view at `url` (Electron window, or system browser in CLI mode). */
  readonly openWindow: (url: string, options?: { readonly navigate?: boolean }) => void;
  /** Focus an already-open primary window without reloading; returns true if one was focused. */
  readonly focusExistingWindow?: () => boolean;
  /** Explicitly open `url` in the user's external web browser. */
  readonly openBrowser: (url: string) => void;
  /** Receive incremental tray/menu state patches. */
  readonly onState: (patch: DesktopState) => void;
  /** Show a native notification. */
  readonly onNotify: (title: string, body: string) => void;
  /** Called if another running instance already holds the control socket. */
  readonly onOther?: () => void;
  /** Called once the loopback front proxy is listening. */
  readonly onFrontReady?: (origin: string) => void;
  /** Called once shutdown (front, sidecar, control socket, optional relaunch) has completed. */
  readonly onQuit: (updating: boolean) => void;
}

export interface DesktopOptions {
  /** Home folder (`~/.<id>` or `<ID>_HOME`); defaults to `homeFolder()`. */
  readonly home?: string;
  /** Control socket / Windows named pipe path for single-instance & `--quit`. */
  readonly control?: string;
  /** Path to the installed desktop executable (used for login startup, XDG menu, and shell updates). */
  readonly executable: string;
  /** Directory containing `shell.json`, `launcher.cjs`, and optional dev `pack/`. */
  readonly resourcesDir: string;
  /** PIDs the detached update relauncher waits to exit (defaults to `[process.pid]`). */
  readonly waitPids?: readonly number[];
  /** Started silently at login (do not open a window automatically). */
  readonly atLogin?: boolean;
  /**
   * Headless mode, as an agent's tool starts the app where none runs: the server and its address only, no window or
   * browser opened by itself, and no shell of its own to update (a release's other layers it does take). It makes way
   * for a start that has a window, and its server rests while nothing uses it (`REST_AFTER_MS`).
   */
  readonly headless?: boolean;
  /** Skip waiting for an existing browser tab SSE reconnection before opening (Electron native window mode). */
  readonly immediateWindow?: boolean;
  /** The app link it was started by, which the first window opens on once the app answers (`openLink`). */
  readonly openLink?: string;
  /** What the app tells the shell of itself (app.ts). */
  readonly app?: ShellApp;
  /** Optional custom logger (defaults to `createLogger`). */
  readonly log?: (line: string) => void;
  /** Log file path recorded for update relaunch diagnostics. */
  readonly logFile?: string;
  readonly ui: DesktopCallbacks;
}

export interface DesktopController {
  readonly open: (page?: string) => void;
  /** Open a window on the app's home with an app link that came to it, which the server takes or refuses (app.ts `home`). */
  readonly openLink: (link: string) => void;
  readonly openInBrowser: (page?: string) => void;
  readonly about: () => void;
  readonly setLogin: (on: boolean) => void;
  readonly runOn: (placeId: string) => void;
  readonly command: (word: string) => void;
  readonly quit: () => Promise<void>;
  readonly origin: () => string | undefined;
}

interface Place {
  readonly id: string;
  readonly title: string;
}

interface Choices {
  readonly startAtLogin?: boolean;
  readonly runsOn?: string;
  readonly updates?: string;
  /** Settings' switch for what goes to the people who build the app: off unless turned on (reports.ts). */
  readonly reports?: boolean;
}

/** The longest app link the shell hands on. */
const LINK_MOST = 2048;

/**
 * An app link as the system hands it over, where it is one: of the brand's
 * scheme (`<id>:`), which the shell registers, in printable characters
 * alone, and not long. What it names the server alone reads (app.ts `home`).
 */
export function appLinkOf(link: string): string | undefined {
  const scheme = `${brand().id.toLowerCase()}:`;
  return link.length <= LINK_MOST && link.slice(0, scheme.length).toLowerCase() === scheme && /^[\x21-\x7e]+$/.test(link) ? link : undefined;
}

/** Single-instance / `--quit` control socket path (Unix domain socket, or Windows named pipe). */
export function controlAddress(home: string, platform: string = process.platform): string {
  if (platform === "win32") {
    const hash = NodeCrypto.createHash("sha256").update(home).digest("hex").slice(0, 16);
    return `\\\\.\\pipe\\${brand().id}-${hash}`;
  }
  return NodePath.join(home, "runtime", "tray.sock");
}

/** Ask a running instance over its control socket to quit cleanly and wait until it closes the socket. */
export function sendControlQuit(control: string, timeoutMs = 30_000): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    let connected = false;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };
    const socket = NodeNet.connect(control, () => {
      connected = true;
      socket.write("quit\n");
    });
    const timer = setTimeout(() => {
      done(false);
      socket.destroy();
    }, timeoutMs);
    socket.on("data", () => {});
    socket.once("close", () => done(connected));
    socket.once("error", () => done(connected));
  });
}

/** Ask a running instance over its control socket to open/focus its window, on the app link that came to this one where one did (`link`); returns true if one answered. */
export function sendControlOpen(control: string, { atLogin = false, link }: { readonly atLogin?: boolean; readonly link?: string } = {}): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };
    const socket = NodeNet.connect(control, () => {
      socket.end(atLogin ? "" : link ? `open link ${link}\n` : "open\n", () => done(true));
    });
    const timer = setTimeout(() => {
      socket.destroy();
      done(false);
    }, 2_000);
    socket.once("error", () => done(false));
  });
}

/**
 * Ask whoever holds the control address to make way for this start: a headless one says it leaves and quits, its server
 * with it, and this waits for that. True where it left; false where none is there, or one that stays, which a version
 * that does not know the word does without a word.
 */
export function askWay(control: string, timeoutMs = 30_000): Promise<boolean> {
  return new Promise((resolve) => {
    let leaving = false;
    const socket = NodeNet.connect(control, () => socket.write(`${MAKE_WAY}\n`));
    const done = (left: boolean) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(left);
    };
    let timer = setTimeout(() => done(false), 1_000);
    NodeReadline.createInterface({ input: socket })
      .on("line", (line) => {
        if (line.trim() !== LEAVING) return done(false);
        leaving = true;
        clearTimeout(timer);
        timer = setTimeout(() => done(false), timeoutMs);
      })
      .on("error", () => {});
    socket.once("close", () => done(leaving));
    socket.once("error", () => done(leaving));
  });
}

/** Create a rotating file logger writing to the home's `appLog`. */
export function createLogger(home: string): { readonly logFile: string; readonly log: (line: string) => void } {
  const logFile = runtimePaths(home).appLog;
  const log = (line: string) => {
    try {
      NodeFS.mkdirSync(NodePath.dirname(logFile), { recursive: true });
      rotateLog(logFile);
      NodeFS.appendFileSync(logFile, `${new Date().toISOString()} ${line}\n`);
    } catch {
      // Unwritable log path: continue without logging.
    }
  };
  return { logFile, log };
}

/** Open a URL in the OS's default web browser. */
export function openExternalBrowser(url: string, log?: (line: string) => void) {
  const [command, ...rest] = process.platform === "win32" ? ["rundll32", "url.dll,FileProtocolHandler"] : process.platform === "darwin" ? ["open"] : ["xdg-open"];
  const child = NodeChildProcess.spawn(command!, [...rest, url], { stdio: "ignore", detached: process.platform !== "win32", windowsHide: true });
  child.once("error", (error) => log?.(`no browser opened: ${error.message}`));
  child.unref();
}

export interface UninstallInput {
  readonly home?: string;
  readonly control?: string;
  readonly executable: string;
  readonly resourcesDir: string;
  readonly platform?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly run?: (command: string, args: readonly string[]) => boolean;
}

export interface UninstallResult {
  readonly stoppedRunning: boolean;
  readonly removedInstallDir: string | undefined;
  readonly homeKept: string;
}

/** What `--uninstall` says it did, on the command line, in the app's word for what a person keeps in it. */
export const uninstalled = (result: UninstallResult, { things }: Pick<Shell, "things">): string =>
  `Uninstalled ${brand().name}.${result.removedInstallDir ? ` Removed ${result.removedInstallDir}.` : ""}\nYour ${things} and settings are kept in ${result.homeKept} — delete that folder to remove all data.`;

function removableInstallDir(executable: string, resourcesDir: string, platform: string, env: Readonly<Record<string, string | undefined>>): string | undefined {
  if (!NodeFS.existsSync(NodePath.join(resourcesDir, "shell.json"))) return undefined;
  const { id, name } = brand();
  if (platform === "darwin") {
    const bundle = NodePath.resolve(executable, "..", "..", "..");
    if (!bundle.endsWith(`/${name}.app`)) return undefined;
    const parent = NodePath.dirname(bundle);
    const userApps = NodePath.join(env.HOME || NodeOS.homedir(), "Applications");
    return parent === "/Applications" || parent === userApps ? bundle : undefined;
  }
  if (platform === "linux") {
    const installDir = NodePath.dirname(executable);
    const data = env.XDG_DATA_HOME || NodePath.join(env.HOME || NodeOS.homedir(), ".local", "share");
    const expected = NodePath.join(data, id);
    return NodePath.resolve(installDir) === NodePath.resolve(expected) ? installDir : undefined;
  }
  if (platform === "win32" && env.LOCALAPPDATA) {
    const installDir = NodePath.resolve(NodePath.dirname(executable));
    const expected = NodePath.resolve(NodePath.join(env.LOCALAPPDATA, id));
    return installDir.toLowerCase() === expected.toLowerCase() ? installDir : undefined;
  }
  return undefined;
}

/**
 * Stop any running instance, remove login startup and desktop/menu shortcuts,
 * remove the installed shell folder when running from a standard install, and
 * keep `<home>` user data intact while reporting its path.
 */
export async function runUninstall(input: UninstallInput): Promise<UninstallResult> {
  const platform = input.platform ?? process.platform;
  const env = input.env ?? process.env;
  const home = input.home ?? homeFolder(env);
  const control = input.control ?? controlAddress(home, platform);
  const stoppedRunning = await sendControlQuit(control);
  removeDesktopIntegration({ platform, program: input.executable, env, ...(input.run ? { run: input.run } : {}) });

  const installDir = removableInstallDir(input.executable, input.resourcesDir, platform, env);
  let removedInstallDir: string | undefined;
  if (installDir && NodeFS.existsSync(installDir)) {
    if (platform === "win32") {
      // Wait briefly after this process exits before deleting the directory holding the running executable,
      // running from outside `installDir` and passing the path out-of-band to avoid cmd.exe quoting issues.
      const parentDir = NodePath.dirname(installDir);
      let externalNode: string | undefined;
      try {
        const candidate = NodeFS.readFileSync(storePaths(home).activeNode, "utf8").replace(/^\uFEFF/, "").trim();
        const rel = candidate ? NodePath.relative(NodePath.resolve(installDir).toLowerCase(), NodePath.resolve(candidate).toLowerCase()) : "";
        const insideInstall = rel === "" || (!rel.startsWith("..") && !NodePath.isAbsolute(rel));
        if (candidate && NodeFS.existsSync(candidate) && !insideInstall) {
          externalNode = candidate;
        }
      } catch {
        // Fall back to PowerShell when no store Node binary is available.
      }
      if (externalNode) {
        const helper = [
          'const fs = require("node:fs");',
          "const dir = process.argv[1];",
          "let tries = 0;",
          "const go = () => {",
          "  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {",
          "    if (++tries < 20) setTimeout(go, 250);",
          "  }",
          "};",
          "setTimeout(go, 500);",
        ].join("\n");
        const child = NodeChildProcess.spawn(externalNode, ["-e", helper, installDir], {
          cwd: parentDir,
          stdio: "ignore",
          detached: true,
          windowsHide: true,
        });
        child.once("error", () => {});
        child.unref();
      } else {
        const powershell = NodePath.join(env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
        const child = NodeChildProcess.spawn(
          powershell,
          ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", "Start-Sleep -Seconds 2; Remove-Item -LiteralPath $env:UNINSTALL_TARGET_DIR -Recurse -Force -ErrorAction SilentlyContinue"],
          {
            cwd: parentDir,
            env: { ...env, UNINSTALL_TARGET_DIR: installDir },
            stdio: "ignore",
            detached: true,
            windowsHide: true,
          },
        );
        child.once("error", () => {});
        child.unref();
      }
      removedInstallDir = installDir;
    } else {
      try {
        NodeFS.rmSync(installDir, { recursive: true, force: true });
        removedInstallDir = installDir;
      } catch {
        // Non-writable install location (e.g. /Applications without privileges).
      }
    }
  }
  return { stoppedRunning, removedInstallDir, homeKept: home };
}

function readShellMeta(resourcesDir: string): ShellMeta | undefined {
  try {
    const raw = JSON.parse(NodeFS.readFileSync(NodePath.join(resourcesDir, "shell.json"), "utf8")) as Partial<ShellMeta>;
    if (typeof raw.version === "string" && typeof raw.system === "string" && typeof raw.hash === "string") return raw as ShellMeta;
  } catch {
    // Running outside an installed shell (e.g. dev checkout or test).
  }
  return undefined;
}

export async function startDesktop(options: DesktopOptions): Promise<DesktopController | undefined> {
  const name = brand().name;
  const app = shellOf(options.app);
  const home = options.home ?? homeFolder();
  // Load user-level `<home>/.env` (such as `APP_HOSTS`) before `startFront` reads `process.env`; existing env vars win.
  try {
    process.loadEnvFile(NodePath.join(home, ".env"));
  } catch {
    // Missing or unreadable user-level `.env` is fine.
  }
  const paths = runtimePaths(home);
  const logger = options.log ? { logFile: options.logFile ?? paths.appLog, log: options.log } : createLogger(home);
  const { log, logFile } = logger;
  const atLogin = Boolean(options.atLogin);
  const headless = Boolean(options.headless);
  const control = options.control;
  const executable = options.executable;
  const resourcesDir = options.resourcesDir;
  const ui = options.ui;
  const reportsSaid = `If it does not start, ${name} tells the people who build it why, with its version and your system: never your ${app.things}. Settings, General turns this off.`;

  const automatic = automaticChoice(NodePath.join(paths.userData, "update.json"));
  const choiceFile = NodePath.join(paths.userData, "tray.json");

  function readChoices(): Choices {
    const kept = readJson(choiceFile);
    return {
      ...(typeof kept.startAtLogin === "boolean" ? { startAtLogin: kept.startAtLogin } : {}),
      ...(typeof kept.runsOn === "string" ? { runsOn: kept.runsOn } : {}),
      ...(typeof kept.updates === "string" ? { updates: kept.updates } : {}),
      ...(typeof kept.reports === "boolean" ? { reports: kept.reports } : {}),
    };
  }

  function writeChoices(change: Choices) {
    try {
      writeJson(choiceFile, { ...readChoices(), ...change });
    } catch {
      // Unwritable home.
    }
  }

  function feed(): string {
    // Let `<ID>_UPDATES` override the feed for this run only without overwriting tray.json.
    return feedOf(envValue(process.env, "UPDATES") ?? readChoices().updates);
  }

  async function holdAddress(
    waiting: () => string,
    note: () => string | undefined,
    extra: Pick<FrontInput, "onRetry" | "onReport" | "onUpdate" | "resting" | "wake">,
  ): Promise<{ front: Front; ranBefore: boolean }> {
    const kept = paths.front;
    const { port: was } = readJson(kept);
    const before = typeof was === "number" ? was : undefined;
    const front = await startFront({
      port: appPort(),
      before,
      log,
      waiting,
      note,
      logFile,
      ...extra,
      doors: app.doors,
      ...(appIcon() ? { icon: appIcon() } : {}),
    });
    writeJson(kept, { port: Number(new URL(front.origin).port) });
    return { front, ranBefore: before !== undefined };
  }

  let held: NodeNet.Server | undefined;
  const askers = new Set<NodeNet.Socket>();

  async function holdControl(take: (word: string, reply: (word: string) => void) => void): Promise<boolean> {
    if (!control) return true;
    if (process.platform !== "win32") NodeFS.mkdirSync(NodePath.dirname(control), { recursive: true, mode: 0o700 });
    const server = NodeNet.createServer((socket) => {
      askers.add(socket);
      socket.once("close", () => askers.delete(socket));
      NodeReadline.createInterface({ input: socket }).on("line", (line) => take(line.trim(), (word) => socket.write(`${word}\n`)));
      socket.on("error", () => {});
    });
    const listen = () =>
      new Promise<NodeJS.ErrnoException | undefined>((resolve) => {
        server.once("error", resolve);
        server.listen(control, () => resolve(undefined));
      });
    let error = await listen();
    if (error?.code === "EADDRINUSE" && !headless && (await askWay(control))) {
      log("a headless start made way");
      error = await listen();
    }
    if (error?.code === "EADDRINUSE") {
      const answered = await sendControlOpen(control, { atLogin: atLogin || headless, link: linkWanted });
      if (answered) return false;
      if (process.platform !== "win32") NodeFS.rmSync(control, { force: true });
      error = await listen();
    }
    if (error) {
      log(`the tray's address was not held: ${error.message}`);
    } else {
      if (process.platform !== "win32") {
        try {
          NodeFS.chmodSync(control, 0o600);
        } catch {
          // Ignore on filesystems without POSIX modes.
        }
      }
      held = server;
    }
    server.unref();
    return true;
  }

  log(`started${atLogin ? " at login" : headless ? " headless" : ""} (${executable})`);
  const shellMeta = readShellMeta(resourcesDir);
  let on = HERE;
  const activeVersion = () => (on.startsWith(WSL) ? inWsl?.installed()?.version : readInstalled(home)?.version) ?? shellMeta?.version ?? appVersion();

  let wantsOpen = !atLogin && !headless;
  /** An app link the next page the app opens on carries (`homePage`), taken by the first (`takeLink`). */
  let linkWanted = options.openLink === undefined ? undefined : appLinkOf(options.openLink);
  if (linkWanted && !headless) wantsOpen = true;
  let origin: string | undefined;
  let front: Front | undefined;
  let server: string | undefined;
  let early = false;
  let quitting = false;
  let retrying: { readonly why: string; readonly at: number; readonly now: () => void } | undefined;
  const loginOf = { platform: process.platform, program: executable, env: process.env };

  let runtime: ReturnType<typeof startRuntime> | undefined;
  let inWsl: WslRuntime | undefined;
  let updater: Updater | undefined;
  let movingTo: string | undefined;
  let hotSwapping: string | undefined;
  let toldEnded = false;
  let resting = false;
  let waking: Promise<void> | undefined;
  let answeredAt = 0;
  let said = "";
  let toldPage = "";
  let telling: ReturnType<typeof setInterval> | undefined;
  let updateTimer: ReturnType<typeof setInterval> | undefined;
  let restTimer: ReturnType<typeof setInterval> | undefined;
  let countsTimer: ReturnType<typeof setInterval> | undefined;
  const notify = (title: string, body: string) => ui.onNotify(title, body);

  /** The link a page waits on, taken at once by the page that opens on it, so a second page (a link clicked twice) does not open on it too, or leave it. */
  const takeLink = () => {
    const link = linkWanted;
    linkWanted = undefined;
    return link;
  };

  /** The page a window opens on when none is asked for: the app's home, with the link that came where one did (app.ts `home`). */
  const homePage = (link: string | undefined) => (link ? `${app.home}${app.home.includes("?") ? "&" : "?"}${new URLSearchParams([["link", link]])}` : app.home);

  /** The page a window opens on before the app answers: the link goes with it, as the page may reach the server before it hears where to go. */
  const waitingPage = () => homePage(linkWanted);

  function openTarget(targetOrigin: string, at: string | undefined, openFn: (url: string, opts?: { readonly navigate?: boolean }) => void) {
    const link = at ? undefined : takeLink();
    openFn(`${targetOrigin}${at ?? homePage(link)}`, { navigate: Boolean(at) || Boolean(link) });
  }

  const quit = async (updating = false, beforeExit?: () => void) => {
    if (quitting) return;
    quitting = true;
    clearInterval(telling);
    clearInterval(updateTimer);
    clearInterval(restTimer);
    clearInterval(countsTimer);
    log("quitting");
    if (updating) {
      origin = undefined;
      front?.tell({ starting: { step: "Restarting to finish the update" } });
      front?.to(undefined);
    } else {
      await front?.close();
    }
    await runtime?.stop().catch((error: unknown) => log(`stop: ${String(error)}`));
    if (updating) await front?.close();
    // Close the listening socket before ending client sockets so a waiting start (askWay) can bind immediately on EOF.
    if (held) {
      const closed = new Promise<void>((resolve) => held!.close(() => resolve()));
      for (const socket of askers) socket.end();
      await closed;
    } else {
      for (const socket of askers) socket.end();
    }
    try {
      beforeExit?.();
    } catch (error) {
      log(`relaunch: ${message(error)}`);
    }
    ui.onQuit(updating);
  };

  const open = (page?: string) => {
    if (retrying) return void retrying.now();
    if (inWsl?.ended()) return void startAgain();
    if (!page && ui.focusExistingWindow?.()) return;
    if (!origin) {
      if (!front) return void (wantsOpen = true);
      early = true;
      return ui.openWindow(`${front.origin}${page ?? waitingPage()}`, { navigate: Boolean(page) });
    }
    openTarget(origin, page, ui.openWindow);
  };

  const openLink = (asked: string) => {
    const link = appLinkOf(asked);
    if (!link) return;
    log(`a link asks to open ${link.slice(0, 200)}`);
    linkWanted = link;
    if (retrying) return void retrying.now();
    if (inWsl?.ended()) return void startAgain();
    // Answering or not, the window goes to the page the link waits on: now, or as the app gets ready (`homePage`).
    if (!origin) {
      if (!front) return void (wantsOpen = true);
      early = true;
      return ui.openWindow(`${front.origin}${waitingPage()}`, { navigate: true });
    }
    openTarget(origin, undefined, ui.openWindow);
  };

  const openInBrowser = (page?: string) => {
    if (retrying) return void retrying.now();
    if (inWsl?.ended()) return void startAgain();
    if (!origin) {
      if (!front) return;
      early = true;
      return ui.openBrowser(`${front.origin}${page ?? app.home}`);
    }
    openTarget(origin, page, (url) => ui.openBrowser(url));
  };

  const setLogin = (enabled: boolean) => {
    if (setStartAtLogin(loginOf, enabled)) writeChoices({ startAtLogin: enabled });
    ui.onState({ login: startsAtLogin(loginOf) });
  };

  /** Every page told where the updates stand now: also as a server takes another's place, which may be of another version. */
  const tellUpdates = () => {
    if (updater) front?.update(updater.state());
  };

  const updateAsked = (asked: UpdateAsked): boolean => {
    if (!updater) return false;
    if (asked.do === "check") void updater.checkNow();
    else if (asked.do === "install") void updater.installNow(asked.stopTurn);
    else {
      automatic.set(asked.on);
      tellUpdates();
    }
    return true;
  };

  /** Every request goes to the server at `at` from now. */
  const serve = (at: string) => {
    server = at;
    front!.to(at);
    origin = front!.origin;
    answeredAt = Date.now();
    resting = false;
    tellUpdates();
  };

  const stepNow = (of: ReturnType<typeof startRuntime>) => {
    const status = of.status();
    if (status.phase !== "failed") return stepOf(status, of.setUpBefore, app);
    const icon = process.platform === "win32" ? "under ^ by the clock" : process.platform === "darwin" ? "in the menu bar" : "in the top bar";
    const again = headless ? "" : `Quit ${name} from its icon ${icon} and open it again. `;
    return { step: `${status.error[0]?.toUpperCase() ?? ""}${status.error.slice(1)}`, failed: `${again}What happened is written in ${logFile}.` };
  };

  const places: Place[] = [{ id: HERE, title: hereTitle(process.platform) }];
  const titleOf = (place: string) => places.find((p) => p.id === place)?.title ?? place;
  const runs = () => ({ on, title: titleOf(on), places: places.length > 1 ? places : [] });

  let startPlace: (place: string, manifest?: ReleaseManifest) => { runtime: ReturnType<typeof startRuntime>; wsl?: WslRuntime };

  const moveTo = async (to: string, fromTray = false) => {
    if (movingTo !== undefined || quitting || to === on || !places.some((p) => p.id === to) || !front) return;
    movingTo = to;
    const title = titleOf(to);
    log(`moving to ${title}`);
    const next = startPlace(to);
    const moveTelling = setInterval(() => front!.tell({ moving: { to, title, ...stepNow(next.runtime) } }), 300);
    front.tell({ moving: { to, title, step: "Starting" } });
    let answers: string;
    try {
      answers = await next.runtime.ready();
    } catch (error) {
      clearInterval(moveTelling);
      await next.runtime.stop().catch(() => {});
      movingTo = undefined;
      front.tell({ failed: { title, error: message(error) } });
      notify(`${name} did not move to ${title}`, `${message(error)}. It goes on where it ran.`);
      return;
    }
    clearInterval(moveTelling);
    front.tell({ moving: { to, title, step: `Opening your ${app.things}` } });
    if (server) await app.carry(server, answers).catch((error: unknown) => log(`what the person chose was not carried: ${message(error)}`));
    const before = runtime;
    runtime = next.runtime;
    inWsl = next.wsl;
    on = to;
    writeChoices({ runsOn: to });
    toldEnded = false;
    void updater?.moved();
    serve(answers);
    front.tell({ moved: { to, title } });
    toldPage = "";
    ui.onState({ runs: runs(), open: "" });
    log(`runs on ${title} at ${server}`);
    await before?.stop().catch((error: unknown) => log(`stop: ${String(error)}`));
    movingTo = undefined;
    if (fromTray && front.listening() === 0) open();
  };

  /** Hot-swap the active server sidecar onto the store layers the updater downloaded and unpacked (in WSL, WSL's) without restarting the shell. */
  const hotSwap = async (manifest: ReleaseManifest) => {
    if (quitting || !front) return;
    hotSwapping = manifest.version;
    origin = undefined;
    toldPage = "";
    front.tell({ starting: { step: `Updating to ${manifest.version}` } });
    front.to(undefined);
    try {
      const before = runtime;
      await before?.stop().catch((error: unknown) => log(`hot-swap stop: ${String(error)}`));
      const next = startPlace(on, manifest);
      runtime = next.runtime;
      inWsl = next.wsl;
      serve(await runtime.ready());
    } finally {
      hotSwapping = undefined;
    }
    // As at a start: where a link clicked meanwhile waits and no page listens yet (the one it opened still loading, or closed), the window is sent there.
    const link = takeLink();
    if (front.listening() > 0 || !link) {
      front.tell({ ready: { to: link ? homePage(link) : "/" } });
    } else {
      front.tell({});
      ui.openWindow(`${origin}${homePage(link)}`, { navigate: true });
    }
    toldPage = "";
    if (shellMeta && !explicitPack && !headless) syncUninstallEntry({ ...loginOf, version: activeVersion() });
    log(`hot-swapped server to ${manifest.version} at ${server}`);
  };

  /** Start the server again where it runs, and then open the app, unless not to (`openOnReady`), or only have each page that waits for it load again (`stay`). */
  const startAgain = async ({ openOnReady = true, stay = false }: { readonly openOnReady?: boolean; readonly stay?: boolean } = {}) => {
    if (movingTo !== undefined || hotSwapping !== undefined || quitting) return;
    if (retrying) return void retrying.now();
    movingTo = on;
    toldEnded = false;
    origin = undefined;
    toldPage = "";
    front?.tell({ starting: { step: "Starting" } });
    ui.onState({ open: "" });
    let retryTelling: ReturnType<typeof setInterval> | undefined;
    try {
      const prev = runtime;
      await prev?.stop().catch(() => {});
      const again = startPlace(on);
      runtime = again.runtime;
      inWsl = again.wsl;
      retryTelling = setInterval(() => {
        if (runtime && front) front.tell({ starting: stepNow(runtime) });
      }, 300);
      serve(await runtime.ready());
      log(`runs on ${titleOf(on)} at ${server}`);
    } catch (error) {
      log(`not started again: ${message(error)}`);
      if (runtime && front) {
        const failed = stepNow(runtime);
        toldPage = JSON.stringify({ starting: failed });
        front.tell({ starting: failed });
      }
      return;
    } finally {
      clearInterval(retryTelling);
      movingTo = undefined;
    }
    looking();
    if (front && front.listening() > 0 && origin) {
      const link = takeLink();
      front.tell({ ready: stay && !link ? {} : { to: homePage(link) } });
    } else if (openOnReady) {
      open();
    }
  };

  const restAfterMs = Number(envValue(process.env, "REST_MS")) || REST_AFTER_MS;
  /** Whether nothing has used the server for `restAfterMs`: no page is open on it, no agent's turn runs in it, and no one's input or call came. */
  const unused = async () => {
    if (!origin || !front || front.listening() > 0 || movingTo !== undefined || hotSwapping !== undefined) return false;
    const activity = await askActivity(origin);
    return activity !== null && activity.turns === 0 && Math.min(activity.inputAgoMs ?? Number.POSITIVE_INFINITY, Date.now() - answeredAt) >= restAfterMs;
  };

  let checkingRest = false;
  /** The server stopped while nothing uses it, which gives its memory back; the address stays, and the next request starts it again (`wake`). */
  const rest = async () => {
    if (checkingRest) return;
    checkingRest = true;
    try {
      if (!(await unused()) || !origin || quitting || movingTo !== undefined || hotSwapping !== undefined || !front || front.listening() > 0) return;
      log("the server rests: nothing uses it");
      resting = true;
      origin = undefined;
      front.to(undefined);
      await runtime?.stop().catch((error: unknown) => log(`stop: ${message(error)}`));
    } finally {
      checkingRest = false;
    }
  };

  const wake = () => {
    if (resting) {
      resting = false;
      waking = startAgain({ openOnReady: false, stay: true }).finally(() => (waking = undefined));
    }
    return waking;
  };

  const take = (word: string, reply: (word: string) => void = () => {}) => {
    if (word === MAKE_WAY) {
      if (!headless) return reply(STAYING);
      reply(LEAVING);
      log("makes way for another start");
      void quit();
    } else if (word === "open") open();
    else if (word.startsWith("open link ")) openLink(word.slice("open link ".length));
    else if (word === "open browser") openInBrowser();
    else if (word === "about") open(app.about);
    else if (word === "quit") void quit();
    else if (word === "login on" || word === "login off") setLogin(word === "login on");
    else if (word.startsWith("run on ")) void moveTo(word.slice("run on ".length), true);
  };

  if (!(await holdControl(take))) {
    log("another start runs: told it to open");
    ui.onOther?.();
    return undefined;
  }

  const explicitPack = packOf(process.env, NodePath.join(resourcesDir, "launcher.cjs"));
  /** A released build, on its own store's packs: an installed shell, or a headless start, which needs none. */
  const released = !explicitPack && (shellMeta !== undefined || headless);
  // It exposes the receiver URL for opted-in or explicit user-initiated reports.
  const reportsTo = receiver(process.env, released);
  const reporting = () => (reportsTo && readChoices().reports === true ? reportsTo : undefined);
  const telemetry = telemetryOf(home);
  const sendCounts = () => void (reportsTo && telemetry.send(countsReceiver(reportsTo), { version: activeVersion(), system: `${process.platform}-${process.arch}` }).catch((error: unknown) => log(`usage counts: ${message(error)}`)));
  sendCounts();
  countsTimer = setInterval(sendCounts, COUNTS_EVERY_MS);
  const reportRuns = () => (on.startsWith(WSL) ? "WSL" : hereTitle(process.platform));
  const address = await holdAddress(
    () => (runtime ? tooltip(runtime.status(), runtime.setUpBefore, app) : `${name}: starting`),
    () => (reporting() ? reportsSaid : undefined),
    {
      onRetry: () => {
        if (!origin && !wake()) void startAgain({ openOnReady: false });
      },
      resting: () => resting,
      wake,
      onUpdate: updateAsked,
      ...(reportsTo
        ? {
            onReport: () =>
              sendStartReport({
                to: reportsTo,
                status: runtime?.status() ?? { phase: "failed", error: "it did not start" },
                version: activeVersion(),
                runs: reportRuns(),
                log,
              }),
          }
        : {}),
    },
  );
  front = address.front;
  ui.onFrontReady?.(front.origin);

  if (!headless) {
    const choice = readChoices().startAtLogin;
    if (choice === true) setStartAtLogin(loginOf, true);
    addToMenu({ ...loginOf, categories: app.categories });
    if (shellMeta && !explicitPack) syncUninstallEntry({ ...loginOf, version: activeVersion() });
    ui.onState({ login: startsAtLogin(loginOf) });
  }

  const path = await loginPath({ platform: process.platform, shell: process.env.SHELL, path: process.env.PATH ?? "" });

  const wsl = wslProgram(process.env, process.platform);
  const listed = (wsl ? distros(wsl) : Promise.resolve([])).then((names) => void places.push(...names.map((distro) => ({ id: `${WSL}${distro}`, title: `WSL (${distro})` }))));
  const kept = readChoices().runsOn;
  if (kept !== undefined && kept !== HERE) await listed;
  if (kept !== undefined && places.some((p) => p.id === kept)) on = kept;
  if (kept !== undefined && kept !== on) notify(`${name} runs on ${hereTitle(process.platform)}`, `${kept.slice(WSL.length)} is no longer in WSL.`);
  void listed.then(() => places.length > 1 && ui.onState({ runs: runs() }));

  const aboutDesktop = () => ({
    app: activeVersion(),
    system: `${process.platform}-${process.arch}`,
    runs: runs(),
    ...(reportsTo ? { reports: { on: reporting() !== undefined, to: reportsTo }, telemetry: telemetry.now() } : {}),
  });
  const turnReports = (enabled: boolean) => writeChoices({ reports: enabled });
  // The first counts go at once, of a run and after the person was asked, since a short use may see no more; the rest wait for the timer.
  let waits = false;
  const askTelemetry = (asked: TelemetryAsked) => {
    telemetry.ask(asked);
    const counts = "counts" in asked;
    if (!counts || !waits) sendCounts();
    waits = counts;
  };
  const tellStart = startReports({ to: reporting, version: activeVersion, runs: reportRuns, log });
  const startOn = () =>
    startRuntime({
      home,
      ...(explicitPack ? { pack: explicitPack } : { feed: feed(), ...(shellMeta ? { shellHash: shellMeta.hash } : {}) }),
      path,
      log,
      platform: process.platform,
      port: 0,
      address: front!.origin,
      desktop: aboutDesktop,
      runOn: (to) => void moveTo(to),
      reports: turnReports,
      telemetry: askTelemetry,
      serverEnv: app.serverEnv,
    });
  const storeIn = (distro: string) => ({ program: wsl!, distro, feed: feed(), runtimeDir: paths.dir, log });
  const startIn = (distro: string, manifest?: ReleaseManifest) =>
    startWsl({
      ...storeIn(distro),
      notify,
      start: { ...(envValue(process.env, "PORT") !== undefined ? { port: 0 } : {}) },
      runOn: (to) => void moveTo(to),
      reports: turnReports,
      telemetry: (asked) => {
        try {
          askTelemetry(asked);
        } catch (error) {
          log(`usage counts: ${message(error)}`);
        }
      },
      ...(manifest ? { manifest } : {}),
    });
  startPlace = (place: string, manifest?: ReleaseManifest): { runtime: ReturnType<typeof startRuntime>; wsl?: WslRuntime } => {
    if (!place.startsWith(WSL)) return { runtime: startOn() };
    const wslRuntime = startIn(place.slice(WSL.length), manifest);
    return { runtime: wslRuntime, wsl: wslRuntime };
  };
  ({ runtime, wsl: inWsl } = startPlace(on));

  if (wantsOpen) {
    wantsOpen = false;
    if (!options.immediateWindow && address.ranBefore && (await front.heard(TAB_BACK_MS))) early = true;
    else open();
  }

  // Enable updates when running from an installed shell (shell.json present) or headless, and not overridden by a dev pack.
  if (released) {
    updater = createUpdater({
      feed: feed(),
      home,
      system: shellMeta?.system ?? currentSystem(),
      tray: executable,
      waitPids: options.waitPids,
      logFile,
      currentVersion: activeVersion,
      shellHash: () => (headless ? undefined : shellMeta?.hash),
      now: Date.now,
      automatic: automatic.get,
      behind: () => compareVersions(shellMeta?.version ?? appVersion(), activeVersion()) > 0,
      busy: async () => {
        const phase = runtime?.status().phase;
        if (phase !== "ready" || !origin) return false;
        const activity = await askActivity(origin);
        return activity !== null && activity.turns > 0;
      },
      quiet: async () => {
        const status = runtime?.status();
        if (status && unanswered(status)) return true;
        if (status?.phase !== "ready" || !origin) return false;
        const activity = await askActivity(origin);
        return activity !== null && isQuiet(activity);
      },
      unanswered: () => (runtime ? unanswered(runtime.status()) : false),
      remoteBackend: () => {
        if (!on.startsWith(WSL)) return undefined;
        const distro = on.slice(WSL.length);
        return { system: "linux-x64", installed: inWsl?.installed(), prepare: (manifest) => prepareWsl(storeIn(distro), manifest) };
      },
      onHotSwap: hotSwap,
      quit: (beforeExit) => quit(true, beforeExit),
      changed: (state) => front!.update(state),
      log,
    });
    tellUpdates();
  } else {
    log("no updates: running outside an installed shell");
  }
  if (headless) restTimer = setInterval(() => void rest(), Math.min(60_000, restAfterMs));

  let looked = false;
  const looking = () => {
    if (looked) return;
    looked = true;
    void updater?.tick();
    // An update of a server that rests waits for its next start: installing it would start it.
    updateTimer = setInterval(() => resting || void updater?.tick(), 60_000);
  };

  let toldReady = false;
  const tellPage = (starting: { readonly step: string; readonly percent?: number; readonly failed?: string }) => {
    const encoded = JSON.stringify({ starting });
    if (encoded === toldPage) return;
    toldPage = encoded;
    front!.tell({ starting });
  };
  const retryWords = () => retrying && `It did not start in ${titleOf(on)}: ${retrying.why}. Trying again in ${Math.max(0, Math.ceil((retrying.at - Date.now()) / 1000))} s`;
  telling = setInterval(() => {
    if (quitting || resting) return;
    const status = runtime!.status();
    // Its ready may never come: the release that fixes it is looked for from here.
    if (unanswered(status)) looking();
    // A start in WSL tried again is told of once its tries are over (below).
    if (!retrying && movingTo === undefined && hotSwapping === undefined) tellStart(status);
    const ended = inWsl?.ended() === true;
    const again = retryWords();
    const now = hotSwapping
      ? `${name}: updating to ${hotSwapping}…`
      : movingTo !== undefined
        ? `${name}: starting on ${titleOf(movingTo)}…`
        : ended
          ? `${name} stopped: ${titleOf(on)} was shut down`
          : again
            ? `${name}: ${again[0]!.toLowerCase()}${again.slice(1)}`
            : tooltip(status, runtime!.setUpBefore, app);
    if (now !== said) {
      ui.onState({ tooltip: (said = now) });
      if (status.phase === "failed" && !ended && !retrying && movingTo === undefined && hotSwapping === undefined) notify(`${name} did not start`, status.error);
    }
    if (ended && !toldEnded && movingTo === undefined) {
      toldEnded = true;
      origin = undefined;
      ui.onState({ open: "Start again" });
      notify(`${name} stopped`, `${titleOf(on)} was shut down. Click Start again in its menu to start it there again.`);
    }
    inWsl?.desktop(aboutDesktop());
    if (!origin && movingTo === undefined) tellPage(hotSwapping ? { step: `Updating to ${hotSwapping}` } : again ? { step: again } : stepNow(runtime!));
    const notice = toldReady ? undefined : readyNotice(status, runtime!.setUpBefore, atLogin, process.platform, app);
    if (notice) {
      toldReady = true;
      notify(notice.title, notice.body);
    }
  }, 500);

  // Boot the active runtime asynchronously so callers receive the controller right away.
  void (async () => {
    let first = runtime!;
    for (let tried = 0; ; tried += 1) {
      try {
        serve(await runtime!.ready());
        if (inWsl) log(`runs on ${titleOf(on)} at ${server}`);
        break;
      } catch (error) {
        if (runtime !== first) return looking();
        log(`not started: ${String(error)}`);
        looking();
        const pause = inWsl && !quitting ? WSL_AGAIN_MS[tried] : undefined;
        if (pause === undefined) {
          const status = runtime!.status();
          const now = tooltip(status, runtime!.setUpBefore, app);
          if (now !== said) {
            ui.onState({ tooltip: (said = now) });
            if (status.phase === "failed") notify(`${name} did not start`, status.error);
          }
          tellPage(stepNow(runtime!));
          tellStart(status);
          return;
        }
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, pause);
          retrying = { why: message(error), at: Date.now() + pause, now: () => (clearTimeout(timer), resolve()) };
          ui.onState({ open: "Start again" });
        });
        retrying = undefined;
        ui.onState({ open: "" });
        if (quitting || runtime !== first) return;
        log(`starting again in ${titleOf(on)}`);
        ({ runtime, wsl: inWsl } = startPlace(on));
        first = runtime;
      }
    }
    if (quitting) return;
    if (shellMeta && !explicitPack && !headless) syncUninstallEntry({ ...loginOf, version: activeVersion() });
    looking();
    // A window opened early hears where to go once the app answers; where a link waits and no page listens yet (one still loading, or closed), the window is sent there.
    if (early && (front!.listening() > 0 || !linkWanted)) front!.tell({ ready: { to: homePage(takeLink()) } });
    else if (early) openTarget(front!.origin, undefined, ui.openWindow);
    else if (wantsOpen) open();
  })();

  return {
    open,
    openLink,
    openInBrowser,
    about: () => open(app.about),
    setLogin,
    runOn: (placeId) => void moveTo(placeId, true),
    command: take,
    quit: () => quit(false),
    origin: () => origin ?? front?.origin,
  };
}
