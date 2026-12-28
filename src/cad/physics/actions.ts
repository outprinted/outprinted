import type { CompiledBody, CompiledPhysicsScene, DeclaredJoint, DeclaredProp, DeclaredReadout, DeclaredTrial, Measure, PhysicsTrialReport, TrialAction, Vec3 } from "./types";
import { furnish } from "./furniture";
import { eulerDegToQuat, rotateVecByQuat } from "./inertia";
import { SURFACE } from "./types";

/**
 * What the actions of Try it are, apart from the solver that plays them
 * (`sim.ts`): how much of what each one does, how that number is said, what is
 * read while it plays, what is said of how it went, and the actions a part is
 * given where its program declares none.
 */

/** The units numbers here are kept in. `degps` is said in turns a second. */
export type Unit = "deg" | "mm" | "N" | "Nm" | "mps" | "degps" | "turns";

/** A live number over the stage, as the solver has it now. Null where there is none to read. */
export interface Reading {
  id: string;
  label: string;
  measure: Measure | "custom";
  unit: Unit | (string & {});
  value: number | null;
  /** What the thing it is read of has fallen off, where it has: how far it goes from there is no news of the part. */
  off?: string;
}

/** A reading as it is shown: its number, or in words that there is none any more. */
export const sayReading = ({ value, unit, off }: Reading) => (off ? `Off the ${off}` : value === null ? "–" : readNumber(value, unit));

type AmountField = "forceN" | "torqueNm" | "targetDeg" | "targetMm" | "speed";

/** What a person sets of each action, what it is where the program says nothing, and what its slider is called. */
const AMOUNTS: Record<Exclude<TrialAction, "drive">, { field: AmountField; unit: Unit; without: number; label: string }> = {
  drop: { field: "targetMm", unit: "mm", without: 0, label: "Height" },
  lift: { field: "targetMm", unit: "mm", without: 80, label: "How high" },
  push: { field: "forceN", unit: "N", without: 1, label: "How hard" },
  pull: { field: "forceN", unit: "N", without: 1, label: "How hard" },
  press: { field: "forceN", unit: "N", without: 5, label: "How hard" },
  turn: { field: "torqueNm", unit: "Nm", without: 0.08, label: "How hard" },
  tilt: { field: "targetDeg", unit: "deg", without: 20, label: "Tilt angle" },
  bump: { field: "forceN", unit: "N", without: 1, label: "How hard" },
  shake: { field: "targetMm", unit: "mm", without: 8, label: "How far" },
  slide: { field: "targetMm", unit: "mm", without: 60, label: "How far" },
  spin: { field: "speed", unit: "degps", without: 720, label: "How fast" },
};

const amountKind = (t: DeclaredTrial) =>
  t.action === "drive" ? { field: t.targetMm != null ? ("targetMm" as const) : ("targetDeg" as const), unit: t.targetMm != null ? ("mm" as const) : ("deg" as const), without: 0, label: "How far" } : AMOUNTS[t.action];

/** How much of its action `t` does, in the unit it is said in. */
export function amountOf(t: DeclaredTrial): { value: number; unit: Unit } {
  const { field, unit, without } = amountKind(t);
  return { value: t[field] ?? (t.action === "turn" ? t.forceN : t.action === "press" ? t.torqueNm : undefined) ?? without, unit };
}

/** Which way the slider of `t` counts: a lid that opens to -100° is set from 0 to 100, as whoever opens it would say it. */
const wayOf = (t: DeclaredTrial) => (t.slider && t.slider.min >= 0 && amountOf(t).value < 0 ? -1 : 1);

/** `t` doing `value` of its action instead, as its slider was left. */
export const withAmount = (t: DeclaredTrial, value: number): DeclaredTrial => ({ ...t, [amountKind(t).field]: wayOf(t) * value });

/** The slider of `t`, where it has one: its name and ends, the steps it moves in, and what it stands at. */
export function sliderOf(t: DeclaredTrial): { label: string; min: number; max: number; step: number; value: number; unit: Unit } | null {
  if (!t.slider) return null;
  const { value, unit } = amountOf(t);
  const span = t.slider.max - t.slider.min;
  return { label: t.slider.label || amountKind(t).label, min: t.slider.min, max: t.slider.max, step: unit === "deg" && span >= 10 ? 1 : 10 ** Math.floor(Math.log10(span / 40)), value: wayOf(t) * value, unit };
}

