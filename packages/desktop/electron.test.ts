import { spawnSync } from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it, onTestFinished, vi } from "vitest";

import { brand } from "@platform/shared/built.ts";
import { controlAddress, runUninstall } from "./core.ts";
import { electronShellHashFor, readElectronPin, renderLinuxWrapper, type ShellSource } from "./electronPin.ts";
import { addToMenu, pruneStaleStartMenuShortcuts, setStartAtLogin, startMenuShortcut, startsAtLogin, syncUninstallEntry } from "./login.ts";
import { SYSTEMS } from "./manifest.ts";
import { MIN_WINDOW_HEIGHT, MIN_WINDOW_WIDTH, classifyNavigation, loadWindowState, saveWindowState } from "./window.ts";

/** An app's shell source in a scratch checkout: its brand and drawings, its license, and what it tells the shell of itself, which imports a module of the app's. */
function shellSource(): ShellSource {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "desktop-shell-hash-"));
  onTestFinished(() => NodeFS.rmSync(root, { recursive: true, force: true }));
  const files = {
    LICENSE: "GNU AFFERO GENERAL PUBLIC LICENSE\n",
    "app/brand.json": JSON.stringify({ name: "Demo", id: "demoapp", logo: "logo.svg", icon: "icon.svg" }),
    "app/logo.svg": '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M0 0h24v24H0z"/></svg>',
    "app/icon.svg": '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="12"/></svg>',
    "app/words.ts": 'export const words = "hello";\n',
    "app/mirrored.ts": "export const paths = [];\n",
    "app/shell.ts": 'import { words } from "./words.ts";\nexport const SHELL = { things: words };\n',
  };
  for (const [rel, text] of Object.entries(files)) {
    NodeFS.mkdirSync(NodePath.dirname(NodePath.join(root, rel)), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(root, rel), text);
  }
  return { root, app: "app", shell: "app/shell.ts", license: "LICENSE", copyright: "Copyright (C) 2026 Demo", mac: { category: "public.app-category.utilities" }, madeWith: ["app/mirrored.ts"] };
}

