import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { brand } from "@platform/shared/built.ts";
import { appId, productName } from "./home.ts";

/**
 * Start at login (Windows HKCU Run key, macOS LaunchAgent, Linux XDG autostart),
 * Linux XDG desktop menu registration, which is also the handler of the app's
 * links there (core.ts `appLinkOf`; Windows' and macOS's are
 * electron.ts's), what Windows' Start Menu shortcut says (written by
 * `electron.ts`), and uninstall cleanup of OS integrations.
 */

type Run = (command: string, args: readonly string[]) => boolean;

const runSync: Run = (command, args) => NodeChildProcess.spawnSync(command, args, { stdio: "ignore", windowsHide: true, timeout: 10_000 }).status === 0;

const RUN_KEY = String.raw`HKCU\Software\Microsoft\Windows\CurrentVersion\Run`;
const MUI_CACHE_KEY = String.raw`HKCU\Software\Classes\Local Settings\Software\Microsoft\Windows\Shell\MuiCache`;
/** Where Windows' Settings › Apps finds the app, as reg.exe names the key, of the brand's id: a built app's own, or the one install.ps1 is rendered with. */
export const uninstallKey = (id = brand().id) => `${String.raw`HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall`}\\${id}`;
/** Where Electron's `setAsDefaultProtocolClient` registers the app's links on Windows. */
const linkKey = () => `${String.raw`HKCU\Software\Classes`}\\${brand().id}`;

export interface LoginInput {
  readonly platform: string;
  readonly program: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly run?: Run;
}

function entryFile(input: LoginInput): string {
  const home = input.env?.HOME || NodeOS.homedir();
  if (input.platform === "darwin") return NodePath.join(home, "Library", "LaunchAgents", `${appId()}.plist`);
  const config = input.env?.XDG_CONFIG_HOME || NodePath.join(home, ".config");
  return NodePath.join(config, "autostart", `${appId()}.desktop`);
}

const xml = (text: string) => text.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
const execQuoted = (path: string) => `"${path.replace(/[\\"`$]/g, (c) => `\\${c}`)}"`;

function entry(input: LoginInput): string {
  if (input.platform === "darwin")
    return [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      '<plist version="1.0">',
      "<dict>",
      `  <key>Label</key><string>${xml(appId())}</string>`,
      `  <key>ProgramArguments</key><array><string>${xml(input.program)}</string><string>--login</string></array>`,
      "  <key>RunAtLoad</key><true/>",
      "  <key>LimitLoadToSessionType</key><string>Aqua</string>",
      "</dict>",
      "</plist>",
      "",
    ].join("\n");
  return ["[Desktop Entry]", "Type=Application", `Name=${productName()}`, `Exec=${execQuoted(input.program)} --login`, "X-GNOME-Autostart-enabled=true", "NoDisplay=true", ""].join("\n");
}

export function startsAtLogin(input: LoginInput): boolean {
  if (input.platform === "win32") return (input.run ?? runSync)("reg", ["query", RUN_KEY, "/v", productName()]);
  return NodeFS.existsSync(entryFile(input));
}