/** Whether `amount` is what the program sets `trial` to: the nearest its slider can be put back to it counts, as that may stand between two of its steps. */
export function isAsDeclared(trial: DeclaredTrial, amount: number): boolean {
  const slider = sliderOf(trial);
  return !slider || Math.abs(amount - slider.value) <= slider.step / 2 + 1e-9;
}

const digits = (v: number, n: number) => v.toFixed(n).replace(/^-(0(\.0+)?)$/, "$1");

/** A number with its unit, as short as says it: "11°", "0.7 m/s", "2.7". */
export function sayNumber(value: number, unit: Unit): string {
  const size = Math.abs(value);
  switch (unit) {
    case "deg":
      return `${digits(value, 0)}°`;
    case "mm":
      return size >= 1000 ? `${digits(value / 1000, 2)} m` : `${digits(value, size < 10 ? 1 : 0)} mm`;
    case "N":
      return `${digits(value, size < 1 ? 2 : size < 20 ? 1 : 0)} N`;
    case "Nm":
      return size < 0.1 ? `${digits(value * 1000, 0)} N·mm` : `${digits(value, 2)} N·m`;
    case "mps":
      return `${digits(value, size < 0.1 ? 2 : 1)} m/s`;
    case "degps":
      return `${digits(value / 360, 1)} turns/s`;
    case "turns":
      return digits(value, 1);
  }
}

/** The same read live, where it changes: always in the one unit and to as many decimals, so that only its digits move. */
function readNumber(value: number, unit: Unit | (string & {})): string {
  switch (unit) {
    case "mm":
      return `${digits(value, 1)} mm`;
    case "N":
      return `${digits(value, 1)} N`;
    case "Nm":
      return `${digits(value, 3)} N·m`;
    case "mps":
      return `${digits(value, 2)} m/s`;
    case "deg":
    case "degps":
    case "turns":
      return sayNumber(value, unit as Unit);
    default: {
      if (!unit && Number.isFinite(value) && Math.abs(value - Math.round(value)) < 1e-9) return digits(Math.round(value), 0);
      const n = Math.abs(value) >= 100 ? 0 : Math.abs(value) >= 10 ? 1 : 2;
      return unit ? `${digits(value, n)}${unit === "°" || unit === "%" ? "" : " "}${unit}` : digits(value, n);
    }
  }
}

export interface Target {
  body: CompiledBody | null;
  prop: DeclaredProp | null;
  joint: DeclaredJoint | null;
  /** Why there is none, where the program names one that is not there. */
  problem?: string;
}

const named = <T extends { id: string; label: string }>(list: readonly T[], ref: string): T | null => list.find((x) => x.id === ref) ?? list.find((x) => x.label.toLowerCase() === ref.toLowerCase()) ?? null;

/** The joint `ref` names, by its id or label or by the body it moves. */
export const jointNamed = (scene: CompiledPhysicsScene, ref: string): DeclaredJoint | null => scene.joints.find((j) => j.id === ref) ?? scene.joints.find((j) => j.child === ref) ?? named(scene.joints, ref) ?? scene.joints.find((j) => j.child === named(scene.bodies, ref)?.id) ?? null;

/** What a trial acts on: what it names, never another in its place, and the first body that is free to move where it names none. */
export function targetOf(scene: CompiledPhysicsScene, t: DeclaredTrial): Target {
  const none: Target = { body: null, prop: null, joint: null };
  if (t.targetError) return { ...none, problem: t.targetError };
  if (t.target == null) {
    const body = scene.bodies.find((b) => !b.fixed) ?? scene.bodies[0] ?? null;
    return { ...none, body, joint: body && (scene.joints.find((j) => j.child === body.id) ?? null) };
  }
  const missing = { ...none, problem: `Target "${t.target}" not found in physics scene` };
  if (!t.target.trim()) return missing;
  const joint = jointNamed(scene, t.target);
  const body = named(scene.bodies, t.target) ?? (joint && named(scene.bodies, joint.child));
  const prop = body || joint ? null : named(scene.props, t.target);
  return body || joint || prop ? { body, prop, joint } : missing;
}