describe("electron pin and shell hash", () => {
  it("pins verified Electron release archives for every supported system and produces deterministic per-system shell hashes", async () => {
    const source = shellSource();
    const hashes = new Set<string>();
    for (const system of SYSTEMS) {
      const pin = readElectronPin(system);
      expect(pin.version).toMatch(/^\d+\.\d+\.\d+$/);
      expect(pin.file).toBe(`electron-v${pin.version}-${system}.zip`);
      expect(pin.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(pin.url).toBe(`https://github.com/electron/electron/releases/download/v${pin.version}/${pin.file}`);

      const first = await electronShellHashFor(system, source);
      const second = await electronShellHashFor(system, source);
      expect(first).toMatch(/^[0-9a-f]{12}$/);
      expect(first).toBe(second);
      hashes.add(first);
    }
    expect(hashes.size).toBe(SYSTEMS.length);
  });

  it("hashes every file the app's programs import, what it is made with beside them, its brand and what the Mac is told, and refuses a drawing that is not there", async () => {
    const source = shellSource();
    const seen = new Set([await electronShellHashFor("linux-x64", source)]);
    const changed = (hash: string) => {
      expect(seen.has(hash)).toBe(false);
      seen.add(hash);
    };
    NodeFS.appendFileSync(NodePath.join(source.root, "app", "words.ts"), "\n");
    changed(await electronShellHashFor("linux-x64", source));
    NodeFS.appendFileSync(NodePath.join(source.root, "app", "mirrored.ts"), "\n");
    changed(await electronShellHashFor("linux-x64", source));
    NodeFS.writeFileSync(NodePath.join(source.root, "app", "brand.json"), JSON.stringify({ name: "Demo Two", id: "demoapp", logo: "logo.svg", icon: "icon.svg" }));
    changed(await electronShellHashFor("linux-x64", source));
    changed(await electronShellHashFor("linux-x64", { ...source, copyright: "Copyright (C) 2026 Demo Two" }));
    changed(await electronShellHashFor("linux-x64", { ...source, mac: { ...source.mac, microphone: "Demo listens while you speak to it." } }));
    NodeFS.rmSync(NodePath.join(source.root, "app", "logo.svg"));
    await expect(electronShellHashFor("linux-x64", source)).rejects.toThrow(/logo\.svg/);
  });
});

describe("electron window state and navigation policy", () => {
  it("remembers window bounds, clamps minimums, and drops off-screen positions after display changes", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "desktop-win-"));
    onTestFinished(() => NodeFS.rmSync(dir, { recursive: true, force: true }));
    const file = NodePath.join(dir, "window.json");
    const primary = [{ x: 0, y: 0, width: 1920, height: 1080 }];

    expect(loadWindowState(file, primary)).toEqual({ width: 1280, height: 840 });

    saveWindowState(file, { x: 120, y: 80, width: 1400, height: 900, maximized: true });
    expect(loadWindowState(file, primary)).toEqual({ x: 120, y: 80, width: 1400, height: 900, maximized: true });

    // Clamps undersized bounds to minimum dimensions.
    saveWindowState(file, { x: 40, y: 40, width: 200, height: 150 });
    expect(loadWindowState(file, primary)).toEqual({ x: 40, y: 40, width: MIN_WINDOW_WIDTH, height: MIN_WINDOW_HEIGHT });

    // Window previously on an unplugged secondary monitor drops x/y so OS re-centers it on primary.
    saveWindowState(file, { x: 2500, y: 100, width: 1280, height: 840 });
    expect(loadWindowState(file, primary)).toEqual({ width: 1280, height: 840 });
  });

  it("allows same-origin app URLs internally, hands external links and the app's own protocols to the OS, and blocks unsafe schemes", () => {
    const origin = "http://127.0.0.1:47123";
    const own = ["viewer", "viewer-open"];
    expect(classifyNavigation("http://127.0.0.1:47123/?session=abc", origin)).toBe("internal");
    expect(classifyNavigation("http://localhost:47123/api/session/1/files/drawing.pdf", origin)).toBe("internal");
    expect(classifyNavigation("https://example.com/docs", origin)).toBe("external");
    expect(classifyNavigation("http://127.0.0.1:9999/other", origin)).toBe("external");
    expect(classifyNavigation("mailto:support@example.com", origin)).toBe("external");
    expect(classifyNavigation("viewer://open?file=http%3A%2F%2F127.0.0.1%3A47123%2Fmade.bin", origin, own)).toBe("external");
    expect(classifyNavigation("viewer-open://http%3A%2F%2F127.0.0.1%3A47123%2Fmade.bin", origin, own)).toBe("external");
    expect(classifyNavigation("viewer://open?file=made.bin", origin)).toBe("ignore");
    expect(classifyNavigation("file:///etc/passwd", origin, own)).toBe("ignore");
    expect(classifyNavigation("javascript:alert(1)", origin)).toBe("ignore");
    expect(classifyNavigation("not-a-url", origin)).toBe("ignore");
  });
});

