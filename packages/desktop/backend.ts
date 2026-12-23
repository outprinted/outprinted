import * as NodeOS from "node:os";
import * as NodeReadline from "node:readline";

import { askWay, controlAddress } from "./core.ts";
import { homeFolder } from "./home.ts";
import { type Runtime, packOf, startRuntime } from "./runtime.ts";
import { loginPath } from "./shellPath.ts";

/**
 * The launcher as the server's side of another launcher (`--backend`):
 * Linux's, in WSL, which Windows's desktop shell starts there where the person
 * chose to run the app in WSL (wsl.ts). What runs here is the server, from
 * the runtime pack of the Linux app of the same version (beside this script),
 * its home WSL's (`~/.<id>`), with WSL's agents on its login shell's PATH and
 * its documents in WSL.
 */

/** The port a server in WSL is first started on: beside the app's address on Windows (front.ts), which WSL's localhost forwarding would collide with. */
const WSL_PORT = 47124;

/** What Windows's launcher says first (wsl.ts). */
export interface BackendStart {
  /** The port to start on in place of WSL's own: 0, any, where the app was named a port of its own (`<ID>_PORT`, the tests'). */
  readonly port?: number;
}

const say = (what: Record<string, unknown>) => process.stdout.write(`${JSON.stringify(what)}\n`);
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export async function backend(input: { readonly log: (line: string) => void; readonly serverEnv: Readonly<Record<string, string>> }) {
  const { log, serverEnv } = input;
  const home = homeFolder();
  let runtime: Runtime | undefined;
  let desktop: unknown = {};
  let quitting = false;
  let start: BackendStart | undefined;

  const quit = async () => {
    if (quitting) return;
    quitting = true;
    log("quitting");
    await runtime?.stop().catch((error: unknown) => log(`stop: ${message(error)}`));
    process.exit(0);
  };
  const startOn = (path: string) =>
    startRuntime({
      home,
      pack: packOf(process.env, process.argv[1] ?? ""),
      path,
      log,
      platform: process.platform,
      port: start!.port ?? WSL_PORT,
      desktop: () => desktop,
      runOn: (on) => say({ runOn: on }),
      reports: (on) => say({ reports: on }),
      telemetry: (asked) => say({ telemetry: asked }),
      serverEnv,
    });

  /** What the runtime and its origin are said as, as they change. */
  let said = "";
  const tell = () => {
    if (!runtime) return;
    const now = JSON.stringify({ status: runtime.status(), setUpBefore: runtime.setUpBefore });
    if (now !== said) process.stdout.write(`${(said = now)}\n`);
  };
  setInterval(tell, 250).unref();

  const begin = async (asked: BackendStart) => {
    start = asked;
    // Started by `wsl --exec`, which runs no shell: the person's own, as their account names it, says the PATH.
    const path = await loginPath({ platform: process.platform, shell: process.env.SHELL || NodeOS.userInfo().shell || undefined, path: process.env.PATH ?? "" });
    // An agent's tool may have started the app here, headless (core.ts), on the same documents.
    if (await askWay(controlAddress(home))) log("a headless start made way");
    if (quitting) return;
    runtime = startOn(path);
    try {
      const origin = await runtime.ready();
      if (quitting) return;
      tell();
      say({ ready: { origin } });
    } catch (error) {
      log(`not started: ${message(error)}`);
    }
  };

  let begun = false;
  const take = (line: string) => {
    const [word, ...rest] = line.split(" ");
    const after = rest.join(" ");
    if (word === "start" && !begun) {
      begun = true;
      void begin(JSON.parse(after) as BackendStart);
    } else if (word === "desktop") {
      desktop = JSON.parse(after);
    } else if (word === "quit") void quit();
  };

  NodeReadline.createInterface({ input: process.stdin })
    .on("line", (line) => {
      try {
        take(line.trim());
      } catch (error) {
        log(`not understood: ${line.slice(0, 200)}: ${message(error)}`);
      }
    })
    .on("close", () => void quit());
  process.on("SIGTERM", () => void quit());
  process.on("SIGHUP", () => void quit());
  process.on("uncaughtException", (error) => log(`uncaught: ${error.stack ?? error.message}`));
  log(`started as Windows's backend in ${home}`);
}