/** The body everything `id` is jointed to hangs from. */
function rootOf(scene: Pick<CompiledPhysicsScene, "bodies">, id: string): string {
  let at = id;
  for (let up = scene.bodies.find((b) => b.id === at)?.parentId; up; up = scene.bodies.find((b) => b.id === at)?.parentId) at = up;
  return at;
}

/** The hinges a part rolls on: their axis lies level through the middle of what turns, which stands on the floor and may turn for ever. */
function wheelsOf(scene: Pick<CompiledPhysicsScene, "bodies" | "joints" | "floorZ">): DeclaredJoint[] {
  return scene.joints.filter((j) => {
    if (j.kind !== "hinge" || j.range || Math.abs(j.axis[2]) > 0.1) return false;
    const wheel = scene.bodies.find((b) => b.id === j.child);
    if (!wheel?.boxMm || scene.bodies.find((b) => b.id === rootOf(scene, j.child))?.fixed) return false;
    const off: Vec3 = [wheel.com[0] - j.anchor[0], wheel.com[1] - j.anchor[1], wheel.com[2] - j.anchor[2]];
    const along = off[0] * j.axis[0] + off[1] * j.axis[1] + off[2] * j.axis[2];
    return Math.hypot(off[0] - along * j.axis[0], off[1] - along * j.axis[1], off[2] - along * j.axis[2]) < 1.5 && wheel.boxMm[2] - scene.floorZ < 1;
  });
}

const wheelTurns = (scene: CompiledPhysicsScene, of: string): DeclaredReadout[] => {
  const wheel = wheelsOf(scene).find((j) => rootOf(scene, j.child) === rootOf(scene, of));
  return wheel ? [{ id: "auto:turns", label: "Wheel turns", measure: "turns", of: wheel.id }] : [];
};

/** What is read live while `t` plays: what the program declares, or the one or two numbers that say most about what is happening. */
export function readoutsFor(scene: CompiledPhysicsScene, t: DeclaredTrial | null): DeclaredReadout[] {
  if (scene.readouts.length || !t) return scene.readouts;
  const { body, prop, joint } = targetOf(scene, t);
  const on = body?.id ?? prop?.id;
  const reads = (measure: Measure, label: string, of = on): DeclaredReadout[] => (of ? [{ id: `auto:${measure}`, label, measure, of }] : []);
  const jointed = joint ? reads("joint", joint.label, joint.id) : [];
  const observed = t.observe ? jointNamed(scene, t.observe) : null;
  switch (t.action) {
    case "tilt": {
      // A base that is fixed is what leans, and what hangs in it is what is watched.
      const hung = body?.fixed ? (scene.bodies.find((b) => b.parentId === body.id) ?? scene.bodies.find((b) => !b.fixed)) : undefined;
      if (body?.fixed) return [...reads("tilt", `${body.label} tilt`, SURFACE), ...(hung ? [{ id: "auto:hung", label: `${hung.label} tilt`, measure: "tilt" as const, of: hung.id }] : [])];
      return [...reads("tilt", "Tilt", SURFACE), ...reads("distance", "Moved")];
    }
    case "push":
    case "pull": {
      const turns = on ? wheelTurns(scene, on) : [];
      return [...reads("speed", "Speed"), ...(turns.length ? turns : reads("distance", "Moved"))];
    }
    case "bump":
    case "shake":
      return [...reads("tilt", "Leans"), ...reads("distance", "Moved")];
    case "drop":
      return [...reads("height", "Height"), ...reads("force", "Pressed on")];
    case "lift":
      return [...reads("height", "Height"), ...reads("effort", "Lift force")];
    case "slide":
      return joint?.kind === "slide" ? jointed : [...reads("effort", "Push needed"), ...reads("distance", "Moved")];
    case "spin":
      return joint ? [...reads("turns", "Turns", joint.id), ...reads("speed", "Speed", joint.id)] : reads("turns", "Turns");
    case "press":
    case "turn":
    case "drive":
      if (!joint) return [...reads("effort", "Pressed with"), ...reads("tilt", "Leans")];
      return [...jointed, ...(observed ? [{ id: "auto:observed", label: observed.label, measure: "joint" as const, of: observed.id }] : [])];
  }
}

