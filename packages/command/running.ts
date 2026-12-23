import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter } from "node:path";
import { setTimeout as pause } from "node:timers/promises";

import { readJson, runtimePaths } from "@platform/desktop/home.ts";
import { unsupported } from "@platform/desktop/manifest.ts";
import { type AboutInfo, type AppState, RETRY, STATE, UPDATING_HEADER } from "@platform/desktop/protocol.ts";
import { alive } from "@platform/desktop/sidecar.ts";
import { brand } from "@platform/shared/built.ts";
import { objectOf } from "./wire.ts";

/**
 * The app on this computer as a program beside it meets it: where it is and
 * how it does, started with no window where it does not run, and waited
 * for. It is found by what it keeps in its home alone, never by its usual
 * port, which an app on another home may hold.
 */

/** How long one request about it may take: it says how it is at once, unless it is busy. */
const ASK_MS = 2_000;
const ASK_AGAIN_MS = 400;
/** How long a start may show no address before it is taken for one that failed. */
const SIGN_MS = 20_000;

interface Running {
  readonly origin: string;
  readonly state: AppState;
}

/** Why the app does not answer: what it is doing, or, where it `failed`, why it did not start. */
export class NotAnswering extends Error {
  readonly failed: boolean;
  constructor(why: string, failed: boolean) {
    super(why);
    this.failed = failed;
  }
}

type Heard = { readonly status: number; readonly headers: Headers; readonly body: Record<string, unknown> };

/** What is answered at `url`; "busy" where something is there and says nothing yet. */
async function heardAt(url: string): Promise<Heard | "busy" | undefined> {
  try {
    const answer = await fetch(url, { signal: AbortSignal.timeout(ASK_MS) });
    return { status: answer.status, headers: answer.headers, body: objectOf(await answer.text()) ?? {} };
  } catch (error) {
    return (error as Error).name === "TimeoutError" ? "busy" : undefined;
  }
}

/** The app at the port `file` says it held last, where it is there now. */
async function runningAt(file: string): Promise<Running | undefined> {
  const { port } = readJson(file);
  if (typeof port !== "number") return undefined;
  const origin = `http://127.0.0.1:${port}`;
  const { id, name } = brand();
  const starting = (step: string): Running => ({ origin, state: { app: id, state: "starting", step } });
  const said = await heardAt(`${origin}${STATE}`);
  if (said === "busy") return starting("It does not answer yet");
  if (said?.body.app === id) return { origin, state: said.body as unknown as AppState };
  // A server with no front before it, as in WSL, where Windows holds the front; or an app from before the front said how it is.
  const about = said && (await heardAt(`${origin}/api/about`));
  if (about === "busy") return starting("It does not answer yet");
  if (about?.status === 200 && about.body.name === name) return { origin, state: { app: id, state: "ready" } };
  const updating = about?.headers.get(UPDATING_HEADER);
  return updating ? starting(decodeURIComponent(updating)) : undefined;
}

/** The release the app at `origin` is of: "" where it is of none, as run from a checkout, and undefined where it does not answer, as while it changes to a newer. */
export async function releaseAt(origin: string): Promise<string | undefined> {
  const said = await heardAt(`${origin}/api/about`);
  // Not its `version`, which has the commit after it and so sorts before the release it is.
  return said && said !== "busy" && said.status === 200 ? ((said.body as Partial<AboutInfo>).desktop?.app ?? "") : undefined;
}

/** Whether the server of the home's record still runs, by the process it was started as: its port may be another program's since. */
function serverRuns(file: string): boolean {
  try {
    const pid = Number(readFileSync(file, "utf8").split("\n")[0]);
    return Number.isInteger(pid) && pid > 0 && alive(pid);
  } catch {
    return false;
  }
}

/** The app of the home folder `home`: at its front, or, where that is not there or did not start one, its server itself. */
async function running(home: string): Promise<Running | undefined> {
  const paths = runtimePaths(home);
  const front = await runningAt(paths.front);
  if (front && front.state.state !== "failed") return front;
  return (serverRuns(paths.pid) ? await runningAt(paths.state) : undefined) ?? front;
}

/** What it is doing and how far it is, in words. */
export const doing = ({ step, percent }: AppState): string => `${step ?? "Starting"}${percent === undefined ? "" : ` (${percent}%)`}`;

interface Wait {
  /** When to stop waiting. */
  readonly until: number;
  readonly signal?: AbortSignal;
  /** Told what it is doing while it does not answer. */
  readonly told?: (doing: string) => void;
}

export interface App {
  /** The app now; undefined where it does not run. Starts nothing. */
  readonly now: () => Promise<Running | undefined>;
  /** Where it answers, once it does: started where it does not run, woken where it rests. Throws `NotAnswering` where it does not by then. */
  readonly answering: (wait: Wait) => Promise<string>;
}

/** The app of `home`, which `start` starts, and shows its address within `signMs`. */
export function appAt(home: string, start: () => void, signMs = SIGN_MS): App {
  let startedAt = Number.NEGATIVE_INFINITY;
  const now = () => running(home);
  return {
    now,
    answering: async ({ until, signal, told }) => {
      const began = Date.now();
      let woken = false;
      for (;;) {
        signal?.throwIfAborted();
        const at = await now();
        if (at?.state.state === "ready") return at.origin;
        const step = at ? doing(at.state) : "Starting";
        if (!at && Date.now() - startedAt > signMs) {
          if (startedAt + signMs > began) throw new NotAnswering("It did not come up", true);
          startedAt = Date.now();
          start();
        } else if (at && at.state.state !== "starting") {
          // Asked to start again once: a start that fails again says why it does.
          if (woken && at.state.state === "failed") throw new NotAnswering(step, true);
          if (!woken) await fetch(`${at.origin}${RETRY}`, { method: "POST", headers: { origin: at.origin }, signal: AbortSignal.timeout(ASK_MS) }).catch(() => undefined);
          woken = true;
        }
        told?.(step);
        if (Date.now() >= until) throw new NotAnswering(step, false);
        await pause(ASK_AGAIN_MS, undefined, { signal });
      }
    },
  };
}

/**
 * This program's environment as the app is started with it: without what
 * npm sets for a program it runs, which every program the app starts would
 * take for its own.
 */
function environment(): NodeJS.ProcessEnv {
  const kept = Object.entries(process.env).filter(([name]) => !/^npm_|^INIT_CWD$/i.test(name));
  const path = (value: string) => value.split(delimiter).filter((folder) => !/[\\/](?:node_modules[\\/]\.bin|node-gyp-bin)$/.test(folder)).join(delimiter);
  return Object.fromEntries(kept.map(([name, value]) => [name, /^path$/i.test(name) && value ? path(value) : value]));
}

/** Start the app with no window by running `program` (command.ts `serve`), on its own from there: an agent ends what it started as its session ends. */
export function startApart(program: string): void {
  const not = unsupported();
  if (not) throw new NotAnswering(`${brand().name} does not run on this computer: ${not}`, true);
  const child = spawn(process.execPath, [program, "serve"], { cwd: homedir(), detached: true, env: environment(), stdio: "ignore", windowsHide: true });
  // A program that cannot be run gives no sign either, and is told of as one that did not come up.
  child.on("error", () => {});
  child.unref();
}