describe("Windows Start Menu shortcut", () => {
  it("points at the exe, takes its icon and carries the app's own ID, which ties the taskbar button to it", () => {
    const { id, name } = brand();
    const program = `C:\\Users\\alice\\AppData\\Local\\${id}\\${name}.exe`;
    const found = startMenuShortcut({ platform: "win32", program, env: { APPDATA: "C:\\Users\\alice\\AppData\\Roaming" } });
    expect(found?.path).toBe(NodePath.join("C:\\Users\\alice\\AppData\\Roaming", "Microsoft", "Windows", "Start Menu", "Programs", `${name}.lnk`));
    expect(found?.shortcut).toEqual({ target: program, cwd: `C:\\Users\\alice\\AppData\\Local\\${id}`, icon: program, iconIndex: 0, appUserModelId: `com.${id}.app` });
    expect(startMenuShortcut({ platform: "win32", program, env: {} })).toBeUndefined();
    expect(startMenuShortcut({ platform: "darwin", program, env: { APPDATA: "C:\\Users\\alice\\AppData\\Roaming" } })).toBeUndefined();
  });

  it("prunes stale duplicate shortcuts like Electron.lnk pointing at the same exe or app ID while keeping unrelated apps", () => {
    const appData = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "desktop-startmenu-"));
    onTestFinished(() => NodeFS.rmSync(appData, { recursive: true, force: true }));
    const { id, name } = brand();
    const program = `C:\\Users\\alice\\AppData\\Local\\${id}\\${name}.exe`;
    const wanted = startMenuShortcut({ platform: "win32", program, env: { APPDATA: appData } })!;
    const programsDir = NodePath.dirname(wanted.path);
    NodeFS.mkdirSync(programsDir, { recursive: true });
    const electronLnk = NodePath.join(programsDir, "Electron.lnk");
    const otherAppLnk = NodePath.join(programsDir, "Other.lnk");
    NodeFS.writeFileSync(wanted.path, "keep");
    NodeFS.writeFileSync(electronLnk, "stale");
    NodeFS.writeFileSync(otherAppLnk, "other");

    const links: Record<string, Record<string, unknown>> = {
      [electronLnk]: { target: program.toLowerCase(), appUserModelId: wanted.shortcut.appUserModelId },
      [otherAppLnk]: { target: "C:\\Program Files\\Other\\other.exe", appUserModelId: "com.other.app" },
    };
    const removed = pruneStaleStartMenuShortcuts(wanted, (p) => links[p]);
    expect(removed).toEqual([electronLnk]);
    expect(NodeFS.existsSync(electronLnk)).toBe(false);
    expect(NodeFS.existsSync(wanted.path)).toBe(true);
    expect(NodeFS.existsSync(otherAppLnk)).toBe(true);
  });

  it("syncs Windows Uninstall DisplayVersion/DisplayIcon and clears stale MuiCache entries", () => {
    const { id, name } = brand();
    const program = `C:\\Users\\alice\\AppData\\Local\\${id}\\${name}.exe`;
    const calls: Array<{ command: string; args: readonly string[] }> = [];
    syncUninstallEntry({
      platform: "win32",
      program,
      version: "0.1.8",
      run: (command, args) => {
        calls.push({ command, args });
        return true;
      },
    });
    expect(calls).toContainEqual({
      command: "reg",
      args: ["add", `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${id}`, "/v", "DisplayVersion", "/t", "REG_SZ", "/d", "0.1.8", "/f"],
    });
    expect(calls).toContainEqual({
      command: "reg",
      args: ["add", `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${id}`, "/v", "DisplayIcon", "/t", "REG_SZ", "/d", `${program},0`, "/f"],
    });
    expect(calls).toContainEqual({
      command: "reg",
      args: ["delete", "HKCU\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\Shell\\MuiCache", "/v", `${program}.FriendlyAppName`, "/f"],
    });

    const macCalls: string[] = [];
    syncUninstallEntry({ platform: "darwin", program: `/Applications/${name}.app`, version: "0.1.8", run: (c) => (macCalls.push(c), true) });
    expect(macCalls).toEqual([]);
  });
});