/** Where a joint stands, as it is said: one that only ever goes below zero is counted up from there, since which way its axis points is no one's business but the program's. */
export const jointSaid = (j: DeclaredJoint, v: number) => (j.range && j.range[1] <= 0 ? -v : v);

const at = (j: DeclaredJoint | null, v: number) => sayNumber(j ? jointSaid(j, v) : v, j?.kind === "slide" ? "mm" : "deg");

/** What the part is given to hold: not what stands on the floor beside it, nor what is fixed and needs no holding. */
export const givenToHold = (scene: Pick<CompiledPhysicsScene, "props">) => scene.props.filter((p) => !p.fixed && !p.standing);

/** Turns a raw identifier like `spin_rr` or `lidHinge` into spaced words without changing already-friendly labels. */
export function friendlyLabel(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed)) return trimmed || raw;
  return trimmed
    .replace(/([a-z0-9])([A-Z])/g, (_, a: string, b: string) => `${a} ${b.toLowerCase()}`)
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** A label inside a sentence: a "Phone Stand" is a phone stand, and an "M4 screw" or an "iPhone" stays as it is. */
const within = (label: string) => label.replace(/[\p{L}\d]+/gu, (word) => (/^\p{Lu}\p{Ll}*$/u.test(word) ? word.toLowerCase() : word));

