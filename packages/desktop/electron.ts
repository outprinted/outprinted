import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { BrowserWindow, type BrowserWindowConstructorOptions, Menu, type MenuItemConstructorOptions, Notification, Tray, type WebContents, app, nativeImage, screen, shell } from "electron";

import { type Shell, type ShellApp, shellOf } from "./app.ts";
import { brand } from "@platform/shared/built.ts";
import { appLinkOf, type DesktopController, type DesktopState, controlAddress, createLogger, runUninstall, sendControlOpen, sendControlQuit, startDesktop, uninstalled } from "./core.ts";
import { appId, homeFolder, runtimePaths } from "./home.ts";
import { pruneStaleStartMenuShortcuts, refreshWindowsShell, startMenuShortcut } from "./login.ts";
import { pruneStaleShellDirs } from "./update.ts";
import { MIN_WINDOW_HEIGHT, MIN_WINDOW_WIDTH, type WindowState, classifyNavigation, loadWindowState, saveWindowState } from "./window.ts";

/**
 * Thin Electron main process, `startElectron`, which the app's own program
 * calls and build.ts bundles to `resources/app/main.cjs`. Hosts the shared
 * desktop lifecycle core (`core.ts`) in-process, renders the app's pages in
 * native `BrowserWindow`s while keeping `127.0.0.1:47123` open for
 * browser/Tailscale access, manages the system tray, native menus, the
 * hand-off of the app's own protocols (app.ts `protocols`), single-instance
 * locking, and `--login`/`--quit`/`--uninstall`. It is the system's handler
 * of the app's links (`<id>:`, its scheme the brand's id): on Windows and
 * macOS registered here, on Linux by the desktop entry (login.ts
 * `addToMenu`), on macOS also in the bundle (build.ts). A link comes in the
 * arguments of a start (or of a second one, which hands it to this), after
 * `--`, or on macOS as `open-url`, and goes as it came to the app's home
 * (app.ts `home`), whose server alone reads it.
 */

const product = brand().name;
const home = homeFolder();
const paths = runtimePaths(home);
const { log, logFile } = createLogger(home);
const argv = process.argv.slice(1);
/**
 * A start's own switches: those before `--`, after which every registration
 * puts the link, so no word of a link (a quote in it breaking Windows' `"%1"`)
 * is taken for `--uninstall` or `--quit`.
 */
const switchesOf = (args: readonly string[]) => (args.includes("--") ? args.slice(0, args.indexOf("--")) : args);
const atLogin = switchesOf(argv).includes("--login");
/** The app link in `args`, where one is. */
const linkIn = (args: readonly string[]) => args.map(appLinkOf).find(Boolean);

function resolveExecutable(): string {
  const raw = app.getPath("exe") || process.execPath;
  let resolved = raw;
  try {
    resolved = NodeFS.realpathSync(raw);
  } catch {
    // Keep raw path when realpath fails.
  }
  // On Linux, the Electron binary `<id>-bin` runs behind the `<id>` wrapper; point autostart, menu entries, and relaunch at the wrapper.
  if (process.platform === "linux") {
    const id = brand().id;
    if (NodePath.basename(resolved) === `${id}-bin`) {
      const wrapper = NodePath.join(NodePath.dirname(resolved), id);
      if (NodeFS.existsSync(wrapper)) return wrapper;
    }
  }
  return resolved;
}

const executable = resolveExecutable();
const resourcesDir = process.resourcesPath ?? NodePath.resolve(__dirname, "..");
const iconsDir = NodePath.join(__dirname, "icons");
const control = controlAddress(home);

/**
 * The app bar is the window's title bar, which the app's page draws: the
 * system's is hidden, and with it Windows' menu row, whose shortcuts still
 * work. Windows' buttons are drawn over the bar's right end in the shell's
 * colors (its progress page's, front.ts), 55 px tall so a page's bar of 56
 * px has its bottom line run on under them; the Mac's lights sit 16 px in,
 * centered on it.
 */