describe("clean uninstall flow", () => {
  it.skipIf(process.platform === "win32")("stops a running instance over control socket, removes login and Linux desktop entries, deletes a standard install folder, and preserves user data", async () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "desktop-uninstall-"));
    onTestFinished(() => NodeFS.rmSync(root, { recursive: true, force: true }));
    const { id } = brand();
    const userHome = NodePath.join(root, "user");
    const appHome = NodePath.join(root, "app-home");
    const xdgConfig = NodePath.join(root, "xdg-config");
    const xdgData = NodePath.join(root, "xdg-data");
    const env = { HOME: userHome, XDG_CONFIG_HOME: xdgConfig, XDG_DATA_HOME: xdgData };

    // Simulate standard Linux install directory with shell.json and icon.
    const installDir = NodePath.join(xdgData, id);
    const resourcesDir = NodePath.join(installDir, "resources");
    NodeFS.mkdirSync(resourcesDir, { recursive: true });
    const exe = NodePath.join(installDir, id);
    NodeFS.writeFileSync(exe, "#!/bin/sh\n", { mode: 0o755 });
    NodeFS.writeFileSync(NodePath.join(resourcesDir, "shell.json"), JSON.stringify({ version: "0.0.15", system: "linux-x64", hash: "1234567890ab" }));
    NodeFS.writeFileSync(NodePath.join(resourcesDir, "icon.png"), "icon-bytes");
    NodeFS.mkdirSync(NodePath.join(userHome, ".local", "bin"), { recursive: true });
    const binLink = NodePath.join(userHome, ".local", "bin", id);
    NodeFS.symlinkSync(exe, binLink);

    // Seed user documents inside appHome to prove uninstall keeps user data intact.
    const docFile = NodePath.join(appHome, "documents", "notes.txt");
    NodeFS.mkdirSync(NodePath.dirname(docFile), { recursive: true });
    NodeFS.writeFileSync(docFile, "a note of the person's\n");

    setStartAtLogin({ platform: "linux", program: exe, env }, true);
    const ran: Array<[string, readonly string[]]> = [];
    const run = (command: string, args: readonly string[]) => (ran.push([command, args]), true);
    addToMenu({ platform: "linux", program: exe, env, run, categories: ["Graphics", "Engineering"] });
    expect(startsAtLogin({ platform: "linux", program: exe, env })).toBe(true);
    const entry = NodeFS.readFileSync(NodePath.join(xdgData, "applications", `com.${id}.app.desktop`), "utf8");
    expect(entry).toContain(`Exec="${exe}" -- %u\n`);
    expect(entry).toContain("Categories=Graphics;Engineering;\n");
    expect(entry).toContain(`MimeType=x-scheme-handler/${id};\n`);
    // The app's links go to it: its entry is their default handler, set where the entry was written anew.
    expect(ran).toEqual([
      ["xdg-mime", ["default", `com.${id}.app.desktop`, `x-scheme-handler/${id}`]],
      ["update-desktop-database", [NodePath.join(xdgData, "applications")]],
    ]);
    addToMenu({ platform: "linux", program: exe, env, run, categories: ["Graphics", "Engineering"] });
    expect(ran).toHaveLength(2);
    expect(NodeFS.existsSync(NodePath.join(xdgData, "icons", "hicolor", "512x512", "apps", `${id}.png`))).toBe(true);

    // Stand-in control socket server listening for `--uninstall`'s quit command.
    const control = NodePath.join(root, "tray.sock");
    let gotQuit = false;
    const server = NodeNet.createServer((socket) => {
      socket.on("data", (chunk) => {
        if (chunk.toString("utf8").includes("quit")) {
          gotQuit = true;
          socket.end();
          server.close();
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(control, resolve));
    onTestFinished(() => void server.close());

    const result = await runUninstall({ home: appHome, control, executable: exe, resourcesDir, platform: "linux", env });
    expect(gotQuit).toBe(true);
    expect(result.stoppedRunning).toBe(true);
    expect(result.removedInstallDir).toBe(installDir);
    expect(result.homeKept).toBe(appHome);
    expect(startsAtLogin({ platform: "linux", program: exe, env })).toBe(false);
    expect(NodeFS.existsSync(NodePath.join(xdgData, "applications", `com.${id}.app.desktop`))).toBe(false);
    expect(NodeFS.existsSync(NodePath.join(xdgData, "icons", "hicolor", "512x512", "apps", `${id}.png`))).toBe(false);
    expect(NodeFS.existsSync(binLink)).toBe(false);
    expect(NodeFS.existsSync(installDir)).toBe(false);
    expect(NodeFS.readFileSync(docFile, "utf8")).toBe("a note of the person's\n");
  });

  it("removes Windows Run + Uninstall registry entries, the app's links and Start Menu shortcut on Windows uninstall", async () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "desktop-win-uninstall-"));
    onTestFinished(() => NodeFS.rmSync(root, { recursive: true, force: true }));
    const { id, name } = brand();
    const appData = NodePath.join(root, "AppData");
    const startMenu = NodePath.join(appData, "Microsoft", "Windows", "Start Menu", "Programs");
    NodeFS.mkdirSync(startMenu, { recursive: true });
    const shortcut = NodePath.join(startMenu, `${name}.lnk`);
    NodeFS.writeFileSync(shortcut, "lnk");

    const regCalls: Array<readonly string[]> = [];
    const result = await runUninstall({
      home: NodePath.join(root, "home"),
      control: NodePath.join(root, "missing.sock"),
      executable: `C:\\Other\\${name}.exe`,
      resourcesDir: NodePath.join(root, "no-shell-json"),
      platform: "win32",
      env: { APPDATA: appData },
      run: (cmd, args) => {
        if (cmd === "reg") regCalls.push(args);
        return true;
      },
    });
    expect(result.stoppedRunning).toBe(false);
    expect(result.removedInstallDir).toBeUndefined();
    expect(NodeFS.existsSync(shortcut)).toBe(false);
    expect(regCalls).toContainEqual(["delete", `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${id}`, "/f"]);
    expect(regCalls).toContainEqual(["delete", `HKCU\\Software\\Classes\\${id}`, "/f"]);
    expect(controlAddress("C:\\Users\\alice\\.app", "win32")).toMatch(new RegExp(`^\\\\\\\\\\.\\\\pipe\\\\${id}-[0-9a-f]{16}$`));
  });
});

