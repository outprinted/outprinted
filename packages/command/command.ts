import { setTimeout as pause } from "node:timers/promises";
import type { ShellApp } from "@platform/desktop/app.ts";
import { appVersion } from "@platform/desktop/built.ts";
import { askWay, controlAddress, openExternalBrowser, sendControlOpen, sendControlQuit } from "@platform/desktop/core.ts";
import { homeFolder, runtimePaths } from "@platform/desktop/home.ts";
import { runLauncher } from "@platform/desktop/launcher.ts";
import { countsReceiver, receiver } from "@platform/desktop/reports.ts";
import { readInstalled } from "@platform/desktop/store.ts";
import { type Telemetry, type TelemetryAsked, telemetryOf } from "@platform/desktop/telemetry.ts";
import { compareVersions } from "@platform/desktop/version.ts";
import { brand } from "@platform/shared/built.ts";
import { countsSaid } from "@platform/shared/telemetry.ts";
import { bridge } from "./bridge.ts";
import type { Listing } from "./listing.ts";
import { appAt, doing, NotAnswering, releaseAt, startApart } from "./running.ts";
import { askForStar } from "./star.ts";
import type { Client } from "./wire.ts";

/**
 * An app's command, which npm runs by the app's id: what a coding agent
 * starts to reach the app (`mcp`, bridge.ts), what starts the app with no
 * window (`serve`, @platform/desktop/launcher.ts), and what a person asks of
 * it in a terminal.
 */

/** What an app tells its command of itself, beside its brand. */
export interface CommandApp {
  /** What it tells its desktop shell, which a start with no window takes too. */
  readonly shell: ShellApp;
  /** What it is for, in a line. */
  readonly about: string;
  /** What to do next once it is installed, in a line. */
  readonly next: string;
  /** The program's own file, which it runs again to start the app. */
  readonly program: string;
  /** What the app's server of this version says of itself. */
  readonly listing: () => Listing;
  /** Whether the agent that runs the command has the app's tools from elsewhere: the app of `home` runs it itself, or, run by a plugin (`mcp --plugin`), its own configuration has the app too. */
  readonly elsewhere: (home: string, client: Client | undefined, plugin: boolean) => boolean;
  readonly agents: Agents;
  /** Whether the app at `origin` counts how it is used, once it kept what the person `asked` of that; none of one that never does. */
  readonly telemetry: (origin: string, asked?: TelemetryAsked) => Promise<Telemetry | undefined>;
  /** Whether the person was never asked for a star on GitHub, which the app at `origin` then keeps that they are now: a no from one that cannot keep it. */
  readonly starDue: (origin: string) => Promise<boolean>;
}

/** What came of it for each agent, in lines, and whether it `failed` for one. */
export interface Came {
  readonly said: readonly string[];
  readonly failed: boolean;
}

/** The person's own coding agents, as the app at `origin` has to do with them. */
export interface Agents {
  /** Have the app let them in: because the person asks for it here (`asked`), or else only where they never said whether to. Whether it does now. */
  readonly letIn: (origin: string, asked: boolean) => Promise<boolean>;
  /** Put the command into each one's configuration, or that of those named. */
  readonly connect: (origin: string, named: readonly string[]) => Promise<Came>;
  /** Take it out again. */
  readonly disconnect: (origin: string, named: readonly string[]) => Promise<Came>;
}

/** What the command does, as `help` lists it. */
const DOES: ReadonlyArray<readonly [asked: string, does: string]> = [
  ["install [agent...]", "connect the coding agents on this computer, or those named, and get the app ready"],
  ["open", "open the app"],
  ["status", "say whether the app runs, and where"],
  ["stop", "stop the app"],
  ["uninstall [agent...]", "take it out of the coding agents again"],
  ["telemetry [on|off]", "say whether it counts how its tools are used, or turn that on or off"],
  ["mcp", "what a coding agent runs: the app's tools over stdio, the app started when one is called"],
  ["serve", "run the app here with no window, until it is stopped"],
];

/** How long an app older than the command may take to bring itself up to date, which it does as it starts unless it is in use, and how often it is asked whether it has. */
const UPDATE_MS = 30_000;
const UPDATE_ASK_MS = 400;

const say = (line: string) => console.log(line);

/** Tells a person in a terminal how far the app is, on one line there, and otherwise a line for each step. */
function progress() {
  let last = "";
  const terminal = process.stderr.isTTY;
  return {
    told: (step: string) => {
      const now = terminal ? step : step.replace(/ \([^)]*\)$/, "");
      if (now === last) return;
      last = now;
      process.stderr.write(terminal ? `\r\u001b[2K${now}` : `${now}\n`);
    },
    done: () => void (terminal && last && process.stderr.write("\r\u001b[2K")),
  };
}

