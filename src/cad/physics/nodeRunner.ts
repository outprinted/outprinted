import { Worker as Thread } from "node:worker_threads";
import type { Answer, Ask, Reply, Start } from "./headless";
import type { PhysicsSnapshot } from "./sim";
import type { CompiledPhysicsScene, DeclaredTrial, InitialPenetration, PhysicsTrialReport, ScriptCheckReport } from "./types";
import { type Worker, Workers } from "./workers";

/**
 * Trials, scripted checks, step-to snapshots, and overlaps worked out on the
 * server, for `check_physics` and for what Try it opens with. A heavy part or
 * runaway script runs on a worker thread so the server stays responsive and
 * can terminate stalled workers cleanly.
 */

/** Short, so that the dev server's next trial is run by the solver as it was last edited. */
const IDLE_MS = 5000;
/** Per-trial / per-check cap (or single-request cap for non-batch asks) so a stalled simulation cannot hold a worker slot forever without killing healthy batches. */
const DEFAULT_TIMEOUT_MS = 60_000;

/** The solver's program: beside the built server (scripts/vite.ts), or as it is written. */
const BUILT = !new URL(import.meta.url).pathname.endsWith(".ts");
const PROGRAM = new URL(BUILT ? "./headless.mjs" : "./headless.ts", import.meta.url);
const HOOKS = BUILT ? [] : ["--import", new URL("../../../scripts/import-hooks.ts", import.meta.url).href];

interface Request {
  ask: Ask;
  timeoutMs?: number;
}

interface Waiting {
  resolve: (answer: Answer) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
  arm: () => void;
  completed: Array<PhysicsTrialReport | ScriptCheckReport>;
}

class Solver implements Worker<Request, Answer> {
  private readonly thread = new Thread(PROGRAM, { execArgv: HOOKS });
  private waiting: Waiting | null = null;
  gone = false;

  constructor() {
    this.thread.on("message", (msg: Reply) => {
      const entry = this.waiting;
      if ("progress" in msg) {
        if (!entry) return;
        entry.completed.push(msg.progress);
        entry.arm();
        return;
      }
      this.waiting = null;
      if (entry) clearTimeout(entry.timer);
      if ("result" in msg) return entry?.resolve(msg.result);
      // What MuJoCo is left in by an error is not known.
      this.end();
      entry?.reject(new Error(msg.error));
    });
    const ended = (e: Error) => {
      this.gone = true;
      const entry = this.waiting;
      this.waiting = null;
      if (entry) {
        clearTimeout(entry.timer);
        entry.reject(e);
      }
    };
    this.thread.on("error", (e) => ended(e as Error));
    this.thread.on("exit", (code) => ended(new Error(`the physics solver stopped (${code})`)));
  }

  ask({ ask, timeoutMs = DEFAULT_TIMEOUT_MS }: Request): Promise<Answer> {
    // It keeps the process up only while it has something to do.
    this.thread.ref();
    return new Promise<Answer>((resolve, reject) => {
      const entry: Waiting = {
        resolve,
        reject,
        completed: [],
        timer: undefined as unknown as NodeJS.Timeout,
        arm: () => {
          clearTimeout(entry.timer);
          entry.timer = setTimeout(() => {
            if (this.waiting !== entry) return;
            this.waiting = null;
            this.end();
            let detail = "";
            if (ask.what === "trials") {
              const stalled = ask.trials[entry.completed.length];
              detail = stalled
                ? ` on trial "${stalled.name}" (${entry.completed.length}/${ask.trials.length} completed)`
                : ` (${entry.completed.length}/${ask.trials.length} completed)`;
            } else if (ask.what === "scriptChecks") {
              detail = ask.name
                ? ` on script check "${ask.name}" (${entry.completed.length} completed)`
                : ` on script checks (${entry.completed.length} completed)`;
            } else if (ask.what === "stepTo") {
              detail = ` during stepTo(${ask.atMs} ms)`;
            }
            entry.reject(new Error(`the physics solver timed out after ${timeoutMs} ms${detail}`));
          }, timeoutMs);
          entry.timer.unref();
        },
      };
      this.waiting = entry;
      entry.arm();
      try {
        this.thread.postMessage(ask);
      } catch (e) {
        if (this.waiting === entry) this.waiting = null;
        clearTimeout(entry.timer);
        this.end();
        reject(e instanceof Error ? e : new Error(String(e)));
      }
    }).finally(() => this.thread.unref());
  }