/** Deduplicates repeated collision-excluded hardware labels in order, suffixing counts (`×16`) when repeated. */
export function summarizeExcludedLabels(labels: readonly string[]): string {
  const counts = new Map<string, number>();
  for (const raw of labels) {
    const label = raw.trim();
    if (!label) continue;
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  return [...counts.entries()].map(([label, n]) => (n > 1 ? `${label} ×${n}` : label)).join(", ");
}

/** True when the part declares no simulation script or trials of its own, leaving only actions worked out from its shape. */
export const isFallbackOnly = (scene: Pick<CompiledPhysicsScene, "script" | "trials">): boolean => !scene.script && !scene.trials.some((t) => !t.workedOut);

/** What Try it shows of a part, over its actions. */
export function whatItShows(scene: CompiledPhysicsScene): string {
  const named = (of: DeclaredProp[]) => (of.length === 1 ? `the ${within(of[0]!.label)}` : `${of.length} things`);
  const given = givenToHold(scene);
  const beside = scene.props.filter((p) => !p.fixed && p.standing);
  const with_ = [...(given.length ? [named(given)] : []), ...(beside.length ? [`${named(beside)} beside it`] : [])].join(" and ");
  const movable = scene.bodies.some((b) => !b.fixed) || scene.props.some((p) => !p.fixed);
  const hand = movable ? "drag a movable part, or click one to hold and position it" : "";
  if (scene.script) {
    return `${scene.joints.length ? "How it moves" : "How it behaves"} ${with_ ? `in use, with ${with_}` : "in a live simulation"}. Use the controls below${hand ? `, ${hand}` : ""}.`;
  }
  const lead = `${scene.joints.length ? "How it moves" : "How it stands"} ${with_ ? `in use, with ${with_}` : "when it is handled"}.`;
  if (scene.trials.length) return `${lead} Press an action${hand ? `, ${hand}` : ""}.`;
  if (hand) return `${lead} ${hand[0]!.toUpperCase()}${hand.slice(1)}.`;
  return lead;
}

/** Whether a prop is given at a lean: its own up more than 20° off the room's. */
const leansAsGiven = (p: DeclaredProp) => rotateVecByQuat(eulerDegToQuat(p.eulerDeg), [0, 0, 1])[2] < Math.cos(Math.PI / 9);

/** What happened, in a sentence, from what was measured. */
export function sayResult(scene: CompiledPhysicsScene, t: DeclaredTrial, r: Omit<PhysicsTrialReport, "said">): string {
  const { joint, body, prop } = targetOf(scene, t);
  const on = body?.id ?? prop?.id;
  const rolls = !!on && wheelTurns(scene, on).length > 0;
  const moved = r.maxDisplacementMm < 1 ? "stays where it is" : `${rolls ? "rolls" : "moves"} ${sayNumber(r.maxDisplacementMm, "mm")}`;
  const edge = furnish(scene.setting, scene.laid.room)?.called ?? "floor";
  const falls = !!on && r.fell.includes(rootOf(scene, on));
  const others = r.fell.filter((id) => !on || id !== rootOf(scene, on));
  const over = r.toppled.filter((id) => !others.includes(id));
  const labelOf = (id: string | undefined) => within([...scene.bodies, ...scene.props].find((x) => x.id === id)?.label ?? "");
  const held =
    (over.length ? ` ${over.length === 1 ? `The ${labelOf(over[0])} tips` : `${over.length} things tip`} over.` : "") +
    (r.totalProps ? ` Holds ${r.retainedProps ?? 0} of ${r.totalProps}.` : "") +
    (others.length ? ` ${others.length === 1 ? `The ${labelOf(others[0])} falls` : `${others.length} things fall`} off the ${edge}.` : "");
  /** How what is said of it goes on, where that is over the edge. */
  const off = falls ? ` and falls off the ${edge}` : "";
  // What leans as it is given, a phone in its cradle, is not upright where it stays as it was.
  const stands = !(prop && leansAsGiven(prop)) && r.finalTiltDeg <= 45;
  const upright = r.maxDisplacementMm < 1 ? "" : r.cameOff ? " and comes off" : stands ? " and stays upright" : "";
  const how = r.tippedOver && !r.cameOff ? `It tips over${off}.` : undefined;
  const gone = falls ? ` It falls off the ${edge}.` : "";
  const fastest = r.peakSpeedMps >= 0.05 ? ` ${sayNumber(r.peakSpeedMps, "mps")} at its fastest.` : "";
  const far = Math.abs(r.jointMax ?? 0) >= Math.abs(r.jointMin ?? 0) ? (r.jointMax ?? 0) : (r.jointMin ?? 0);
  const jointGoes = joint && (r.stalled ? `Stops short: ${joint.label}` : joint.label.charAt(0).toUpperCase() + joint.label.slice(1));
  switch (t.action) {
    case "tilt":
      if (body?.fixed) return `Leans to ${sayNumber(r.leanDeg ?? 0, "deg")}.${held}`;
      if (r.tippedAtDeg !== undefined && r.tippedAtDeg < 1) return `Goes over as soon as it leans${off}.${held}`;
      if (r.tippedAtDeg !== undefined) return `Tips over at ${sayNumber(r.tippedAtDeg, "deg")}${off}.${held}`;
      if (r.slidAtDeg !== undefined) return `${rolls ? "Rolls" : "Slides"} away ${r.slidAtDeg < 1 ? "as soon as it leans" : `at ${sayNumber(r.slidAtDeg, "deg")}`}${r.tippedOver ? `${falls ? "," : " and"} tips over` : ""}${off}.${held}`;
      return `Stays put up to ${sayNumber(r.leanDeg ?? 0, "deg")}.${held}`;
    case "drop":
      // Not how hard it hits: that is over in as little time as the solver takes a step in, and is as large as the step is short.
      return `${falls ? `Falls off the ${edge}` : r.cameOff ? "Comes off" : r.tippedOver ? "Falls over" : `Lands and stays ${stands ? "upright" : "in place"}`}.${fastest}${held}`;
    case "lift":
      return `${how ?? (falls ? `It falls off the ${edge}.` : r.maxDisplacementMm < 1 ? "It does not come up." : `Comes up ${sayNumber(r.maxDisplacementMm, "mm")} and ${r.cameOff ? "does not go back" : "is put back"}.`)} It takes ${sayNumber(r.peakEffort ?? 0, "N")} to hold.${held}`;
    case "slide":
      if (joint?.kind === "slide") return `Slides from ${at(joint, r.jointMin ?? 0)} to ${at(joint, r.jointMax ?? 0)}.${held}`;
      return `${how ?? `It ${moved}${off}.`} The push took ${sayNumber(r.peakEffort ?? 0, "N")}.${held}`;
    case "push":
    case "pull":
    case "bump":
    case "shake":
      return `${how ?? `It ${moved}${off || upright}.`}${fastest}${held}`;
    case "spin":
      return `${how ?? `Goes round ${sayNumber(r.turns ?? Math.max(Math.abs(r.jointMin ?? 0), Math.abs(r.jointMax ?? 0)) / 360, "turns")} times${off}.`}${held}`;
    case "press":
    case "turn":
    case "drive":
      if (!joint) return `${how ?? `It ${moved}${off || upright}.`}${held}`;
      if (r.jointFinal === null || Math.abs(r.jointFinal - far) > 1.5) return `${jointGoes} goes to ${at(joint, far)}${r.jointFinal === null ? "" : ` and comes to rest at ${at(joint, r.jointFinal)}`}.${gone}${held}`;
      return `${jointGoes} goes to ${at(joint, r.jointFinal)}.${gone}${held}`;
  }
}

/** Size and weight cap for parts automatically given a Drop trial: kg and mm. */
const DROP_LIMIT = { kg: 2, mm: 500 };

/** Two figures of `v`: a force worked out from a weight is no more exact than that. */
const round2 = (v: number) => Number(v.toPrecision(2));

/** Builds a readable auto-generated joint trial name without repeating the action verb or exposing raw snake_case IDs. */
function jointActionName(verb: "Spin" | "Slide" | "Turn", joint: DeclaredJoint, child?: { label: string }): string {
  const base = friendlyLabel(joint.label);
  const dup = new RegExp(`^${verb}\\s+`, "i");
  const rest = dup.test(base) ? base.replace(dup, "").trim() : base;
  if (rest !== base && rest.length <= 3 && child?.label) {
    const bodyName = friendlyLabel(child.label);
    if (bodyName && bodyName.toLowerCase() !== base.toLowerCase()) return `${verb} ${bodyName}`;
  }
  return `${verb} ${rest || base}`;
}

/**
 * The actions a part is given where its program declares none: it is pushed
 * along if it rolls, tipped the way it falls soonest, bumped, dropped if compact
 * enough to pick up, and each joint is taken through its travel, with a loose base held steady.
 * Their forces come from its weight, so a
 * ring and a planter are pushed about as fast.
 * Scenes driven by a `sim.js` script provide their own interactive controls instead of auto-generated trials.
 */
export function workedOutTrials(scene: Pick<CompiledPhysicsScene, "bodies" | "joints" | "couplings" | "floorZ"> & { script?: CompiledPhysicsScene["script"] }): DeclaredTrial[] {
  if (scene.script) return [];
  const made: DeclaredTrial[] = [];
  const add = (name: string, action: TrialAction, over: Partial<DeclaredTrial>) =>
    made.push({ id: `worked_${made.length + 1}`, name, action, target: null, forceN: null, dir: null, torqueNm: null, durationMs: 70, settleMs: 800, runMs: 2200, workedOut: true, expect: null, ...over });

  const free = scene.bodies.filter((b) => !b.fixed && !b.parentId && !scene.joints.some((j) => j.child === b.id));
  const main = [...free].sort((a, b) => b.massG - a.massG)[0];
  if (main) {
    const whole = scene.bodies.filter((b) => rootOf(scene, b.id) === main.id);
    const kg = whole.reduce((sum, b) => sum + b.massG, 0) / 1000;
    const com = [0, 1, 2].map((k) => whole.reduce((sum, b) => sum + b.com[k]! * b.massG, 0) / (kg * 1000)) as Vec3;
    const boxes = whole.flatMap((b) => (b.boxMm ? [b.boxMm] : []));
    const lo = [0, 1, 2].map((k) => Math.min(...boxes.map((b) => b[k]!)));
    const hi = [0, 1, 2].map((k) => Math.max(...boxes.map((b) => b[k + 3]!)));
    const wheel = wheelsOf(scene).find((j) => rootOf(scene, j.child) === main.id);
    // The way it falls soonest: where its weight stands nearest to an edge of its foot.
    const ways: Array<[Vec3, number]> = [
      [[1, 0, 0], hi[0]! - com[0]],
      [[-1, 0, 0], com[0] - lo[0]!],
      [[0, 1, 0], hi[1]! - com[1]],
      [[0, -1, 0], com[1] - lo[1]!],
    ];
    const soonest = [...ways].sort((a, b) => a[1] - b[1]).map(([way]) => way);
    const falls = soonest[0]!;
    // Who does it stands before the part, where it is looked at from: they strike it away from them or aside, and never from behind.
    const away = soonest.find((way) => way[1] >= 0)!;
    const force = (mps: number, ms: number) => round2((kg * mps) / (ms / 1000));
    if (wheel) {
      const dir: Vec3 = [wheel.axis[1], -wheel.axis[0], 0].map((v) => v * (wheel.axis[1] < 0 ? -1 : 1)) as Vec3;
      const n = force(0.5, 200);
      add("Push it along", "push", { target: main.id, dir, forceN: n, durationMs: 200, runMs: 2600, slider: { label: "How hard", min: 0, max: round2(n * 3) } });
      add("Tilt it", "tilt", { target: main.id, dir, targetDeg: 10, runMs: 2600, slider: { label: "Tilt angle", min: 0, max: 30 } });
    } else {
      add("Tilt it", "tilt", { target: main.id, dir: falls, targetDeg: 20, slider: { label: "Tilt angle", min: 0, max: 45 } });
    }
    const n = force(0.25, 40);
    const side = away.map((v, k) => (v ? (v > 0 ? lo[k]! : hi[k]!) : com[k]!)) as Vec3;
    add("Bump it", "bump", { target: main.id, dir: away, forceN: n, durationMs: 40, at: [side[0], side[1], Math.min(hi[2]! - 1, lo[2]! + (hi[2]! - lo[2]!) * 0.7)], slider: { label: "How hard", min: 0, max: round2(n * 4) } });
    if (kg <= DROP_LIMIT.kg && hi.every((v, k) => v - lo[k]! <= DROP_LIMIT.mm)) add("Drop it", "drop", { target: main.id, targetMm: 100, settleMs: 0, runMs: 1800, slider: { label: "Height", min: 0, max: 300 } });
  }

  const wheels = new Set(wheelsOf(scene).map((j) => j.id));
  const follows = new Set(scene.couplings.filter((c) => !c.error).map((c) => c.follower));
  for (const j of scene.joints.filter((j) => j.kind !== "ball" && !wheels.has(j.id) && !follows.has(j.id)).slice(0, 4)) {
    const moved = scene.bodies.find((b) => b.id === j.child);
    const heavy = ((moved?.massG ?? 10) / 1000) * 9.81;
    const base = scene.bodies.find((b) => b.id === rootOf(scene, j.child));
    const steady = base && !base.fixed && base.id !== j.child ? { steady: base.id } : {};
    if (j.kind === "hinge" && !j.range) {
      add(jointActionName("Spin", j, moved), "spin", { ...steady, target: j.id, speed: 540, durationMs: 700, runMs: 2600, slider: { label: "How fast", min: 90, max: 1440 } });
      continue;
    }
    const [from, to] = j.range ?? [0, 20];
    const end = Math.abs(to) >= Math.abs(from) ? to : from;
    const slider = to <= 0 ? { label: "How far", min: -to, max: -from } : { label: "How far", min: from, max: to };
    if (j.kind === "slide") {
      add(jointActionName("Slide", j, moved), "drive", { ...steady, target: j.id, targetMm: end, maxForceN: round2(heavy * 3 + 2 + Math.abs(j.stiffness * end) / 1000), speed: Math.max(20, Math.abs(end)), slider });
      continue;
    }
    const arm = moved ? Math.hypot(moved.com[0] - j.anchor[0], moved.com[1] - j.anchor[1], moved.com[2] - j.anchor[2]) / 1000 : 0.02;
    add(jointActionName("Turn", j, moved), "drive", { ...steady, target: j.id, targetDeg: end, maxTorqueNm: round2(heavy * arm * 3 + 0.02 + Math.abs(j.stiffness * end * Math.PI) / 180), speed: Math.max(60, Math.abs(end)), slider });
  }
  return made;
}