export async function runCommand(app: CommandApp, args: readonly string[] = process.argv.slice(2)): Promise<void> {
  const { id, name, repo } = brand();
  const [asked = "help", ...named] = args;
  const home = homeFolder();
  const control = controlAddress(home);
  const { appLog: log } = runtimePaths(home);
  const here = appAt(home, () => startApart(app.program));

  /** Where the app answers, started where it does not run, however long that takes; asked to be `asNew` as this command, one that is older is left a while to bring itself up to date first. */
  const ready = async (asNew = false) => {
    const { told, done } = progress();
    let until: number | undefined;
    try {
      for (;;) {
        const origin = await here.answering({ until: Number.POSITIVE_INFINITY, told });
        const at = asNew ? await releaseAt(origin) : "";
        if (at === "" || (at && compareVersions(at, appVersion()) >= 0) || Date.now() >= (until ??= Date.now() + UPDATE_MS)) return origin;
        told("Bringing it up to date");
        await pause(UPDATE_ASK_MS);
      }
    } finally {
      done();
    }
  };

  /** Says what came of it, and ends the program as one that failed where it did for an agent. */
  const came = ({ said, failed }: Came) => {
    for (const line of said) say(line);
    if (failed) process.exitCode = 1;
    return !failed;
  };

  /** The usage counts as the app that runs has them, which on Windows may be kept there and not in this home; else as this home does. */
  const telemetry = async (asked?: TelemetryAsked) => {
    const at = await here.now();
    if (at?.state.state === "ready") return app.telemetry(at.origin, asked);
    const kept = telemetryOf(home);
    if (asked) kept.ask(asked);
    const to = receiver(process.env, true);
    // Turned off, with no app running to have them deleted.
    if (to && !kept.now().on) await kept.send(countsReceiver(to), { version: appVersion(), system: `${process.platform}-${process.arch}` });
    return kept.now();
  };

  /** Says that it counts, and how to turn that off, whereupon the person was told. */
  const sayCounts = async () => {
    say(`${countsSaid(name)} Turn it off: npx ${id} telemetry off`);
    await telemetry({ told: true });
  };

  const run: Readonly<Record<string, () => Promise<void> | void>> = {
    mcp: async () => {
      const elsewhere = (client: Client | undefined) => app.elsewhere(home, client, named.includes("--plugin"));
      await bridge({ input: process.stdin, output: process.stdout, home, app: here, elsewhere, shipped: app.listing(), letIn: (origin) => app.agents.letIn(origin, false) });
      // The agent is gone: nothing under way is for anyone.
      process.exit(0);
    },
    install: async () => {
      // An app from before the command knows no way for an agent to start it.
      const origin = await ready(true);
      await app.agents.letIn(origin, true);
      const connected = came(await app.agents.connect(origin, named));
      const counts = await telemetry();
      if (counts?.on && !counts.told) await sayCounts();
      if (!connected) return;
      say(`${name} is ready at ${origin}. ${app.next}`);
      await askForStar({ name, repo }, () => app.starDue(origin), say);
    },
    uninstall: async () => {
      // One that never came here is not downloaded to take out what it never wrote.
      const running = await here.now();
      if (!readInstalled(home) && !running) return say(`${name} is not on this computer.`);
      try {
        came(await app.agents.disconnect(await ready(), named));
      } finally {
        // Stop a headless server we just started for this single uninstall command.
        if (named.length && !running) await askWay(control);
      }
      if (named.length) return;
      // One with a window is the person's to quit.
      if (await askWay(control)) say(`${name} stopped.`);
      say(`What you made is kept in ${home}: delete that folder to remove it, and the app's files with it.`);
    },
    open: async () => {
      const origin = await ready();
      say(origin);
      if (!(await sendControlOpen(control))) openExternalBrowser(origin);
    },
    status: async () => {
      const at = await here.now();
      if (!at) return say(`${name} does not run.`);
      const { state } = at.state;
      if (state === "ready") say(`${name} runs at ${at.origin}.`);
      else if (state === "resting") say(`${name} rests at ${at.origin}: nothing used it for a while, and it starts again as something does.`);
      else say(state === "failed" ? `${name} did not start. ${doing(at.state)}. Its log is ${log}.` : `${name} is starting at ${at.origin}. ${doing(at.state)}.`);
    },
    stop: async () => {
      if (await sendControlQuit(control)) return say(`${name} stopped.`);
      say((await here.now()) ? `${name} runs here for a window elsewhere, as one on Windows does in WSL: quit it there.` : `${name} does not run.`);
    },
    telemetry: async () => {
      const [word] = named;
      if (word !== undefined && word !== "on" && word !== "off") {
        console.error(`npx ${id} telemetry says whether it counts how its tools are used; followed by on or off, it turns that on or off.`);
        process.exitCode = 2;
        return;
      }
      const now = await telemetry(word ? { on: word === "on" } : undefined);
      if (!now) return say(`${name} counts nothing here.`);
      if (now.held) return say(`Off, as ${now.held} is set.`);
      if (!now.on) return say("Off. Nothing is counted, and what was sent is deleted.");
      say("On.");
      // Read-only status checks must not flip `told` on without explicit confirmation; `telemetry on` already sets `told: true`.
      say(`${countsSaid(name)} Turn it off: npx ${id} telemetry off`);
    },
    version: () => say(appVersion()),
    help: () => {
      const wide = Math.max(...DOES.map(([word]) => word.length));
      say([`${name} ${appVersion()}: ${app.about}`, "", ...DOES.map(([word, does]) => `  npx ${id} ${word.padEnd(wide)}  ${does}`)].join("\n"));
    },
  };

  // It goes on until it is told to stop, and ends the program itself.
  if (asked === "serve") return runLauncher(app.shell, ["--headless"]);
  const does = run[asked.replace(/^--?/, "").replace(/^h$/, "help").replace(/^v$/, "version")];
  if (!does) {
    console.error(`${name} does no "${asked}": npx ${id} help lists what it does.`);
    process.exitCode = 2;
    return;
  }
  try {
    await does();
  } catch (error) {
    if (!(error instanceof NotAnswering)) throw error;
    console.error(`${name} did not start. ${error.message}. Its log is ${log}.`);
    process.exitCode = 1;
  }
}