export function setStartAtLogin(input: LoginInput, on: boolean): boolean {
  if (input.platform === "win32") {
    const run = input.run ?? runSync;
    if (on) return run("reg", ["add", RUN_KEY, "/v", productName(), "/t", "REG_SZ", "/d", `"${input.program}" --login`, "/f"]);
    return !startsAtLogin(input) || run("reg", ["delete", RUN_KEY, "/v", productName(), "/f"]);
  }
  const file = entryFile(input);
  try {
    if (on) {
      NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
      NodeFS.writeFileSync(file, entry(input));
    } else NodeFS.rmSync(file, { force: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * Register Linux XDG app menu icon and desktop entry pointing to the installed
 * desktop binary, which takes the app's links (`%u`, after `--`, where no
 * switch is read: electron.ts `switchesOf`) and is their default handler;
 * set again only where it says anything else, as after an install or a move.
 */
export function addToMenu(input: LoginInput & { readonly categories: readonly string[] }) {
  if (input.platform !== "linux") return;
  const iconSrc = NodePath.join(NodePath.dirname(input.program), "resources", "icon.png");
  if (!NodeFS.existsSync(iconSrc)) return;
  const home = input.env?.HOME || NodeOS.homedir();
  const data = input.env?.XDG_DATA_HOME || NodePath.join(home, ".local", "share");
  const { id } = brand();
  try {
    const icon = NodePath.join(data, "icons", "hicolor", "512x512", "apps", `${id}.png`);
    NodeFS.mkdirSync(NodePath.dirname(icon), { recursive: true });
    NodeFS.copyFileSync(iconSrc, icon);
    const applications = NodePath.join(data, "applications");
    const desktop = NodePath.join(applications, `${appId()}.desktop`);
    const said = [
      "[Desktop Entry]",
      "Type=Application",
      `Name=${productName()}`,
      `Exec=${execQuoted(input.program)} -- %u`,
      `Icon=${id}`,
      `StartupWMClass=${productName()}`,
      `Categories=${input.categories.map((c) => `${c};`).join("")}`,
      `MimeType=x-scheme-handler/${id};`,
      "Terminal=false",
      "",
    ].join("\n");
    if (NodeFS.existsSync(desktop) && NodeFS.readFileSync(desktop, "utf8") === said) return;
    NodeFS.mkdirSync(applications, { recursive: true });
    NodeFS.writeFileSync(desktop, said);
    const run = input.run ?? runSync;
    run("xdg-mime", ["default", `${appId()}.desktop`, `x-scheme-handler/${id}`]);
    run("update-desktop-database", [applications]);
  } catch {
    // Unwritable home: keep running without desktop menu entry.
  }
}

/** A Windows Start Menu shortcut's fields, as Electron's `shell.readShortcutLink` and `writeShortcutLink` take them. */
export interface Shortcut {
  readonly target: string;
  readonly cwd: string;
  readonly icon: string;
  readonly iconIndex: number;
  readonly appUserModelId: string;
}

/**
 * Where the Start Menu shortcut is and what it says. Windows ties the taskbar
 * button, a pin and the notifications to the shortcut that carries the app's
 * own ID (`app.setAppUserModelId`); any other shortcut pointing at the same
 * executable breaks taskbar grouping and falls back to the generic Electron icon.
 */
export function startMenuShortcut(input: LoginInput): { readonly path: string; readonly shortcut: Shortcut } | undefined {
  const appData = input.env?.APPDATA;
  if (input.platform !== "win32" || !appData) return undefined;
  return {
    path: NodePath.join(appData, "Microsoft", "Windows", "Start Menu", "Programs", `${productName()}.lnk`),
    shortcut: { target: input.program, cwd: NodePath.win32.dirname(input.program), icon: input.program, iconIndex: 0, appUserModelId: appId() },
  };
}

/**
 * Remove duplicate Start Menu shortcuts (such as an orphaned `Electron.lnk` from an
 * older unbranded install) that point at the same executable or claim the same
 * `appUserModelId`, which otherwise hijack Windows Start search and taskbar icons.
 */
export function pruneStaleStartMenuShortcuts(
  wanted: { readonly path: string; readonly shortcut: Shortcut },
  readLink: (path: string) => Record<string, unknown> | undefined,
): string[] {
  const dir = NodePath.dirname(wanted.path);
  const keepName = NodePath.basename(wanted.path).toLowerCase();
  const targetLower = wanted.shortcut.target.toLowerCase();
  const aumidLower = wanted.shortcut.appUserModelId.toLowerCase();
  let entries: string[];
  try {
    entries = NodeFS.readdirSync(dir);
  } catch {
    return [];
  }
  const removed: string[] = [];
  for (const entry of entries) {
    if (!entry.toLowerCase().endsWith(".lnk") || entry.toLowerCase() === keepName) continue;
    const candidate = NodePath.join(dir, entry);
    const link = readLink(candidate);
    if (!link) continue;
    const linkTarget = typeof link.target === "string" ? link.target.toLowerCase() : "";
    const linkAumid = typeof link.appUserModelId === "string" ? link.appUserModelId.toLowerCase() : "";
    if (linkTarget !== targetLower && linkAumid !== aumidLower) continue;
    try {
      NodeFS.rmSync(candidate, { force: true });
      removed.push(candidate);
    } catch {
      // Ignore locked or unwritable shortcut.
    }
  }
  return removed;
}

/** What Settings › Apps says of the app and uninstalls it by, `program` its exe in `installDir`: each value's name and data, a number a DWORD. */
export function uninstallValues(input: { readonly program: string; readonly installDir: string; readonly version: string; readonly name?: string }): ReadonlyArray<readonly [string, string | number]> {
  const name = input.name ?? productName();
  return [
    ["DisplayName", name],
    ["DisplayVersion", input.version],
    ["Publisher", name],
    ["InstallLocation", input.installDir],
    ["DisplayIcon", `${input.program},0`],
    ["UninstallString", `"${input.program}" --uninstall`],
    ["NoModify", 1],
    ["NoRepair", 1],
  ];
}

/** Keep Windows Add/Remove Programs (`DisplayVersion`, `DisplayIcon`, `UninstallString`) in sync after auto-updates and clear stale `Electron` MuiCache labels. */
export function syncUninstallEntry(input: LoginInput & { readonly version: string }) {
  if (input.platform !== "win32" || !input.version) return;
  const run = input.run ?? runSync;
  for (const [valueName, data] of uninstallValues({ program: input.program, installDir: NodePath.win32.dirname(input.program), version: input.version }))
    run("reg", ["add", uninstallKey(), "/v", valueName, "/t", typeof data === "number" ? "REG_DWORD" : "REG_SZ", "/d", String(data), "/f"]);
  // Drop stale MuiCache entries so an upgraded exe does not keep displaying "Electron" / "GitHub, Inc.".
  run("reg", ["delete", MUI_CACHE_KEY, "/v", `${input.program}.FriendlyAppName`, "/f"]);
  run("reg", ["delete", MUI_CACHE_KEY, "/v", `${input.program}.ApplicationCompany`, "/f"]);
}

/** Ask Windows Explorer to flush its icon cache after shortcut/icon changes without restarting Explorer. */
export function refreshWindowsShell(platform: string = process.platform, env: Readonly<Record<string, string | undefined>> = process.env) {
  if (platform !== "win32") return;
  const ie4uinit = NodePath.win32.join(env.SystemRoot || "C:\\Windows", "System32", "ie4uinit.exe");
  try {
    const child = NodeChildProcess.spawn(ie4uinit, ["-show"], { stdio: "ignore", detached: true, windowsHide: true });
    child.once("error", () => {});
    child.unref();
  } catch {
    // Non-fatal: icon cache will refresh on next Explorer restart.
  }
}

/** Remove start-at-login entry, desktop menu/Start Menu shortcuts, CLI symlink, and Windows Uninstall key. */
export function removeDesktopIntegration(input: LoginInput) {
  setStartAtLogin(input, false);
  const { id } = brand();
  if (input.platform === "linux") {
    const home = input.env?.HOME || NodeOS.homedir();
    const data = input.env?.XDG_DATA_HOME || NodePath.join(home, ".local", "share");
    for (const target of [
      NodePath.join(data, "applications", `${appId()}.desktop`),
      NodePath.join(data, "icons", "hicolor", "512x512", "apps", `${id}.png`),
    ]) {
      try {
        NodeFS.rmSync(target, { force: true });
      } catch {
        // Ignore missing or unwritable desktop integration paths.
      }
    }
    const binLink = NodePath.join(home, ".local", "bin", id);
    try {
      if (NodeFS.lstatSync(binLink).isSymbolicLink()) NodeFS.rmSync(binLink, { force: true });
    } catch {
      // No symlink present.
    }
    return;
  }
  if (input.platform === "win32") {
    const run = input.run ?? runSync;
    run("reg", ["delete", uninstallKey(), "/f"]);
    run("reg", ["delete", linkKey(), "/f"]);
    const shortcut = startMenuShortcut(input)?.path;
    if (shortcut) {
      try {
        NodeFS.rmSync(shortcut, { force: true });
      } catch {
        // Ignore missing shortcut.
      }
    }
  }
}