const titleBar: BrowserWindowConstructorOptions =
  process.platform === "darwin"
    ? { titleBarStyle: "hidden", titleBarOverlay: true, trafficLightPosition: { x: 16, y: 20 } }
    : { titleBarStyle: "hidden", titleBarOverlay: { color: "#121418", symbolColor: "#a3a5ab", height: 55 } };

/** The Electron main process of the app, which tells the shell of itself (`given`, app.ts). @public by its path, from release.ts `programs` */
export function startElectron(given: ShellApp = {}): void {
  const own = shellOf(given);
  // Move off the Windows install folder immediately so Start Menu shortcuts (whose cwd is the install dir)
  // never leave Electron or its children holding a directory handle that blocks future shell swaps with EBUSY.
  if (process.platform === "win32") {
    try {
      process.chdir(NodePath.dirname(NodePath.dirname(executable)));
    } catch {
      // Keep existing cwd when parent is inaccessible.
    }
  }

  // Clean up `.old` leftovers and stale `.shell-pending-*` / `.shell-stage-*` directories from prior updates.
  pruneStaleShellDirs(executable, process.platform);

  if (switchesOf(argv).includes("--quit")) {
    void sendControlQuit(control).finally(() => app.exit(0));
  } else if (switchesOf(argv).includes("--uninstall")) {
    void runUninstall({ home, control, executable, resourcesDir })
      .then((result) => console.log(uninstalled(result, own)))
      .finally(() => app.exit(0));
  } else {
    bootElectron(own);
  }
}