describe("Linux AppArmor --no-sandbox POSIX sh wrapper", () => {
  it("renders valid POSIX sh referencing the AppArmor userns sysctl and sibling binary", () => {
    const script = renderLinuxWrapper("demoapp");
    expect(script).toContain("/proc/sys/kernel/apparmor_restrict_unprivileged_userns");
    expect(script).toContain("chrome-sandbox");
    expect(script).toContain("--no-sandbox");
    expect(script).toContain("demoapp-bin");
    if (process.platform !== "win32") {
      const check = spawnSync("sh", ["-n"], { input: script, encoding: "utf8" });
      expect(check.status, check.stderr).toBe(0);
    }
  });

  it.skipIf(process.platform === "win32")("passes --no-sandbox when AppArmor restricts userns without root-SUID chrome-sandbox, resolves symlinks, and omits it otherwise", () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "desktop-linux-wrapper-"));
    onTestFinished(() => NodeFS.rmSync(root, { recursive: true, force: true }));

    // Space in install directory proves quoting and symlink resolution hold.
    const installDir = NodePath.join(root, "install dir");
    const binDir = NodePath.join(root, "cli bin");
    NodeFS.mkdirSync(installDir, { recursive: true });
    NodeFS.mkdirSync(binDir, { recursive: true });

    const apparmorFile = NodePath.join(root, "apparmor_restrict_unprivileged_userns");
    const wrapper = NodePath.join(installDir, "demoapp");
    const realBin = NodePath.join(installDir, "demoapp-bin");
    const cliLink = NodePath.join(binDir, "demoapp");
    const sandbox = NodePath.join(installDir, "chrome-sandbox");

    const script = renderLinuxWrapper("demoapp").replace("/proc/sys/kernel/apparmor_restrict_unprivileged_userns", apparmorFile);
    NodeFS.writeFileSync(wrapper, script, { mode: 0o755 });
    NodeFS.writeFileSync(realBin, '#!/bin/sh\nfor a in "$@"; do printf \'%s\\n\' "$a"; done\n', { mode: 0o755 });
    NodeFS.symlinkSync(wrapper, cliLink);

    const run = (target: string, args: string[], extraEnv: Record<string, string | undefined> = {}) => {
      const env = { ...process.env, ...extraEnv };
      delete env.ELECTRON_RUN_AS_NODE;
      if (extraEnv.ELECTRON_RUN_AS_NODE !== undefined) env.ELECTRON_RUN_AS_NODE = extraEnv.ELECTRON_RUN_AS_NODE;
      const res = spawnSync(target, args, { encoding: "utf8", env });
      expect(res.status, res.stderr).toBe(0);
      return res.stdout === "" ? [] : res.stdout.replace(/\n$/, "").split("\n");
    };

    const makeStatStub = (uid: string) => {
      const stubDir = NodeFS.mkdtempSync(NodePath.join(root, "stat-stub-"));
      NodeFS.writeFileSync(NodePath.join(stubDir, "stat"), `#!/bin/sh\nprintf '%s\\n' ${uid}\n`, { mode: 0o755 });
      return `${stubDir}:${process.env.PATH ?? ""}`;
    };

    // Missing AppArmor sysctl (non-Ubuntu kernel): sandbox stays enabled.
    expect(run(wrapper, ["--login"])).toEqual(["--login"]);

    // Unrestricted AppArmor (0): sandbox stays enabled.
    NodeFS.writeFileSync(apparmorFile, "0\n");
    expect(run(wrapper, ["--login", "arg with space"])).toEqual(["--login", "arg with space"]);

    // Restricted AppArmor (1) + missing chrome-sandbox: passes --no-sandbox (direct and via symlink).
    NodeFS.writeFileSync(apparmorFile, "1\n");
    expect(run(wrapper, ["--login"])).toEqual(["--no-sandbox", "--login"]);
    expect(run(cliLink, ["--login"])).toEqual(["--no-sandbox", "--login"]);
    expect(run(cliLink, [])).toEqual(["--no-sandbox"]);

    // POSIX symlink fallback when `readlink` fails: still resolves wrapper dir and passes --no-sandbox.
    const noReadlink = NodeFS.mkdtempSync(NodePath.join(root, "no-readlink-"));
    NodeFS.writeFileSync(NodePath.join(noReadlink, "readlink"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    expect(run(cliLink, ["--login"], { PATH: `${noReadlink}:${process.env.PATH ?? ""}` })).toEqual(["--no-sandbox", "--login"]);

    // Restricted AppArmor (1) + non-SUID chrome-sandbox: passes --no-sandbox.
    NodeFS.writeFileSync(sandbox, "stub", { mode: 0o755 });
    expect(run(wrapper, ["--login"], { PATH: makeStatStub("0") })).toEqual(["--no-sandbox", "--login"]);

    // Restricted AppArmor (1) + SUID chrome-sandbox owned by non-root: still passes --no-sandbox.
    NodeFS.chmodSync(sandbox, 0o4755);
    expect(run(wrapper, ["--login"], { PATH: makeStatStub("1000") })).toEqual(["--no-sandbox", "--login"]);

    // Restricted AppArmor (1) + root-owned SUID chrome-sandbox: keeps Chromium sandbox enabled.
    expect(run(wrapper, ["--login"], { PATH: makeStatStub("0") })).toEqual(["--login"]);

    // ELECTRON_RUN_AS_NODE=1 must never inject --no-sandbox (Node rejects it).
    NodeFS.rmSync(sandbox);
    expect(run(wrapper, ["launcher.cjs", "--quit"], { ELECTRON_RUN_AS_NODE: "1" })).toEqual(["launcher.cjs", "--quit"]);
  });
});