  end() {
    this.gone = true;
    const entry = this.waiting;
    if (entry) {
      this.waiting = null;
      clearTimeout(entry.timer);
      entry.reject(new Error("the physics solver was stopped"));
    }
    void this.thread.terminate();
  }
}

const solvers = new Workers<Request, Answer>(() => new Solver(), IDLE_MS);

/** What is in what where the scene starts, as it is built and in each of its start poses. */
export const checkInitialPenetrations = (scene: CompiledPhysicsScene): Promise<Start> => solvers.run<Start>({ ask: { what: "start", scene } }).done;

/** What is in each other by more than `mm` where the scene starts. */
export const overlapsAtStart = (scene: CompiledPhysicsScene, mm: number): Promise<InitialPenetration[]> => solvers.run<InitialPenetration[]>({ ask: { what: "overlaps", scene, mm } }).done;

/** Runs `trials`, or all the scene has, one after another. `timeoutMs` caps each trial individually. */
export const runHeadlessTrials = (scene: CompiledPhysicsScene, trials?: readonly DeclaredTrial[], opts?: { timeoutMs?: number }): Promise<PhysicsTrialReport[]> => {
  const list = trials?.length ? trials : scene.trials;
  if (list.length === 0) return Promise.resolve([]);
  return solvers.run<PhysicsTrialReport[]>({ ask: { what: "trials", scene, trials: list }, timeoutMs: opts?.timeoutMs }).done;
};

/** Runs scripted checks exported by `sim.js` (or one matching `opts.name`). `timeoutMs` caps each check individually and terminates runaway workers. */
export const runHeadlessScriptChecks = (scene: CompiledPhysicsScene, opts?: { name?: string; timeoutMs?: number }): Promise<ScriptCheckReport[]> =>
  solvers.run<ScriptCheckReport[]>({ ask: { what: "scriptChecks", scene, ...(opts?.name !== undefined ? { name: opts.name } : {}) }, timeoutMs: opts?.timeoutMs }).done;

/** Lists declared check names exported by `sim.js` (empty when absent or failing to compile). */
export const listHeadlessScriptChecks = (scene: CompiledPhysicsScene): Promise<string[]> =>
  solvers.run<string[]>({ ask: { what: "scriptCheckNames", scene } }).done;

/** Resets to `poseId`/`settleMs`, optionally runs `trial` or applies script `inputs`, steps `atMs` ticks, and returns the exact `PhysicsSnapshot`. */
export const stepHeadlessTo = (
  scene: CompiledPhysicsScene,
  opts: {
    atMs: number;
    trial?: DeclaredTrial;
    inputs?: Record<string, number | boolean>;
    settleMs?: number;
    poseId?: string;
    timeoutMs?: number;
  },
): Promise<PhysicsSnapshot> =>
  solvers.run<PhysicsSnapshot>({
    ask: {
      what: "stepTo",
      scene,
      atMs: opts.atMs,
      ...(opts.trial ? { trial: opts.trial } : {}),
      ...(opts.inputs ? { inputs: opts.inputs } : {}),
      ...(opts.settleMs !== undefined ? { settleMs: opts.settleMs } : {}),
      ...(opts.poseId !== undefined ? { poseId: opts.poseId } : {}),
    },
    timeoutMs: opts.timeoutMs,
  }).done;