function bootElectron(own: Shell) {
  app.setName(product);
  if (process.platform === "win32") app.setAppUserModelId(appId());
  // Scope Electron's profile and single-instance lock to `<home>/userdata/electron`.
  app.setPath("userData", NodePath.join(paths.userData, "electron"));

  let controller: DesktopController | undefined;
  /** A link that came before the controller did, for it to open once there. */
  let linked = linkIn(argv);
  const openLinked = (link: string) => (controller ? controller.openLink(link) : (linked = link));
  // macOS hands a link to the app it is running or starting here, from before it is ready.
  app.on("open-url", (event, url) => {
    event.preventDefault();
    const link = appLinkOf(url);
    if (link) openLinked(link);
  });

  // A second start with a link leaves it to `second-instance` below, so the window opens on the link alone.
  if (!app.requestSingleInstanceLock()) {
    void (atLogin || linked ? Promise.resolve(false) : sendControlOpen(control)).finally(() => app.exit(0));
    return;
  }

  const windowFile = NodePath.join(paths.userData, "window.json");
  const windows = new Set<BrowserWindow>();
  let frontOrigin: string | undefined;
  let tray: Tray | undefined;
  let quitting = false;
  let coreStopped = false;

  const trayState: {
    tooltip: string;
    login: boolean;
    open: string;
    runs?: DesktopState["runs"];
  } = {
    tooltip: product,
    login: false,
    open: "",
  };

  function windowIconPath(): string | undefined {
    const file = process.platform === "win32" ? "icon.ico" : process.platform === "linux" ? "icon.png" : undefined;
    if (!file) return undefined;
    const full = NodePath.join(iconsDir, file);
    return NodeFS.existsSync(full) ? full : undefined;
  }

  function createWindow(url: string, offsetFromFocused = false): BrowserWindow {
    const displays = screen.getAllDisplays().map((d) => d.workArea);
    const saved = loadWindowState(windowFile, displays);
    let x = saved.x;
    let y = saved.y;
    let maximize = Boolean(saved.maximized && !offsetFromFocused);

    if (offsetFromFocused) {
      const focused = BrowserWindow.getFocusedWindow() ?? [...windows].at(-1);
      if (focused && !focused.isDestroyed()) {
        const b = focused.getNormalBounds();
        x = b.x + 28;
        y = b.y + 28;
        maximize = false;
      }
    }

    const icon = windowIconPath();
    const win = new BrowserWindow({
      width: saved.width,
      height: saved.height,
      ...(x !== undefined && y !== undefined ? { x, y } : {}),
      minWidth: MIN_WINDOW_WIDTH,
      minHeight: MIN_WINDOW_HEIGHT,
      title: product,
      backgroundColor: "#0b0c0e",
      ...titleBar,
      ...(icon ? { icon } : {}),
      show: false,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });

    windows.add(win);

    let shown = false;
    const showNow = () => {
      if (shown || win.isDestroyed()) return;
      shown = true;
      if (maximize) win.maximize();
      win.show();
    };
    win.once("ready-to-show", showNow);
    const showFallback = setTimeout(showNow, 500);

    let saveTimer: ReturnType<typeof setTimeout> | undefined;
    const persistBounds = () => {
      if (win.isDestroyed()) return;
      const maximized = win.isMaximized();
      const b = maximized ? win.getNormalBounds() : win.getBounds();
      const next: WindowState = { x: b.x, y: b.y, width: b.width, height: b.height, ...(maximized ? { maximized: true } : {}) };
      saveWindowState(windowFile, next);
    };
    const scheduleSave = () => {
      clearTimeout(saveTimer);
      saveTimer = setTimeout(persistBounds, 300);
    };
    win.on("resize", scheduleSave);
    win.on("move", scheduleSave);
    win.on("maximize", scheduleSave);
    win.on("unmaximize", scheduleSave);
    win.on("close", () => {
      clearTimeout(saveTimer);
      persistBounds();
    });
    win.on("closed", () => {
      clearTimeout(showFallback);
      clearTimeout(saveTimer);
      windows.delete(win);
    });

    void win.loadURL(url);
    return win;
  }

  // Guard every WebContents (main windows and popups like /inventory) against untrusted navigation and track child windows.
  function guardWebContents(contents: WebContents) {
    const icon = windowIconPath();
    contents.setWindowOpenHandler(({ url: target }) => {
      const kind = classifyNavigation(target, frontOrigin, own.protocols);
      if (kind === "internal") {
        return {
          action: "allow",
          overrideBrowserWindowOptions: {
            minWidth: MIN_WINDOW_WIDTH,
            minHeight: MIN_WINDOW_HEIGHT,
            backgroundColor: "#0b0c0e",
            ...titleBar,
            ...(icon ? { icon } : {}),
            webPreferences: {
              contextIsolation: true,
              nodeIntegration: false,
              sandbox: true,
            },
          },
        };
      }
      if (kind === "external") void shell.openExternal(target).catch((err: unknown) => log(`openExternal: ${String(err)}`));
      return { action: "deny" };
    });

    contents.on("will-navigate", (event, target) => {
      const kind = classifyNavigation(target, frontOrigin, own.protocols);
      if (kind === "internal") return;
      event.preventDefault();
      if (kind === "external") void shell.openExternal(target).catch((err: unknown) => log(`openExternal: ${String(err)}`));
    });

    contents.on("did-create-window", (child) => {
      windows.add(child);
      child.on("closed", () => windows.delete(child));
    });
  }

  app.on("web-contents-created", (_event, contents) => {
    guardWebContents(contents);
  });

  function primaryWindow(): BrowserWindow | undefined {
    const focused = BrowserWindow.getFocusedWindow();
    if (focused && !focused.isDestroyed()) return focused;
    for (const win of [...windows].reverse()) {
      if (!win.isDestroyed()) return win;
    }
    return undefined;
  }

  function focusExistingWindow(): boolean {
    const win = primaryWindow();
    if (!win) return false;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    return true;
  }

  function openOrFocusWindow(url: string, options?: { readonly navigate?: boolean }) {
    const existing = primaryWindow();
    if (existing) {
      const current = existing.webContents.getURL();
      const onOrigin = Boolean(frontOrigin && current.startsWith(frontOrigin));
      if (options?.navigate || !onOrigin) void existing.loadURL(url);
      if (existing.isMinimized()) existing.restore();
      existing.show();
      existing.focus();
      return;
    }
    createWindow(url, false);
  }

  function openNewWindow() {
    const target = controller?.origin() ?? frontOrigin;
    if (target) createWindow(`${target}/`, true);
    else controller?.open();
  }

  function installAppMenu() {
    const isMac = process.platform === "darwin";
    const template: MenuItemConstructorOptions[] = [
      ...(isMac
        ? [
            {
              label: product,
              submenu: [
                { label: `About ${product}`, click: () => controller?.about() },
                { type: "separator" as const },
                { role: "services" as const },
                { type: "separator" as const },
                { role: "hide" as const },
                { role: "hideOthers" as const },
                { role: "unhide" as const },
                { type: "separator" as const },
                { label: `Quit ${product}`, accelerator: "CmdOrCtrl+Q", click: () => void controller?.quit() },
              ],
            },
          ]
        : []),
      {
        label: "File",
        submenu: [
          { label: "New Window", accelerator: "CmdOrCtrl+N", click: openNewWindow },
          { label: "Open in Browser", accelerator: "CmdOrCtrl+Shift+O", click: () => controller?.openInBrowser() },
          { type: "separator" },
          { role: "close" },
          ...(isMac ? [] : [{ type: "separator" as const }, { label: `Quit ${product}`, accelerator: "CmdOrCtrl+Q", click: () => void controller?.quit() }]),
        ],
      },
      {
        label: "Edit",
        submenu: [
          { role: "undo" },
          { role: "redo" },
          { type: "separator" },
          { role: "cut" },
          { role: "copy" },
          { role: "paste" },
          { role: "selectAll" },
        ],
      },
      {
        label: "View",
        submenu: [
          { role: "reload" },
          { role: "forceReload" },
          { role: "toggleDevTools" },
          { type: "separator" },
          { role: "resetZoom" },
          { role: "zoomIn" },
          { role: "zoomOut" },
          { type: "separator" },
          { role: "togglefullscreen" },
        ],
      },
      {
        label: "Window",
        submenu: [{ role: "minimize" }, { role: "zoom" }, ...(isMac ? [{ type: "separator" as const }, { role: "front" as const }] : [{ role: "close" as const }])],
      },
      {
        label: "Help",
        submenu: [
          { label: "Open in Browser", click: () => controller?.openInBrowser() },
          ...(isMac ? [] : [{ type: "separator" as const }, { label: `About ${product}`, click: () => controller?.about() }]),
        ],
      },
    ];
    Menu.setApplicationMenu(Menu.buildFromTemplate(template));
  }

  function refreshTrayMenu() {
    if (!tray || tray.isDestroyed()) return;
    tray.setToolTip(trayState.tooltip);
    const items: MenuItemConstructorOptions[] = [
      { label: trayState.open || `Open ${product}`, click: () => controller?.open() },
      { label: "Open in Browser", click: () => controller?.openInBrowser() },
      { label: "Start at login", type: "checkbox", checked: trayState.login, click: () => controller?.setLogin(!trayState.login) },
    ];
    if (trayState.runs && trayState.runs.places.length > 1) {
      items.push({
        label: "Run on",
        submenu: trayState.runs.places.map((place) => ({
          label: place.title,
          type: "radio" as const,
          checked: place.id === trayState.runs?.on,
          click: () => controller?.runOn(place.id),
        })),
      });
    }
    items.push(
      { type: "separator" },
      { label: `About ${product}`, click: () => controller?.about() },
      { label: `Quit ${product}`, click: () => void controller?.quit() },
    );
    tray.setContextMenu(Menu.buildFromTemplate(items));
  }

  function createTray() {
    try {
      const iconFile = process.platform === "darwin" ? "template.png" : process.platform === "win32" ? "icon.ico" : "icon.png";
      const iconPath = NodePath.join(iconsDir, iconFile);
      const image = NodeFS.existsSync(iconPath) ? nativeImage.createFromPath(iconPath) : nativeImage.createEmpty();
      if (process.platform === "darwin") image.setTemplateImage(true);
      tray = new Tray(image);
      if (process.platform !== "darwin") {
        tray.on("click", () => controller?.open());
      }
      refreshTrayMenu();
    } catch (error) {
      log(`tray unavailable: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // Electron alone sets a shortcut's app ID, so the app writes its own, drops duplicate shortcuts like `Electron.lnk`, and nudges Explorer when the shortcut changes.
  function keepStartMenuShortcut() {
    const wanted = startMenuShortcut({ platform: process.platform, program: executable, env: process.env });
    if (!wanted) return;
    const removed = pruneStaleStartMenuShortcuts(wanted, readShortcut);
    for (const stale of removed) log(`removed stale Start Menu shortcut: ${stale}`);
    const found = readShortcut(wanted.path);
    const same = Boolean(found && Object.entries(wanted.shortcut).every(([key, value]) => found[key] === value));
    if (!same && !shell.writeShortcutLink(wanted.path, wanted.shortcut)) log(`Start Menu shortcut not written: ${wanted.path}`);
    if (removed.length > 0 || !same) refreshWindowsShell(process.platform, process.env);
  }

  function readShortcut(path: string): Record<string, unknown> | undefined {
    try {
      return { ...shell.readShortcutLink(path) };
    } catch {
      return undefined;
    }
  }

  app.on("second-instance", (_event, secondArgv) => {
    const link = linkIn(secondArgv);
    if (link) openLinked(link);
    else if (!switchesOf(secondArgv).includes("--login")) controller?.open();
  });

  app.on("activate", () => {
    controller?.open();
  });

  // Closing the last window leaves the local server and the tray running in the background.
  app.on("window-all-closed", () => {});

  app.on("before-quit", (event) => {
    if (coreStopped || !controller) return;
    event.preventDefault();
    if (quitting) return;
    quitting = true;
    // Safety net so a hung runtime never blocks OS logout or Cmd+Q indefinitely.
    setTimeout(() => app.exit(0), 25_000).unref();
    void controller.quit();
  });

  process.on("SIGTERM", () => void controller?.quit());
  process.on("SIGINT", () => void controller?.quit());
  process.on("uncaughtException", (error) => log(`uncaught: ${error.stack ?? error.message}`));

  void app.whenReady().then(async () => {
    installAppMenu();
    createTray();
    keepStartMenuShortcut();
    // Linux's handler is its desktop entry; an unpackaged Electron would register itself without the app.
    if (app.isPackaged && process.platform !== "linux") app.setAsDefaultProtocolClient(brand().id, executable, ["--"]);
    const link = linked;
    linked = undefined;
    controller = await startDesktop({
      home,
      control,
      executable,
      resourcesDir,
      atLogin,
      immediateWindow: true,
      ...(link ? { openLink: link } : {}),
      app: own,
      log,
      logFile,
      ui: {
        openWindow: (url, opts) => openOrFocusWindow(url, opts),
        focusExistingWindow,
        openBrowser: (url) => void shell.openExternal(url).catch((err: unknown) => log(`openExternal: ${String(err)}`)),
        onFrontReady: (origin) => {
          frontOrigin = origin;
        },
        onState: (patch) => {
          if (patch.tooltip !== undefined) trayState.tooltip = patch.tooltip;
          if (patch.login !== undefined) trayState.login = patch.login;
          if (patch.open !== undefined) trayState.open = patch.open;
          if (patch.runs !== undefined) trayState.runs = patch.runs;
          refreshTrayMenu();
        },
        onNotify: (title, body) => {
          if (Notification.isSupported()) new Notification({ title, body }).show();
        },
        onOther: () => {
          coreStopped = true;
          app.exit(0);
        },
        onQuit: () => {
          coreStopped = true;
          quitting = true;
          if (tray && !tray.isDestroyed()) tray.destroy();
          for (const win of windows) {
            if (!win.isDestroyed()) win.destroy();
          }
          app.exit(0);
        },
      },
    });
    if (linked) controller?.openLink(linked);
  });
}
