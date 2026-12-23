import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";

import { type ShellApp, shellOf } from "./app.ts";
import { backend } from "./backend.ts";
import { brand } from "@platform/shared/built.ts";
import { controlAddress, createLogger, openExternalBrowser, runUninstall, sendControlQuit, startDesktop, uninstalled } from "./core.ts";
import { homeFolder } from "./home.ts";

/**
 * CLI / headless / WSL-backend program, `runLauncher`, which the app's own
 * program calls and build.ts bundles to `resources/launcher.cjs`:
 *
 *   launcher.cjs --backend                # WSL Linux server sidecar (`wsl.ts`)
 *   launcher.cjs --headless               # The server and its address alone, as an agent's tool starts them (core.ts `headless`)
 *   launcher.cjs --quit [--control <p>]   # Stop a running desktop instance cleanly
 *   launcher.cjs --uninstall              # Stop app, remove login/menu entries and install dir
 *   launcher.cjs [--control <p>] [--tray <exe>] [--login]  # Stdio JSON protocol (tests & headless scripts)
 */

const say = (what: Record<string, unknown>) => process.stdout.write(`${JSON.stringify(what)}\n`);

/** The launcher of the app, which tells the shell of itself (`given`, app.ts), on the command line it was started with, or on `args`. @public by its path, from release.ts `programs` */
export async function runLauncher(given: ShellApp = {}, args: readonly string[] = process.argv.slice(2)): Promise<void> {
  const own = shellOf(given);
  const argument = (name: string) => {
    const at = args.indexOf(name);
    return at >= 0 ? args[at + 1] : undefined;
  };
  const home = homeFolder();
  const { log, logFile } = createLogger(home);
  const script = process.argv[1] ?? "";
  const resourcesDir = NodePath.dirname(script);
  const tray = argument("--tray") ?? process.execPath;
  const control = argument("--control");

  if (args[0] === "--backend") {
    await backend({ log, serverEnv: own.serverEnv });
    return;
  }

  if (args.includes("--quit")) {
    const addr = control ?? controlAddress(home);
    await sendControlQuit(addr);
    process.exit(0);
  }

  if (args.includes("--uninstall")) {
    console.log(uninstalled(await runUninstall({ home, control, executable: tray, resourcesDir }), own));
    process.exit(0);
  }

  const trayPidRaw = Number(argument("--tray-pid"));
  const trayPid = Number.isInteger(trayPidRaw) && trayPidRaw > 0 ? trayPidRaw : undefined;
  const atLogin = args.includes("--login");
  const headless = args.includes("--headless");

  process.on("uncaughtException", (error) => log(`uncaught: ${error.stack ?? error.message}`));

  const controller = await startDesktop({
    home,
    control: control ?? (headless ? controlAddress(home) : undefined),
    executable: tray,
    resourcesDir,
    waitPids: [process.pid, ...(trayPid ? [trayPid] : [])],
    atLogin,
    headless,
    app: own,
    log,
    logFile,
    ui: {
      openWindow: (url) => openExternalBrowser(url, log),
      openBrowser: (url) => openExternalBrowser(url, log),
      onState: (patch) => {
        if (!headless) say(patch as Record<string, unknown>);
      },
      onNotify: (title, body) => {
        if (headless) log(`notice: ${title} — ${body}`);
        else say({ notify: { title, body } });
      },
      onOther: () => {
        if (!headless) say({ other: true });
        process.exit(0);
      },
      onFrontReady: (origin) => {
        if (headless) console.log(`${brand().name} listening at ${origin}`);
      },
      onQuit: () => {
        if (!headless) say({ quit: true });
        process.exit(0);
      },
    },
  });

  if (!controller) return;

  if (!headless) {
    NodeReadline.createInterface({ input: process.stdin })
      .on("line", (line) => controller.command(line.trim()))
      .on("close", () => void controller.quit());
  }
  process.on("SIGTERM", () => void controller.quit());
  process.on("SIGINT", () => void controller.quit());
}