describe("electron main process guards and Linux wrapper executable resolution", () => {
  async function bootMockedElectron(opts: { readonly createLinuxWrapper?: boolean; readonly argv?: readonly string[]; readonly lock?: boolean } = {}) {
    vi.resetModules();
    const argvBefore = process.argv;
    process.argv = [process.argv[0]!, "app", ...(opts.argv ?? [])];
    onTestFinished(() => void (process.argv = argvBefore));
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "desktop-electron-boot-"));
    onTestFinished(() => NodeFS.rmSync(root, { recursive: true, force: true }));
    const idUpper = brand().id.toUpperCase();
    const prevHome = process.env[`${idUpper}_HOME`];
    process.env[`${idUpper}_HOME`] = root;
    onTestFinished(() => {
      if (prevHome === undefined) delete process.env[`${idUpper}_HOME`];
      else process.env[`${idUpper}_HOME`] = prevHome;
      vi.doUnmock("electron");
      vi.doUnmock("./core.ts");
    });

    const openedExternal: string[] = [];
    const appListeners = new Map<string, Array<(...args: unknown[]) => void>>();
    let desktopUi: { onFrontReady?: (origin: string) => void; onQuit?: (updating: boolean) => void } | undefined;
    let startedExecutable: string | undefined;
    let startedLink: string | undefined;
    const asked: string[] = [];
    const registered: unknown[][] = [];
    let exited = false;
    let readyResolve!: () => void;
    const ready = new Promise<void>((r) => (readyResolve = r));
    const installDir = NodePath.join(root, "install");
    NodeFS.mkdirSync(installDir, { recursive: true });
    const wrapperPath = NodePath.join(installDir, brand().id);
    const exePath = opts.createLinuxWrapper ? NodePath.join(installDir, `${brand().id}-bin`) : wrapperPath;
    if (opts.createLinuxWrapper) {
      NodeFS.writeFileSync(wrapperPath, "#!/bin/sh\n", { mode: 0o755 });
      NodeFS.writeFileSync(exePath, "bin", { mode: 0o755 });
    }

    vi.doMock("./core.ts", async () => {
      const actual = await vi.importActual<typeof import("./core.ts")>("./core.ts");
      return {
        ...actual,
        sendControlOpen: async () => (asked.push("control open"), true),
        sendControlQuit: async () => (asked.push("quit"), true),
        runUninstall: async () => (asked.push("uninstall"), { homeKept: root }),
        startDesktop: async (input: { executable: string; openLink?: string; ui: typeof desktopUi }) => {
          startedExecutable = input.executable;
          startedLink = input.openLink;
          desktopUi = input.ui;
          input.ui?.onFrontReady?.("http://127.0.0.1:47123");
          return {
            open: () => void asked.push("open"),
            openLink: (link: string) => void asked.push(`open link ${link}`),
            openInBrowser: () => {},
            about: () => {},
            setLogin: () => {},
            runOn: () => {},
            command: () => {},
            quit: async () => {},
            origin: () => "http://127.0.0.1:47123",
          };
        },
      };
    });

    vi.doMock("electron", () => ({
      app: {
        setName: () => {},
        setAppUserModelId: () => {},
        setPath: () => {},
        getPath: () => exePath,
        isPackaged: true,
        requestSingleInstanceLock: () => opts.lock ?? true,
        setAsDefaultProtocolClient: (...args: unknown[]) => (registered.push(args), true),
        whenReady: () => ready,
        exit: () => void (exited = true),
        on: (event: string, listener: (...args: unknown[]) => void) => {
          appListeners.set(event, [...(appListeners.get(event) ?? []), listener]);
        },
      },
      BrowserWindow: class {
        static getFocusedWindow = () => null;
      },
      Menu: { buildFromTemplate: () => ({}), setApplicationMenu: () => {} },
      Notification: class {
        static isSupported = () => false;
        show() {}
      },
      Tray: class {
        isDestroyed = () => false;
        setToolTip() {}
        setContextMenu() {}
        on() {}
        destroy() {}
      },
      nativeImage: { createFromPath: () => ({ setTemplateImage: () => {} }), createEmpty: () => ({ setTemplateImage: () => {} }) },
      screen: { getAllDisplays: () => [] },
      shell: {
        openExternal: async (url: string) => void openedExternal.push(url),
        readShortcutLink: () => ({}),
        writeShortcutLink: () => true,
      },
    }));

    const { startElectron } = await import("./electron.ts");
    startElectron({});
    readyResolve();
    await new Promise((r) => setTimeout(r, 20));
    const emit = (event: string, ...args: unknown[]) => {
      for (const listener of appListeners.get(event) ?? []) listener(...args);
    };
    return { openedExternal, appListeners, emit, asked, registered, exited: () => exited, desktopUi: () => desktopUi, startedExecutable: () => startedExecutable, startedLink: () => startedLink, wrapperPath };
  }

  it("takes the app's links from a start, a second start and macOS to the Open dialog, hands them on as they came for the server to read, and registers them outside Linux", async () => {
    const id = brand().id;
    const booted = await bootMockedElectron({ argv: ["--", `${id}://p/Cozy234567`] });
    expect(booted.startedLink()).toBe(`${id}://p/Cozy234567`);
    expect(booted.registered).toEqual(process.platform === "linux" ? [] : [[id, booted.startedExecutable(), ["--"]]]);

    booted.emit("second-instance", {}, ["app", "--allow-file-access-from-files", `${id}://p/Warm234567/`], "/");
    booted.emit("second-instance", {}, ["app"], "/");
    booted.emit("second-instance", {}, ["app", "--login"], "/");
    let prevented = false;
    booted.emit("open-url", { preventDefault: () => (prevented = true) }, `${id.toUpperCase()}://p/Mac2345678`);
    expect(prevented).toBe(true);
    booted.emit("open-url", { preventDefault: () => {} }, "https://example.com/p/Web2345678");
    booted.emit("open-url", { preventDefault: () => {} }, `${id}://p/with space`);
    booted.emit("open-url", { preventDefault: () => {} }, `${id}://p/${"a".repeat(2048)}`);
    booted.emit("open-url", { preventDefault: () => {} }, `${id}://p/../../etc`);
    expect(booted.asked).toEqual([`open link ${id}://p/Warm234567/`, "open", `open link ${id.toUpperCase()}://p/Mac2345678`, `open link ${id}://p/../../etc`]);
  });

  it("reads its switches before `--` alone, where every registration puts the link, so a link's words are never one", async () => {
    const id = brand().id;
    // As Windows splits `"<exe>" "--" "%1"` where the link has a quote in it.
    const uninstall = await bootMockedElectron({ argv: ["--", `${id}://p/Cozy234567`, "--uninstall", ""] });
    expect(uninstall.asked).toEqual([]);
    expect(uninstall.startedLink()).toBe(`${id}://p/Cozy234567`);
    const quit = await bootMockedElectron({ argv: ["--", `${id}://p/Cozy234567`, "--quit"] });
    expect(quit.asked).toEqual([]);
    quit.emit("second-instance", {}, ["app", "--allow-file-access-from-files", "--", `${id}://p/Warm234567`, "--login"], "/");
    quit.emit("second-instance", {}, ["app", "--", "--login"], "/");
    expect(quit.asked).toEqual([`open link ${id}://p/Warm234567`, "open"]);
    expect((await bootMockedElectron({ argv: ["--uninstall"] })).asked).toEqual(["uninstall"]);
    expect((await bootMockedElectron({ argv: ["--quit"] })).asked).toEqual(["quit"]);
  });

  it("leaves a second start's link to the first, which the lock tells, and sends nothing over the control socket", async () => {
    const linked = await bootMockedElectron({ argv: [`${brand().id}://p/Warm234567`], lock: false });
    expect(linked.exited()).toBe(true);
    expect(linked.asked).toEqual([]);
    const plain = await bootMockedElectron({ lock: false });
    expect(plain.asked).toEqual(["control open"]);
  });

  it.skipIf(process.platform !== "linux")("resolves <id>-bin back to the sibling <id> wrapper on Linux", async () => {
    const booted = await bootMockedElectron({ createLinuxWrapper: true });
    expect(booted.startedExecutable()).toBe(NodeFS.realpathSync(booted.wrapperPath));
  });

  it("guards popup WebContents via web-contents-created and tracks child windows with minimum bounds", async () => {
    const booted = await bootMockedElectron({});
    const createdHandlers = booted.appListeners.get("web-contents-created") ?? [];
    expect(createdHandlers.length).toBeGreaterThan(0);

    let openHandler: ((details: { url: string }) => unknown) | undefined;
    const wcListeners = new Map<string, Array<(...args: unknown[]) => void>>();
    const popupContents = {
      getURL: () => "http://127.0.0.1:47123/inventory",
      setWindowOpenHandler: (fn: (details: { url: string }) => unknown) => (openHandler = fn),
      on: (event: string, fn: (...args: unknown[]) => void) => {
        wcListeners.set(event, [...(wcListeners.get(event) ?? []), fn]);
        return popupContents;
      },
    };
    for (const h of createdHandlers) h({}, popupContents);

    // Internal popup allows window creation with minimum bounds and sandboxed webPreferences.
    expect(openHandler?.({ url: "http://127.0.0.1:47123/inventory" })).toMatchObject({
      action: "allow",
      overrideBrowserWindowOptions: {
        minWidth: MIN_WINDOW_WIDTH,
        minHeight: MIN_WINDOW_HEIGHT,
        webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
      },
    });
    expect(openHandler?.({ url: "https://example.com/docs" })).toEqual({ action: "deny" });
    expect(booted.openedExternal).toEqual(["https://example.com/docs"]);

    // Popup cannot navigate to untrusted external URL or unsafe scheme.
    const willNav = wcListeners.get("will-navigate") ?? [];
    expect(willNav.length).toBeGreaterThan(0);
    let prevented = false;
    for (const fn of willNav) fn({ preventDefault: () => (prevented = true) }, "https://evil.example/phish");
    expect(prevented).toBe(true);
    expect(booted.openedExternal).toEqual(["https://example.com/docs", "https://evil.example/phish"]);

    prevented = false;
    for (const fn of willNav) fn({ preventDefault: () => (prevented = true) }, "file:///etc/passwd");
    expect(prevented).toBe(true);
    expect(booted.openedExternal).toHaveLength(2);

    prevented = false;
    for (const fn of willNav) fn({ preventDefault: () => (prevented = true) }, "http://127.0.0.1:47123/inventory");
    expect(prevented).toBe(false);

    // Child popup window is tracked and destroyed on quit.
    let destroyed = false;
    const childWin = { isDestroyed: () => destroyed, destroy: () => (destroyed = true), on: () => {} };
    for (const fn of wcListeners.get("did-create-window") ?? []) fn(childWin);
    booted.desktopUi()?.onQuit?.(false);
    expect(destroyed).toBe(true);
  });
});
