import { type RefObject, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { sayNumber, sliderOf, withAmount } from "../../../cad/physics/actions";
import { applyMassOverrides } from "../../../cad/physics/mjcf";
import type { GrabMode, PhysicsSnapshot } from "../../../cad/physics/sim";
import type { CompiledPhysicsScene, DeclaredTrial, InitialPenetration, PhysicsTrialReport, SimControl, Vec3 } from "../../../cad/physics/types";
import type { Ask } from "../../workbench/rail";
import { sound } from "../tabs/sound";
import type { ViewportHandle } from "../Viewport";
import type { PhysicsWorkerIn, PhysicsWorkerOut } from "./worker";

/**
 * Runs Try it: gets the scene of the build on screen, plays it in a worker as
 * long as the tab is open, and does to it what the person does: an action, its
 * slider, a part dragged or held. What the solver has at each moment is kept
 * apart from React (`live`), as it changes with every frame and few things on
 * the page show it.
 */

/** What the report of `trial` set to `amount` is kept by, beside the one of it as the program has it. */
const setTo = (trial: DeclaredTrial, amount: number) => `${trial.id}@${amount}`;
/** `trial` at `amount`, to be played through for its report: what the program expects of it is of the amount it sets itself. */
const triedAt = (trial: DeclaredTrial, amount: number): DeclaredTrial => ({ ...withAmount(trial, amount), id: setTo(trial, amount), expect: null });

/** Whether `amount` is what the program sets `trial` to: the nearest its slider can be put back to it counts, as that may stand between two of its steps. */
export function isAsDeclared(trial: DeclaredTrial, amount: number): boolean {
  const slider = sliderOf(trial);
  return !slider || Math.abs(amount - slider.value) <= slider.step / 2 + 1e-9;
}
/** Slow plays at a quarter of the speed. */
const SLOW = 0.25;

interface Options {
  /** The Try it tab is open. */
  active: boolean;
  sessionId: string | null;
  build: string | null;
  viewport: RefObject<ViewportHandle | null>;
  ask: (a: Ask) => void;
  /** The agent is at work, on anything. */
  working: boolean;
  /** No conversation takes what is asked: it is copied for the person's own agent. */
  own: boolean;
}

/** How long the agent may take to begin on what was asked before it is taken to have been refused, ms. */
const BEGINS_MS = 5000;

/** The scene as the solver has it now, told to whoever shows it. */
export interface Live {
  get: () => PhysicsSnapshot | null;
  subscribe: (told: () => void) => () => void;
}

/** What `read` makes of the scene now, drawn again only when that is another. */
export function useLive<T extends string | number | boolean | null | undefined>(live: Live, read: (now: PhysicsSnapshot | null) => T): T {
  return useSyncExternalStore(live.subscribe, () => read(live.get()), () => read(null));
}

const EMPTY_CONTROLS: SimControl[] = [];

/** Live `sim.js` controls (`w.control`), re-rendered only when their definition or state changes. */
export function useScriptControls(live: Live): SimControl[] {
  const raw = useLive(live, (now) => (now?.scriptControls?.length ? JSON.stringify(now.scriptControls) : ""));
  return useMemo(() => (raw ? (JSON.parse(raw) as SimControl[]) : EMPTY_CONTROLS), [raw]);
}

/** Count of decimal places needed to represent `v` cleanly (0..3). */
function decimalPlaces(v: number): number {
  const a = Math.abs(v);
  if (!Number.isFinite(a) || a === 0) return 0;
  for (let d = 0; d <= 3; d++) {
    const scaled = a * 10 ** d;
    if (Math.abs(scaled - Math.round(scaled)) < 1e-6) return d;
  }
  return 3;
}

/** Range step for a `sim.js` slider: declared step, or ~40 increments across its span. */
export function scriptControlStep(min: number, max: number, step?: number): number {
  if (step && step > 0) return step;
  const span = Math.abs(max - min);
  return span > 0 ? 10 ** Math.floor(Math.log10(span / 40)) : 1;
}

/**
 * HTML `<input type="range">` step attribute: keeps `step` when `value` sits on
 * `min + k * step`, or refines to a finer decimal step / `"any"` when the value
 * falls between steps so the browser does not snap `input.value` away from the
 * displayed value and fight React / programmatic updates.
 */
export function scriptControlInputStep(min: number, max: number, step: number, value: number): number | "any" {
  if (!(step > 0) || !Number.isFinite(value) || !Number.isFinite(min) || !Number.isFinite(max)) return step;
  const offset = value - min;
  const k = offset / step;
  if (Math.abs(k - Math.round(k)) < 1e-6) return step;
  for (let d = Math.max(1, decimalPlaces(step)); d <= 4; d++) {
    const fine = Number((10 ** -d).toFixed(d));
    if (fine >= step) continue;
    const fk = offset / fine;
    if (Math.abs(fk - Math.round(fk)) < 1e-6) return fine;
  }
  return "any";
}

/** Formatted slider value + optional unit with fixed precision for its step and value so digits do not jump width or lose precision. */
export function formatScriptControlValue(value: number, step: number, unit?: string): string {
  const stepDec = step >= 1 ? 0 : decimalPlaces(step);
  const extra = Math.abs(value - Number(value.toFixed(stepDec))) >= 5e-4 ? decimalPlaces(Math.abs(value - Math.trunc(value))) : 0;
  const decimals = Math.min(3, Math.max(stepDec, extra));
  const num = value.toFixed(decimals).replace(/^-(0(\.0+)?)$/, "$1");
  if (!unit) return num;
  return `${num}${unit === "°" || unit === "%" ? "" : " "}${unit}`;
}

function makeLive(): Live & { set: (to: PhysicsSnapshot | null) => void } {
  let now: PhysicsSnapshot | null = null;
  const told = new Set<() => void>();
  return {
    get: () => now,
    set: (to) => {
      now = to;
      for (const tell of told) tell();
    },
    subscribe: (tell) => {
      told.add(tell);
      return () => told.delete(tell);
    },
  };
}

/** How loud a hit of `hitN` is, against the weight of all that is there: a part set down is heard, and one dropped is louder. */
function hitGain(hitN: number, weightN: number): number {
  const times = hitN / Math.max(1e-6, weightN);
  return times < 0.4 ? 0 : Math.min(2, 0.35 + 0.28 * Math.log2(times + 1));
}

export type Physics = ReturnType<typeof usePhysics>;

/** What the panel says of an action, and by what it tells that one went worse than another. */
export type Outcome = Pick<PhysicsTrialReport, "name" | "said" | "passed" | "notes"> & Partial<Pick<PhysicsTrialReport, "tippedOver" | "toppled" | "cameOff" | "fell" | "retainedProps">>;
/** An action with its slider left elsewhere than the program sets it, and how it comes out there once that is known. */
export interface AsSet {
  amount: number;
  report: Outcome | undefined;
}
/** The outcome of an action that the solver could not be asked of. */
const unchecked = (name: string, why?: string): Outcome => ({ name, said: `It could not be played through ahead of time${why ? `: ${why}` : "."}`, passed: null, notes: [] });

/** Worker messages that reply with a `frame` (or `refused`) message, tracked so at most one `step` is ever in flight. */
const REPLIES = new Set<PhysicsWorkerIn["type"]>(["step", "reset", "act", "grab", "hold", "syncGrabTarget", "releaseGrab", "scriptInput"]);
/** Worker requests guarded by the live-worker script timeout watchdog so Try it cannot hang silently on a stalled script. */
const SCRIPT_WATCHED = new Set<PhysicsWorkerIn["type"]>(["init", "step", "act", "reset", "scriptInput"]);
const SCRIPT_WATCHDOG_MS = 8000;

/** How `trial` went as it stands now, for the agent: at what its slider was left at, which no expectation of the program's judges. */
function sayTried(trial: DeclaredTrial, asSet: AsSet | undefined, report: Outcome | undefined): string | undefined {
  if (!asSet) return report?.said;
  const at = `at ${sayNumber(asSet.amount, sliderOf(trial)!.unit)}`;
  return asSet.report ? `${at}: ${asSet.report.said}` : at;
}

export function usePhysics({ active, sessionId, build, viewport, ask, working, own }: Options) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [baseScene, setBaseScene] = useState<CompiledPhysicsScene | null>(null);
  const [scene, setScene] = useState<CompiledPhysicsScene | null>(null);
  const [penetrations, setPenetrations] = useState<InitialPenetration[]>([]);
  const [posePenetrations, setPosePenetrations] = useState<Record<string, InitialPenetration[]>>({});
  const [activePoseId, setActivePoseId] = useState("cad");
  const [playing, setPlaying] = useState(true);
  const [slow, setSlow] = useState(false);
  const [showCollisions, setShowCollisions] = useState(false);
  const [coin, setCoin] = useState(false);
  const [grabbing, setGrabbing] = useState<string | null>(null);
  const [grabMode, setGrabMode] = useState<GrabMode | null>(null);
  const [held, setHeld] = useState<{ bodyId: string; label: string } | null>(null);
  const [massOverrides, setMassOverrides] = useState<Record<string, number>>({});
  const [reports, setReports] = useState<Record<string, Outcome>>({});
  /** The action playing, the one whose slider is open, and what the sliders have been left at. */
  const [doing, setDoing] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [amounts, setAmounts] = useState<Record<string, number>>({});
  const [resetSeq, setResetSeq] = useState(0);

  const live = useMemo(makeLive, []);
  const workers = useRef<{ play: Worker; checks?: Worker; mounting: AbortController } | null>(null);
  const readyRef = useRef(false);
  /** Count of frame-returning messages currently in flight to the play worker, so `act`/`reset` never race an extra `step`. */
  const inFlightRef = useRef(0);
  /** All is at rest till something is done to it: nothing is worked out or drawn meanwhile. */
  const stillRef = useRef(false);
  /** Something was done to it since the last step was asked for: an answer on its way knows nothing of that, and its "still" is of before. */
  const doneRef = useRef(false);
  /** Whether what it stands on can be leaned now, by the last that was heard: that may not be drawn yet, and a slider moved meanwhile would do nothing. */
  const leansRef = useRef(false);
  const buildIdRef = useRef("");
  const lastHit = useRef(0);
  const watchdogRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const now = useRef({ playing, slow, scene, posePenetrations, activePoseId, showCollisions, amounts, open, held });
  now.current = { playing, slow, scene, posePenetrations, activePoseId, showCollisions, amounts, open, held };

  const updatePlaying = useCallback((next: boolean) => {
    now.current.playing = next;
    setPlaying(next);
  }, []);

  const clearWatchdog = useCallback(() => {
    if (watchdogRef.current !== null) {
      clearTimeout(watchdogRef.current);
      watchdogRef.current = null;
    }
  }, []);

  const stop = useCallback(() => {
    clearWatchdog();
    readyRef.current = false;
    inFlightRef.current = 0;
    stillRef.current = false;
    workers.current?.mounting.abort();
    workers.current?.play.terminate();
    workers.current?.checks?.terminate();
    workers.current = null;
  }, [clearWatchdog]);

  const armWatchdog = useCallback(
    (buildId: string) => {
      // Keep an existing deadline instead of extending it while a stalled worker still has not answered.
      if (watchdogRef.current !== null) return;
      watchdogRef.current = setTimeout(() => {
        watchdogRef.current = null;
        if (buildIdRef.current !== buildId) return;
        stop();
        updatePlaying(false);
        setLoading(false);
        setError("The simulation script timed out and was stopped.");
      }, SCRIPT_WATCHDOG_MS);
    },
    [stop],
  );

  const post = useCallback(
    (msg: DistributiveOmit<PhysicsWorkerIn, "buildId">) => {
      doneRef.current = msg.type !== "step";
      if (doneRef.current) stillRef.current = false;
      if (readyRef.current && workers.current) {
        if (REPLIES.has(msg.type)) inFlightRef.current++;
        if (now.current.scene?.script && SCRIPT_WATCHED.has(msg.type)) armWatchdog(buildIdRef.current);
        workers.current.play.postMessage({ ...msg, buildId: buildIdRef.current });
      }
    },
    [armWatchdog],
  );

  const letGo = useCallback(() => {
    setHeld(null);
    setGrabbing(null);
    setGrabMode(null);
  }, []);

  /** The tab closed: nothing of the scene is kept for the next time it opens. */
  useEffect(() => {
    if (active) return;
    setScene(null);
    setBaseScene(null);
    live.set(null);
    setPenetrations([]);
    setPosePenetrations({});
    setActivePoseId("cad");
    setError(null);
    setDoing(null);
    setOpen(null);
    setCoin(false);
    letGo();
  }, [active, live, letGo]);

  const show = useCallback(
    (snapshot: PhysicsSnapshot) => {
      leansRef.current = !!snapshot.surface;
      viewport.current?.applyPhysics(snapshot, () => {
        setActivePoseId(snapshot.activePoseId);
        setGrabMode(snapshot.grabLine?.mode ?? null);
        setDoing(snapshot.doing?.trial ?? null);
        live.set(snapshot);
      });
      if (!snapshot.hitN) return;
      const sc = now.current.scene;
      const weight = [...(sc?.bodies ?? []), ...(sc?.props ?? [])].reduce((sum, b) => sum + (b.fixed ? 0 : b.massG), 0) * 0.00981;
      const gain = hitGain(snapshot.hitN, weight);
      // One knock is heard once, however often its contact is made and lost on the way.
      if (!gain || performance.now() - lastHit.current < 90) return;
      lastHit.current = performance.now();
      sound("tap", gain);
    },
    [live, viewport],
  );

  /** Parts that start inside each other can bounce or diverge: show the overlap and pause before stepping. */
  const showOverlap = useCallback(
    (pens: InitialPenetration[]) => {
      setPenetrations(pens);
      viewport.current?.setPhysicsPenetrations(pens);
      if (!pens.length) return false;
      updatePlaying(false);
      setShowCollisions(true);
      viewport.current?.setPhysicsCollisions(true);
      return true;
    },
    [viewport, updatePlaying],
  );

  const start = useCallback(
    (sc: CompiledPhysicsScene, pens: InitialPenetration[], keep?: { poseId: string; playing: boolean }) => {
      stop();
      const buildId = `${sc.build}:${Date.now()}`;
      buildIdRef.current = buildId;
      const mounting = new AbortController();
      const mounted = Promise.resolve(viewport.current?.mountPhysics(sc, pens, now.current.showCollisions || pens.length > 0, !!keep, mounting.signal)).then(
        () => true,
        (e) => {
          if (mounting.signal.aborted) return false;
          setError(e instanceof Error ? e.message : String(e));
          setLoading(false);
          return false;
        },
      );
      const make = (hear: (msg: PhysicsWorkerOut) => void, poseId?: string) => {
        const w = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
        w.onmessage = (ev: MessageEvent<PhysicsWorkerOut>) => ev.data.buildId === buildIdRef.current && hear(ev.data);
        w.onerror = (ev) => {
          if (buildIdRef.current !== buildId) return;
          clearWatchdog();
          setError(ev.message || "The physics stopped working. Open the tab again.");
          setLoading(false);
        };
        w.postMessage({ type: "init", buildId, scene: sc, poseId } satisfies PhysicsWorkerIn);
        return w;
      };

      /** Every action is played through apart, for what the panel says of each, and again as its slider is set. */
      const check = () => {
        if (!sc.trials.length || !workers.current) return;
        const checks = make((msg) => {
          if (msg.type === "ready") {
            for (const trial of sc.trials) checks.postMessage({ type: "check", buildId, trial } satisfies PhysicsWorkerIn);
            // Sliders outlast a part weighed anew, and what they come to is another then.
            for (const trial of sc.trials) {
              const amount = now.current.amounts[trial.id];
              if (amount !== undefined) checks.postMessage({ type: "check", buildId, trial: triedAt(trial, amount) } satisfies PhysicsWorkerIn);
            }
          }
          if (msg.type === "checked") setReports((had) => ({ ...had, [msg.report.id]: msg.report }));
          if (msg.type === "error") {
            checks.terminate();
            if (workers.current) workers.current.checks = undefined;
            const amounts = now.current.amounts;
            const asked = sc.trials.flatMap((t) => [t.id, ...(amounts[t.id] === undefined ? [] : [setTo(t, amounts[t.id]!)])].map((id) => [id, unchecked(t.name, msg.message)]));
            setReports((had) => ({ ...Object.fromEntries(asked), ...had }));
          }
        });
        workers.current.checks = checks;
      };

      const play = make((msg) => {
        clearWatchdog();
        if (msg.type === "loaded") {
          // Arm the init watchdog only after WASM binaries finish downloading, so slow connections never time out.
          if (sc.script) armWatchdog(buildId);
          return;
        }
        if (msg.type === "error") {
          inFlightRef.current = 0;
          setError(msg.message);
          setLoading(false);
        } else if (msg.type === "refused") {
          inFlightRef.current = Math.max(0, inFlightRef.current - 1);
          if (sc.script && inFlightRef.current > 0) armWatchdog(buildId);
          setError(msg.message);
          setOpen(null);
        } else if (msg.type === "frame") {
          inFlightRef.current = Math.max(0, inFlightRef.current - 1);
          if (sc.script && inFlightRef.current > 0) armWatchdog(buildId);
          stillRef.current = msg.snapshot.still && !doneRef.current && inFlightRef.current === 0;
          show(msg.snapshot);
        } else if (msg.type === "ready") {
          inFlightRef.current = 0;
          // The solver and the picture are made at once, and whichever is done first waits for the other.
          void mounted.then((drawn) => {
            if (!drawn || mounting.signal.aborted) return;
            setPosePenetrations(msg.posePenetrations);
            const overlapped = showOverlap(msg.initialPenetrations);
            if (!overlapped) updatePlaying(keep?.playing ?? true);
            viewport.current?.setPhysicsCollisions(overlapped || now.current.showCollisions);
            show(msg.snapshot);
            readyRef.current = true;
            setLoading(false);
            check();
          });
        }
      }, keep?.poseId);
      workers.current = { play, mounting };
    },
    [stop, clearWatchdog, armWatchdog, viewport, show, showOverlap, updatePlaying],
  );

  // The scene of the build on screen, whenever that is another.
  useEffect(() => {
    if (!active || !sessionId || !build) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    letGo();
    setReports({});
    setMassOverrides({});
    setAmounts({});
    setOpen(null);
    setResetSeq((n) => n + 1);

    fetch(`/api/session/${encodeURIComponent(sessionId)}/physics`)
      .then((r) => r.json() as Promise<{ ok: boolean; scene?: CompiledPhysicsScene; initialPenetrations?: InitialPenetration[]; posePenetrations?: Record<string, InitialPenetration[]>; error?: string }>)
      .then((data) => {
        if (cancelled) return;
        if (!data.ok || !data.scene) throw new Error(data.error ?? "This part could not be made ready to try.");
        setBaseScene(data.scene);
        setScene(data.scene);
        setPenetrations(data.initialPenetrations ?? []);
        if (data.posePenetrations) setPosePenetrations(data.posePenetrations);
        start(data.scene, data.initialPenetrations ?? []);
      })
      .catch((e) => {
        if (cancelled) return;
        setError(e instanceof Error ? e.message : String(e));
        setLoading(false);
      });

    return () => {
      cancelled = true;
      stop();
      viewport.current?.disposePhysics();
    };
  }, [active, sessionId, build]);

  // The solver goes on by as much as the page's own clock has, a frame at a time.
  useEffect(() => {
    if (!active) return;
    let raf = 0;
    let last = performance.now();
    let owed = 0;
    const tick = (at: number) => {
      raf = requestAnimationFrame(tick);
      const gone = Math.min(50, Math.max(0, at - last));
      last = at;
      if (!readyRef.current || !now.current.playing || inFlightRef.current > 0 || stillRef.current) return;
      owed = Math.min(40, owed + gone * (now.current.slow ? SLOW : 1));
      const ticks = Math.floor(owed);
      if (ticks <= 0) return;
      owed -= ticks;
      post({ type: "step", ticks });
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [active, post]);

  /** Does `trial` from its start, as its slider has it. */
  const act = useCallback(
    (trial: DeclaredTrial, amount = now.current.amounts[trial.id]) => {
      const sc = now.current.scene;
      if (!sc || !readyRef.current) return;
      setError(null);
      letGo();
      const defaultPoseId = sc.spawnPoses.find((p) => p.default)?.id ?? "cad";
      const pose = trial.spawnPose ?? defaultPoseId;
      const poseId = sc.spawnPoses.find((p) => p.id === pose || p.name.toLowerCase() === pose.toLowerCase())?.id ?? pose;
      if (showOverlap(now.current.posePenetrations[poseId] ?? [])) {
        post({ type: "reset", poseId });
        return;
      }
      setOpen(trial.slider ? trial.id : null);
      updatePlaying(true);
      sound("click", 0.4);
      post({ type: "act", trial: amount === undefined ? trial : withAmount(trial, amount) });
    },
    [post, letGo, showOverlap, updatePlaying],
  );

  /** The slider of `trial` moved to `amount`: a surface leans with it, and anything else is done again once it is let go of. */
  const setAmount = useCallback(
    (trial: DeclaredTrial, to: number, done: boolean) => {
      const declared = isAsDeclared(trial, to);
      const amount = declared ? sliderOf(trial)!.value : to;
      setAmounts(({ [trial.id]: _, ...others }) => (declared ? others : { ...others, [trial.id]: amount }));
      const leaning = trial.action === "tilt" && now.current.open === trial.id && leansRef.current;
      if (leaning) {
        updatePlaying(true);
        post({ type: "leanTo", deg: amount });
      } else if (done) act(trial, amount);
      if (!done || declared) return;
      const checks = workers.current?.checks;
      if (checks) checks.postMessage({ type: "check", buildId: buildIdRef.current, trial: triedAt(trial, amount) } satisfies PhysicsWorkerIn);
      else setReports((had) => ({ ...had, [setTo(trial, amount)]: unchecked(trial.name) }));
    },
    [act, post, updatePlaying],
  );

  /** All back where it starts: the parts, the surface, the sliders. */
  const restart = useCallback(
    (poseId?: string) => {
      letGo();
      setError(null);
      setOpen(null);
      setAmounts({});
      setResetSeq((n) => n + 1);
      const targetPose = poseId ?? now.current.activePoseId;
      const overlapped = showOverlap(now.current.posePenetrations[targetPose] ?? []);
      if (!overlapped && poseId !== undefined) updatePlaying(true);
      post({ type: "reset", ...(poseId === undefined ? {} : { poseId }) });
    },
    [post, letGo, showOverlap, updatePlaying],
  );

  const setScriptInput = useCallback(
    (id: string, value: number | boolean) => {
      if (!readyRef.current) return;
      if (value === true) letGo();
      updatePlaying(true);
      post({ type: "scriptInput", id, value });
    },
    [post, letGo, updatePlaying],
  );

  const toggleCollisions = useCallback(() => {
    setShowCollisions(!now.current.showCollisions);
    viewport.current?.setPhysicsCollisions(!now.current.showCollisions);
  }, [viewport]);

  const toggleCoin = useCallback(() => {
    setCoin(!coin);
    viewport.current?.physicsCoin(!coin);
  }, [viewport, coin]);

  /** What the pointer does to a part on the stage (Viewport's `physicsGrab`). */
  const grab = useMemo(
    () => ({
      onStart: (bodyId: string, label: string, pointMm: Vec3) => {
        setHeld(null);
        setGrabbing(label);
        updatePlaying(true);
        post({ type: "grab", bodyId, pointMm });
      },
      onHold: (bodyId: string, label: string) => {
        setHeld({ bodyId, label });
        setGrabbing(label);
        setGrabMode("free6dof");
        updatePlaying(true);
        post({ type: "hold", bodyId, liftMm: 3 });
      },
      onMove: (targetMm: Vec3) => post({ type: "moveGrab", targetMm }),
      onRotate: (axisWorld: Vec3, angleRad: number) => post({ type: "rotateGrab", axisWorld, angleRad }),
      onLevel: () => post({ type: "levelGrab" }),
      onSyncTarget: () => post({ type: "syncGrabTarget" }),
      onEnd: () => {
        const wasHeld = now.current.held !== null;
        letGo();
        if (wasHeld && !now.current.playing) updatePlaying(true);
        post({ type: "releaseGrab" });
      },
    }),
    [post, letGo, updatePlaying],
  );

  /** A body weighed on a scale: the scene is made again with it, from the same start and in the same view. */
  const setMass = useCallback(
    (bodyId: string, massG: number) => {
      if (!baseScene) return;
      const next = { ...massOverrides, [bodyId]: massG };
      setMassOverrides(next);
      letGo();
      setReports({});
      setOpen(null);
      setResetSeq((n) => n + 1);
      const weighed = applyMassOverrides(baseScene, next);
      setScene(weighed);
      start(weighed, now.current.posePenetrations[now.current.activePoseId] ?? [], { poseId: now.current.activePoseId, playing: now.current.playing });
      setCoin(false);
    },
    [baseScene, massOverrides, start, letGo],
  );

  const fixOverlap = useCallback(() => {
    const said = penetrations.map((p) => `${p.bodyA} overlaps ${p.bodyB} by ${p.penetrationMm} mm`).join("; ");
    ask({ words: `In Try it, parts overlap where they start (${said}). Fix the clearance or where the joint is in main.py, so that nothing overlaps at rest, build it again, and run check_physics.`, add: false });
  }, [ask, penetrations]);

  /** The agent was asked here for the part's own actions, and is not done. */
  const [settingUp, setSettingUp] = useState(false);
  const begun = useRef(false);
  useEffect(() => setSettingUp(false), [sessionId]);
  useEffect(() => {
    if (!settingUp || working) {
      begun.current = settingUp;
      return;
    }
    if (begun.current) return setSettingUp(false);
    const refused = setTimeout(() => setSettingUp(false), BEGINS_MS);
    return () => clearTimeout(refused);
  }, [settingUp, working]);
  const setUp = useCallback(() => {
    if (!own) setSettingUp(true);
    ask({ request: "try" });
  }, [ask, own]);

  /** How `trial` comes out as its slider was left, where that is not as the program sets it. */
  const asSet = (trial: DeclaredTrial): AsSet | undefined => {
    const amount = amounts[trial.id];
    return amount === undefined ? undefined : { amount, report: reports[setTo(trial, amount)] };
  };

  /** What the person has been trying, said ahead of a change they ask for. */
  const about = () => {
    const trial = scene?.trials.find((t) => t.id === (doing ?? open));
    const failed = Object.values(reports).filter((r) => r.passed === false);
    return `About the part in Try it${trial ? `, at "${trial.name}" (${sayTried(trial, asSet(trial), reports[trial.id]) ?? trial.action})` : ""}${failed.length ? `, where ${failed.map((r) => `"${r.name}" fails: ${r.notes.join("; ")}`).join(", ")}` : ""}:`;
  };

  const amount = (trial: DeclaredTrial) => amounts[trial.id] ?? sliderOf(trial)?.value ?? 0;

  return { loading, error, scene, live, penetrations, posePenetrations, activePoseId, playing, setPlaying: updatePlaying, slow, setSlow, showCollisions, toggleCollisions, coin, toggleCoin, grabbing, grabMode, held, grab, massOverrides, setMass, reports, asSet, doing, open, amount, setAmount, act, restart, resetSeq, setScriptInput, fixOverlap, setUp, settingUp, about };
}

/** `Omit` that keeps a union apart, so each message is held to its own fields. */
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
