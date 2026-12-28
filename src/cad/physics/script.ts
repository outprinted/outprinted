import quickjsVariant from "@jitl/quickjs-ng-wasmfile-release-sync";
import {
  newQuickJSWASMModuleFromVariant,
  newVariant,
  type QuickJSContext,
  type QuickJSHandle,
  type QuickJSRuntime,
  type QuickJSWASMModule,
} from "quickjs-emscripten-core";
import type { BodyTelemetry, JointTelemetry, Quat4, SimControl, SimDrawCmd, Vec3 } from "./types";

/**
 * Sandboxed QuickJS-NG WASM simulation runtime (`sim.js`) shared identically by
 * the browser Web Worker and headless Node `worker_threads`. Isolates each
 * script run inside a fresh bounded QuickJS runtime with deterministic clocks
 * and PRNG, synchronous-only hooks, interrupt watchdogs, per-tick buffered
 * actuation across adaptive substeps, full external-loading disclosure, and a
 * `qpos`/`qvel` honesty check.
 */

const SIM_PRNG_SEED = 0x5eed1234;
const MAX_OVERLAY_CMDS = 256;

const DEFAULT_DRAW_COLOR = "#38bdf8";
const MEMORY_LIMIT_BYTES = 32 * 1024 * 1024;
/** Fixed 64 MB WASM linear memory (initial == maximum so WebAssembly.Memory never grows and Emscripten heap views used by `vm.getLength` never detach). */
const WASM_MEMORY_PAGES = 1024;
/** 32 KB QuickJS stack cap (strictly below Emscripten's 64 KB WASM C stack) so runaway recursion or deep parsing raises a clean guest RangeError before overflowing WASM/host stack. */
const MAX_STACK_BYTES = 32 * 1024;
const DEFAULT_CALL_TIMEOUT_MS = 500;
const DEFAULT_STEP_TIMEOUT_MS = 150;
const INSPECT_TIMEOUT_MS = 25;
const MAX_LINE_POINTS = 4096;
const MAX_DECLARED_CHECKS = 32;
const MAX_SCHEDULE_EVENTS = 1024;
const MAX_READOUTS = 64;
const MAX_CONTROLS = 32;
const MAX_ID_LEN = 64;
const MAX_LABEL_LEN = 120;
const MAX_UNIT_LEN = 24;
const MAX_COLOR_LEN = 32;
const MAX_NOTE_LEN = 500;
const MAX_ERROR_LEN = 500;
const MAX_CHECK_NOTES = 16;

const ASYNC_NOT_SUPPORTED = "sim.js hooks must be synchronous (async functions / Promises are not supported)";
const GENERATOR_NOT_SUPPORTED = "sim.js hooks must be plain synchronous functions (generators are not supported)";
const CHECK_RETURN_CONTRACT = "Check must return true, false, or { passed: boolean, note?: string }";

const quickJsCache = new Map<string, Promise<QuickJSWASMModule>>();

/** Loads and caches the QuickJS-NG WASM module; pass `wasmUrl` in browser workers. */
export function loadQuickJs(wasmUrl?: string): Promise<QuickJSWASMModule> {
  const key = wasmUrl ?? "";
  let cached = quickJsCache.get(key);
  if (!cached) {
    const wasmMemory = new WebAssembly.Memory({ initial: WASM_MEMORY_PAGES, maximum: WASM_MEMORY_PAGES });
    const variant = newVariant(quickjsVariant, {
      wasmMemory,
      ...(wasmUrl ? { wasmLocation: wasmUrl } : {}),
    });
    cached = newQuickJSWASMModuleFromVariant(variant).catch((err) => {
      quickJsCache.delete(key);
      throw err;
    });
    quickJsCache.set(key, cached);
  }
  return cached;
}

export interface ScriptRuntimeOptions {
  /** Interrupt budget for compile, `init`, `schedule.run`, and `check` calls (default 500 ms). */
  callTimeoutMs?: number;
  /** Interrupt budget per `step(w)` tick (default 150 ms). */
  stepTimeoutMs?: number;
}

export interface SimBodyData {
  id: string;
  label: string;
  pos: Vec3;
  quat: Quat4;
  vel: Vec3;
  angvel: Vec3;
  up: Vec3;
  forward: Vec3;
  right: Vec3;
  mass: number;
  grabbed?: boolean;
}

export interface SimSiteView {
  name: string;
  pos: Vec3;
  mat: number[];
}

export interface SimJointView {
  id: string;
  kind: "hinge" | "slide" | "ball";
  q: number;
  qd: number;
  qDeg: number;
}

export interface SimTendonView {
  name: string;
  length: number;
  vel: number;
}

interface SimContactView {
  bodyA: string;
  bodyB: string;
  other: string;
  forceN: number;
  pos: Vec3;
  normal: Vec3;
}

interface ScriptCheckScheduleMeta {
  scheduleIndex: number;
  atMs: number;
  inputs?: Record<string, number | boolean>;
  hasRun: boolean;
}

interface ScriptCheckMeta {
  index: number;
  name: string;
  durationMs?: number;
  settleMs?: number;
  pose?: string | null;
  inputs?: Record<string, number | boolean>;
  schedule: ScriptCheckScheduleMeta[];
  hasCheck: boolean;
  invalidCheck: boolean;
}

interface ScriptCheckSummaryData {
  t: number;
  durationMs: number;
  readouts: Record<string, { label: string; value: number; unit: string }>;
  readoutStats: Record<string, { min: number; max: number; last: number }>;
  bodies: BodyTelemetry[];
  joints: JointTelemetry[];
  peakScriptForceN: number;
  peakScriptTorqueNm: number;
  peakActuatorForceN: number;
  peakActuatorTorqueNm: number;
  peakContactForceN: number;
  teleported: boolean;
  diverged: boolean;
}

interface ScriptCheckOutcome {
  passed: boolean;
  error?: string;
  notes: string[];
}

interface ScriptReadout {
  id: string;
  label: string;
  value: number;
  unit: string;
}

export interface BufferedBodyWrench {
  mjBody: number;
  forceN: Vec3;
  torqueNm: Vec3;
}

export interface BufferedJointTorque {
  dofAdr: number;
  effort: number;
}

export interface ScriptHost {
  readonly dt: number;
  readonly defaultGravity: Vec3;
  readonly defaultWind: Vec3;
  time(): number;
  grabbedBodyId?(): string | null;
  resolveBody(name: string): { mjBody: number; id: string; label: string; fixed: boolean } | null;
  readBody(mjBody: number, id: string, label: string): SimBodyData;
  bodyComM(mjBody: number): Vec3;
  rotateByBody(mjBody: number, v: Vec3): Vec3;
  readSite(name: string): SimSiteView | null;
  resolveJoint(name: string): { id: string; kind: "hinge" | "slide" | "ball"; dofAdr: number; qposAdr: number } | null;
  readJoint(name: string): SimJointView | null;
  readSensor(name: string): number | number[] | null;
  readTendon(name: string): SimTendonView | null;
  setCtrl(actuatorName: string, value: number): boolean;
  setEqActive(eqName: string, active: boolean): boolean;
  /** Rad or m; infinite is no stop that way. */
  setJointRange(jointName: string, min: number, max: number): boolean;
  setGravity(vec: Vec3): void;
  setWind(vec: Vec3): void;
  restoreEnvironment(): void;
  applyBufferedWrenches(wrenches: readonly BufferedBodyWrench[], jointTorques: readonly BufferedJointTorque[]): void;
  snapshotSolvedContacts(): Array<{ bodyA: string; bodyB: string; forceN: number; pos: Vec3; normal: Vec3 }>;
  snapshotQState(): void;
  didQStateChange(): boolean;
}

export interface ScriptRuntime {
  readonly compileError: string | null;
  readonly error: string | null;
  readonly hasStep: boolean;
  readonly teleported: boolean;
  readonly peakScriptForceN: number;
  readonly peakScriptTorqueNm: number;
  readonly peakActuatorForceN: number;
  readonly peakActuatorTorqueNm: number;
  readonly gravityOverride: Vec3 | null;
  readonly windOverride: Vec3 | null;
  readonly eqToggled: string[];
  readonly stopsSet: string[];
  hadIntervention(): boolean;
  resetAndInit(): void;
  beginTick(): void;
  runStep(): void;
  endTick(): void;
  applySubstepActuation(): void;
  recordActuatorEffort(forceN: number, torqueNm: number): void;
  captureSolvedContacts(): void;
  consumeEqDirty(): boolean;
  hadActuation(): boolean;
  setInput(id: string, value: number | boolean): void;
  getControls(): SimControl[];
  getOverlay(): SimDrawCmd[];
  getReadouts(): ScriptReadout[];
  getChecks(): ScriptCheckMeta[];
  getCheckAt(index: number): ScriptCheckMeta | undefined;
  getCheckNames(): string[];
  runScheduleEvent(checkIndex: number, scheduleIndex: number): void;
  evaluateCheck(checkIndex: number, summary: ScriptCheckSummaryData): ScriptCheckOutcome;
  dispose(): void;
}

function makeMulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function cross3(a: Vec3, b: Vec3): Vec3 {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

const activeDeadlines = new WeakMap<QuickJSRuntime, number[]>();

/** Runs `fn` with an interrupt deadline while preserving any enclosing outer deadline (restoring instead of clearing it on unwind). */
function withDeadline<T>(rt: QuickJSRuntime, budgetMs: number, fn: () => T): T {
  let stack = activeDeadlines.get(rt);
  if (!stack) {
    stack = [];
    activeDeadlines.set(rt, stack);
  }
  const prev = stack.length > 0 ? stack[stack.length - 1]! : Infinity;
  const deadline = Math.min(prev, Date.now() + budgetMs);
  stack.push(deadline);
  const install = (limit: number) => {
    rt.setInterruptHandler(() => Date.now() > limit);
  };
  install(deadline);
  try {
    return fn();
  } finally {
    stack.pop();
    if (stack.length > 0) {
      install(stack[stack.length - 1]!);
    } else {
      rt.removeInterruptHandler();
    }
  }
}

/** Detaches any V8 sliced-string backing memory without Node-only `Buffer` so browser workers never throw. */
function detachClip(s: string, maxLen: number): string {
  if (s.length <= maxLen) return s;
  return Array.from(s.slice(0, maxLen)).join("");
}

function isUndefined(vm: QuickJSContext, h: QuickJSHandle | undefined): boolean {
  return !h || vm.typeof(h) === "undefined";
}

function isBoolTrue(vm: QuickJSContext, h: QuickJSHandle): boolean {
  return vm.typeof(h) === "boolean" && vm.dump(h) === true;
}

function isBoolFalse(vm: QuickJSContext, h: QuickJSHandle): boolean {
  return vm.typeof(h) === "boolean" && vm.dump(h) === false;
}

/** Converts `h` to a host string capped to `maxLen` chars INSIDE QuickJS before crossing the WASM->V8 boundary so huge guest strings never allocate or retain host memory. */
function guestToString(vm: QuickJSContext, h: QuickJSHandle | undefined, maxLen = MAX_LABEL_LEN, helpers?: BootstrapHelpers): string {
  if (!h) return "";
  const t = vm.typeof(h);
  if (t === "undefined") return "undefined";
  if (t === "number") return detachClip(String(vm.getNumber(h)), maxLen);
  if (t === "boolean") return isBoolTrue(vm, h) ? "true" : "false";
  if (t === "symbol" || t === "unknown") return "";
  if (helpers) {
    const limitH = vm.newNumber(maxLen);
    let res;
    try {
      res = vm.callFunction(helpers.clipStrFn, vm.undefined, h, limitH);
    } finally {
      limitH.dispose();
    }
    if (res.error) {
      res.error.dispose();
      return "";
    }
    try {
      return vm.typeof(res.value) === "string" ? detachClip(vm.getString(res.value), maxLen) : "";
    } finally {
      res.value.dispose();
    }
  }
  try {
    return detachClip(vm.getString(h), maxLen);
  } catch {
    return "";
  }
}

function guestToNumber(vm: QuickJSContext, h: QuickJSHandle | undefined, helpers?: BootstrapHelpers): number {
  if (!h) return Number.NaN;
  const t = vm.typeof(h);
  if (t === "number") return vm.getNumber(h);
  if (t === "boolean") return isBoolTrue(vm, h) ? 1 : 0;
  if (t === "string") {
    if (helpers) {
      const res = vm.callFunction(helpers.toNumFn, vm.undefined, h);
      if (res.error) {
        res.error.dispose();
        return Number.NaN;
      }
      try {
        return vm.typeof(res.value) === "number" ? vm.getNumber(res.value) : Number.NaN;
      } finally {
        res.value.dispose();
      }
    }
    return Number(guestToString(vm, h, 64));
  }
  return Number.NaN;
}

function guestToBoolean(vm: QuickJSContext, helpers: BootstrapHelpers, h: QuickJSHandle | undefined): boolean {
  if (!h) return false;
  const t = vm.typeof(h);
  if (t === "undefined" || t === "unknown") return false;
  if (t === "boolean") return isBoolTrue(vm, h);
  if (t === "number") {
    const n = vm.getNumber(h);
    return n !== 0 && !Number.isNaN(n);
  }
  if (t === "string") return callBoolPredicate(vm, helpers.toBoolFn, h);
  if (t === "object" && isNull(vm, helpers, h)) return false;
  return true;
}

function formatGuestError(vm: QuickJSContext, errHandle: QuickJSHandle, helpers?: BootstrapHelpers): string {
  try {
    return withDeadline(vm.runtime, INSPECT_TIMEOUT_MS, () => {
      const t = vm.typeof(errHandle);
      if (t === "string") return guestToString(vm, errHandle, MAX_ERROR_LEN, helpers);
      if (t === "object") {
        const nameH = vm.getProp(errHandle, "name");
        const msgH = vm.getProp(errHandle, "message");
        try {
          const name = vm.typeof(nameH) === "string" ? guestToString(vm, nameH, MAX_ID_LEN, helpers) : "";
          const msg = vm.typeof(msgH) === "string" ? guestToString(vm, msgH, MAX_ERROR_LEN, helpers) : "";
          if (name === "InternalError" && msg === "interrupted") {
            return "Script execution timed out (interrupted)";
          }
          if (msg) return name && name !== "Error" ? `${name}: ${msg}` : msg;
          if (name) return name;
        } finally {
          msgH.dispose();
          nameH.dispose();
        }
      }
      return guestToString(vm, errHandle, MAX_ERROR_LEN, helpers) || "Script error";
    });
  } finally {
    if (errHandle.alive) errHandle.dispose();
  }
}

function isPromiseOrThenable(vm: QuickJSContext, helpers: BootstrapHelpers, handle: QuickJSHandle): boolean {
  const ps = vm.getPromiseState(handle);
  if (ps.type === "pending") return true;
  if (ps.type === "rejected") {
    ps.error.dispose();
    return true;
  }
  if (!ps.notAPromise) {
    ps.value.dispose();
    return true;
  }
  const t = vm.typeof(handle);
  if (t === "function" || (t === "object" && !isNull(vm, helpers, handle))) {
    const thenH = vm.getProp(handle, "then");
    try {
      return vm.typeof(thenH) === "function";
    } finally {
      thenH.dispose();
    }
  }
  return false;
}

function callBoolPredicate(vm: QuickJSContext, fn: QuickJSHandle, arg: QuickJSHandle): boolean {
  const res = vm.callFunction(fn, vm.undefined, arg);
  if (res.error) {
    throw new Error(formatGuestError(vm, res.error));
  }
  try {
    return isBoolTrue(vm, res.value);
  } finally {
    res.value.dispose();
  }
}

function isNull(vm: QuickJSContext, helpers: BootstrapHelpers, h: QuickJSHandle | undefined): boolean {
  return h !== undefined && vm.typeof(h) === "object" && callBoolPredicate(vm, helpers.isNullFn, h);
}

function isNonNullObject(vm: QuickJSContext, helpers: BootstrapHelpers, h: QuickJSHandle | undefined): h is QuickJSHandle {
  return h !== undefined && vm.typeof(h) === "object" && !callBoolPredicate(vm, helpers.isNullFn, h);
}

function guestToVec3(vm: QuickJSContext, helpers: BootstrapHelpers, h: QuickJSHandle | undefined): Vec3 | null {
  if (!isNonNullObject(vm, helpers, h)) return null;
  if (!callBoolPredicate(vm, helpers.isArrayFn, h)) return null;
  const len = vm.getLength(h);
  if (len === undefined || len < 3) return null;
  const h0 = vm.getProp(h, 0);
  const h1 = vm.getProp(h, 1);
  const h2 = vm.getProp(h, 2);
  try {
    const x = guestToNumber(vm, h0, helpers);
    const y = guestToNumber(vm, h1, helpers);
    const z = guestToNumber(vm, h2, helpers);
    return Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z) ? [x, y, z] : null;
  } finally {
    h2.dispose();
    h1.dispose();
    h0.dispose();
  }
}

function setOwnedProp(vm: QuickJSContext, obj: QuickJSHandle, key: string | number, val: QuickJSHandle): void {
  try {
    vm.setProp(obj, key, val);
  } finally {
    val.dispose();
  }
}

function hostToGuest(vm: QuickJSContext, val: unknown): QuickJSHandle {
  if (val === undefined) return vm.undefined;
  if (val === null) return vm.null;
  if (typeof val === "boolean") return val ? vm.true : vm.false;
  if (typeof val === "number") return vm.newNumber(val);
  if (typeof val === "string") return vm.newString(val);
  if (Array.isArray(val)) {
    const arr = vm.newArray();
    try {
      for (let i = 0; i < val.length; i++) {
        setOwnedProp(vm, arr, i, hostToGuest(vm, val[i]));
      }
      return arr;
    } catch (e) {
      arr.dispose();
      throw e;
    }
  }
  if (typeof val === "object") {
    const obj = vm.newObject();
    try {
      for (const [k, v] of Object.entries(val)) {
        setOwnedProp(vm, obj, k, hostToGuest(vm, v));
      }
      return obj;
    } catch (e) {
      obj.dispose();
      throw e;
    }
  }
  return vm.undefined;
}

function readOptionalInputs(vm: QuickJSContext, helpers: BootstrapHelpers, h: QuickJSHandle): Record<string, number | boolean> | undefined {
  if (!isNonNullObject(vm, helpers, h) || !callBoolPredicate(vm, helpers.isPlainObjectFn, h)) return undefined;
  const keysRes = vm.getOwnPropertyNames(h, { strings: true, numbersAsStrings: true, onlyEnumerable: true });
  if (keysRes.error) {
    keysRes.error.dispose();
    return undefined;
  }
  const keys = keysRes.value;
  try {
    const out: Record<string, number | boolean> = {};
    let hasAny = false;
    let count = 0;
    for (const keyH of keys) {
      if (count >= MAX_CONTROLS) break;
      const k = guestToString(vm, keyH, MAX_ID_LEN, helpers);
      const valH = vm.getProp(h, keyH);
      try {
        const vt = vm.typeof(valH);
        if (vt === "boolean") {
          out[k] = isBoolTrue(vm, valH);
          hasAny = true;
          count++;
        } else if (vt === "number") {
          const n = vm.getNumber(valH);
          if (Number.isFinite(n)) {
            out[k] = n;
            hasAny = true;
            count++;
          }
        }
      } finally {
        valH.dispose();
      }
    }
    return hasAny ? out : undefined;
  } finally {
    keys.dispose();
  }
}

/**
 * Installs deterministic `Math.random`, `Date`, and `performance` inside a
 * fresh QuickJS context and returns private intrinsic helpers captured before
 * guest code can tamper with globals.
 */
const SANDBOX_BOOTSTRAP = `
(function(__rand, __simMs) {
  const _isArray = Array.isArray;
  const _getProto = Object.getPrototypeOf;
  const _objProto = Object.prototype;
  const _String = String;
  const _strSlice = String.prototype.slice;
  const _Number = Number;
  const _Boolean = Boolean;
  const _apply = Reflect.apply;
  const OrigDate = Date;
  const _parse = OrigDate.parse.bind(OrigDate);
  const _utc = OrigDate.UTC.bind(OrigDate);
  const _reflectConstruct = Reflect.construct;

  Math.random = __rand;

  function SimDate(...args) {
    if (!new.target) return new OrigDate(Math.round(__simMs())).toString();
    if (args.length === 0) return _reflectConstruct(OrigDate, [Math.round(__simMs())], new.target);
    return _reflectConstruct(OrigDate, args, new.target);
  }
  SimDate.prototype = OrigDate.prototype;
  Object.defineProperty(OrigDate.prototype, "constructor", {
    value: SimDate,
    writable: true,
    configurable: true,
  });
  SimDate.now = () => Math.round(__simMs());
  SimDate.parse = _parse;
  SimDate.UTC = _utc;
  OrigDate.now = SimDate.now;
  Object.defineProperty(SimDate, "name", { value: "Date", configurable: true });
  globalThis.Date = SimDate;
  globalThis.performance = { now: () => __simMs() };

  function makeBodyView(id, label, px, py, pz, qw, qx, qy, qz, vx, vy, vz, wx, wy, wz, fx, fy, fz, rx, ry, rz, ux, uy, uz, mass, grabbed) {
    return {
      id,
      label,
      pos: [px, py, pz],
      quat: [qw, qx, qy, qz],
      vel: [vx, vy, vz],
      angvel: [wx, wy, wz],
      forward: [fx, fy, fz],
      right: [rx, ry, rz],
      up: [ux, uy, uz],
      mass,
      grabbed,
      worldPoint(p) {
        return [
          px + fx * p[0] + rx * p[1] + ux * p[2],
          py + fy * p[0] + ry * p[1] + uy * p[2],
          pz + fz * p[0] + rz * p[1] + uz * p[2],
        ];
      },
      worldVec(v) {
        return [
          fx * v[0] + rx * v[1] + ux * v[2],
          fy * v[0] + ry * v[1] + uy * v[2],
          fz * v[0] + rz * v[1] + uz * v[2],
        ];
      },
      localVec(v) {
        return [
          fx * v[0] + fy * v[1] + fz * v[2],
          rx * v[0] + ry * v[1] + rz * v[2],
          ux * v[0] + uy * v[1] + uz * v[2],
        ];
      },
    };
  }

  const _toStringTag = Object.prototype.toString;
  return {
    isNull: (x) => x === null,
    isArray: (x) => _isArray(x),
    isPlainObject: (x) => x !== null && typeof x === "object" && (_getProto(x) === _objProto || _getProto(x) === null),
    fnKind: (x) => _apply(_toStringTag, x, []),
    isGeneratorLike: (x) => x !== null && typeof x === "object" && typeof x.next === "function" && typeof x[Symbol.iterator] === "function",
    readProp: (o, k) => o[k],
    clipStr: (s, n) => {
      const str = _String(s);
      return str.length > n ? _apply(_strSlice, str, [0, n]) : str;
    },
    toNum: (x) => _Number(x),
    toBool: (x) => _Boolean(x),
    makeBodyView,
  };
})
`;

interface BootstrapHelpers {
  isNullFn: QuickJSHandle;
  isArrayFn: QuickJSHandle;
  isPlainObjectFn: QuickJSHandle;
  fnKindFn: QuickJSHandle;
  isGeneratorLikeFn: QuickJSHandle;
  readPropFn: QuickJSHandle;
  clipStrFn: QuickJSHandle;
  toNumFn: QuickJSHandle;
  toBoolFn: QuickJSHandle;
  makeBodyViewFn: QuickJSHandle;
}

function disposeBootstrapHelpers(helpers: BootstrapHelpers | null): void {
  if (!helpers) return;
  if (helpers.makeBodyViewFn.alive) helpers.makeBodyViewFn.dispose();
  if (helpers.toBoolFn.alive) helpers.toBoolFn.dispose();
  if (helpers.toNumFn.alive) helpers.toNumFn.dispose();
  if (helpers.clipStrFn.alive) helpers.clipStrFn.dispose();
  if (helpers.readPropFn.alive) helpers.readPropFn.dispose();
  if (helpers.isGeneratorLikeFn.alive) helpers.isGeneratorLikeFn.dispose();
  if (helpers.fnKindFn.alive) helpers.fnKindFn.dispose();
  if (helpers.isPlainObjectFn.alive) helpers.isPlainObjectFn.dispose();
  if (helpers.isArrayFn.alive) helpers.isArrayFn.dispose();
  if (helpers.isNullFn.alive) helpers.isNullFn.dispose();
}

function installSandboxGlobals(
  vm: QuickJSContext,
  nextRand: () => number,
  getSimTimeMs: () => number,
): BootstrapHelpers {
  const bootEval = vm.evalCode(SANDBOX_BOOTSTRAP, "<sandbox-bootstrap>", { type: "global" });
  if (bootEval.error) throw new Error(formatGuestError(vm, bootEval.error));
  const bootFn = bootEval.value;
  const randFn = vm.newFunction("__rand", () => vm.newNumber(nextRand()));
  const simMsFn = vm.newFunction("__simMs", () => vm.newNumber(getSimTimeMs()));
  let helpersH: QuickJSHandle | null = null;
  let isNullFn: QuickJSHandle | null = null;
  let isArrayFn: QuickJSHandle | null = null;
  let isPlainObjectFn: QuickJSHandle | null = null;
  let fnKindFn: QuickJSHandle | null = null;
  let isGeneratorLikeFn: QuickJSHandle | null = null;
  let readPropFn: QuickJSHandle | null = null;
  let clipStrFn: QuickJSHandle | null = null;
  let toNumFn: QuickJSHandle | null = null;
  let toBoolFn: QuickJSHandle | null = null;
  let makeBodyViewFn: QuickJSHandle | null = null;
  try {
    const callRes = vm.callFunction(bootFn, vm.undefined, randFn, simMsFn);
    if (callRes.error) throw new Error(formatGuestError(vm, callRes.error));
    helpersH = callRes.value;
    isNullFn = vm.getProp(helpersH, "isNull");
    isArrayFn = vm.getProp(helpersH, "isArray");
    isPlainObjectFn = vm.getProp(helpersH, "isPlainObject");
    fnKindFn = vm.getProp(helpersH, "fnKind");
    isGeneratorLikeFn = vm.getProp(helpersH, "isGeneratorLike");
    readPropFn = vm.getProp(helpersH, "readProp");
    clipStrFn = vm.getProp(helpersH, "clipStr");
    toNumFn = vm.getProp(helpersH, "toNum");
    toBoolFn = vm.getProp(helpersH, "toBool");
    makeBodyViewFn = vm.getProp(helpersH, "makeBodyView");
    return {
      isNullFn,
      isArrayFn,
      isPlainObjectFn,
      fnKindFn,
      isGeneratorLikeFn,
      readPropFn,
      clipStrFn,
      toNumFn,
      toBoolFn,
      makeBodyViewFn,
    };
  } catch (e) {
    if (makeBodyViewFn?.alive) makeBodyViewFn.dispose();
    if (toBoolFn?.alive) toBoolFn.dispose();
    if (toNumFn?.alive) toNumFn.dispose();
    if (clipStrFn?.alive) clipStrFn.dispose();
    if (readPropFn?.alive) readPropFn.dispose();
    if (isGeneratorLikeFn?.alive) isGeneratorLikeFn.dispose();
    if (fnKindFn?.alive) fnKindFn.dispose();
    if (isPlainObjectFn?.alive) isPlainObjectFn.dispose();
    if (isArrayFn?.alive) isArrayFn.dispose();
    if (isNullFn?.alive) isNullFn.dispose();
    throw e;
  } finally {
    if (helpersH?.alive) helpersH.dispose();
    simMsFn.dispose();
    randFn.dispose();
    bootFn.dispose();
  }
}

function assertSyncPlainFunction(vm: QuickJSContext, helpers: BootstrapHelpers, fnH: QuickJSHandle, name: string): void {
  const res = vm.callFunction(helpers.fnKindFn, vm.undefined, fnH);
  if (res.error) {
    throw new Error(formatGuestError(vm, res.error, helpers));
  }
  const tag = vm.getString(res.value);
  res.value.dispose();
  if (tag === "[object AsyncFunction]" || tag === "[object AsyncGeneratorFunction]") {
    throw new Error(`${ASYNC_NOT_SUPPORTED} (${name})`);
  }
  if (tag === "[object GeneratorFunction]") {
    throw new Error(`${GENERATOR_NOT_SUPPORTED} (${name})`);
  }
}

interface ExtractedExports {
  initFn: QuickJSHandle | null;
  stepFn: QuickJSHandle | null;
  checksHandle: QuickJSHandle | null;
  checkMetas: ScriptCheckMeta[];
}

function extractCheckMetas(
  vm: QuickJSContext,
  checksHandle: QuickJSHandle,
  helpers: BootstrapHelpers,
): ScriptCheckMeta[] {
  const rawLen = vm.getLength(checksHandle);
  if (rawLen === undefined) {
    throw new Error("sim.js exported checks array length could not be read");
  }
  if (rawLen > MAX_DECLARED_CHECKS) {
    throw new Error(`sim.js declares ${rawLen} checks; at most ${MAX_DECLARED_CHECKS} are allowed`);
  }
  const len = rawLen;
  const out: ScriptCheckMeta[] = [];
  for (let i = 0; i < len; i++) {
    const itemH = vm.getProp(checksHandle, i);
    try {
      if (!isNonNullObject(vm, helpers, itemH)) {
        out.push({
          index: i,
          name: `check_${i + 1}`,
          schedule: [],
          hasCheck: false,
          invalidCheck: false,
        });
        continue;
      }
      const nameH = vm.getProp(itemH, "name");
      const durH = vm.getProp(itemH, "durationMs");
      const settleH = vm.getProp(itemH, "settleMs");
      const poseH = vm.getProp(itemH, "pose");
      const inputsH = vm.getProp(itemH, "inputs");
      const schedH = vm.getProp(itemH, "schedule");
      const checkH = vm.getProp(itemH, "check");
      try {
        const rawName = vm.typeof(nameH) === "string" ? guestToString(vm, nameH, MAX_LABEL_LEN, helpers) : "";
        const name = rawName || `check_${i + 1}`;
        const durVal = vm.typeof(durH) === "number" ? vm.getNumber(durH) : Number.NaN;
        const settleVal = vm.typeof(settleH) === "number" ? vm.getNumber(settleH) : Number.NaN;
        const pose =
          vm.typeof(poseH) === "string"
            ? guestToString(vm, poseH, MAX_ID_LEN, helpers)
            : isNull(vm, helpers, poseH)
              ? null
              : undefined;
        const inputs = readOptionalInputs(vm, helpers, inputsH);

        const schedule: ScriptCheckScheduleMeta[] = [];
        if (isNonNullObject(vm, helpers, schedH) && callBoolPredicate(vm, helpers.isArrayFn, schedH)) {
          const rawSLen = vm.getLength(schedH);
          if (rawSLen === undefined) {
            throw new Error(`sim.js check "${name}" schedule length could not be read`);
          }
          if (rawSLen > MAX_SCHEDULE_EVENTS) {
            throw new Error(`sim.js check "${name}" has ${rawSLen} schedule events; at most ${MAX_SCHEDULE_EVENTS} are allowed`);
          }
          for (let j = 0; j < rawSLen; j++) {
            const evH = vm.getProp(schedH, j);
            try {
              if (!isNonNullObject(vm, helpers, evH)) continue;
              const atH = vm.getProp(evH, "atMs");
              const evInputsH = vm.getProp(evH, "inputs");
              const runH = vm.getProp(evH, "run");
              try {
                const atMs = guestToNumber(vm, atH, helpers);
                if (!Number.isFinite(atMs) || atMs < 0) continue;
                const evInputs = readOptionalInputs(vm, helpers, evInputsH);
                const hasRun = vm.typeof(runH) === "function";
                schedule.push({
                  scheduleIndex: j,
                  atMs,
                  ...(evInputs ? { inputs: evInputs } : {}),
                  hasRun,
                });
              } finally {
                runH.dispose();
                evInputsH.dispose();
                atH.dispose();
              }
            } finally {
              evH.dispose();
            }
          }
        }

        const checkType = vm.typeof(checkH);
        const hasCheck = checkType === "function";
        const invalidCheck = checkType !== "undefined" && !hasCheck;

        out.push({
          index: i,
          name,
          ...(Number.isFinite(durVal) ? { durationMs: durVal } : {}),
          ...(Number.isFinite(settleVal) ? { settleMs: settleVal } : {}),
          ...(pose !== undefined ? { pose } : {}),
          ...(inputs ? { inputs } : {}),
          schedule,
          hasCheck,
          invalidCheck,
        });
      } finally {
        checkH.dispose();
        schedH.dispose();
        inputsH.dispose();
        poseH.dispose();
        settleH.dispose();
        durH.dispose();
        nameH.dispose();
      }
    } finally {
      itemH.dispose();
    }
  }
  return out;
}

function evalAndExtractModule(
  rt: QuickJSRuntime,
  vm: QuickJSContext,
  source: string,
  helpers: BootstrapHelpers,
  callTimeoutMs: number,
): ExtractedExports {
  const evalRes = withDeadline(rt, callTimeoutMs, () => vm.evalCode(source, "sim.js", { type: "module" }));
  if (evalRes.error) {
    throw new Error(formatGuestError(vm, evalRes.error, helpers));
  }
  const nsH = evalRes.value;
  const picked: {
    initFn: QuickJSHandle | null;
    stepFn: QuickJSHandle | null;
    checksHandle: QuickJSHandle | null;
  } = { initFn: null, stepFn: null, checksHandle: null };
  try {
    const isAsync = withDeadline(rt, INSPECT_TIMEOUT_MS, () => isPromiseOrThenable(vm, helpers, nsH) || rt.hasPendingJob());
    if (isAsync) {
      throw new Error(ASYNC_NOT_SUPPORTED);
    }

    withDeadline(rt, callTimeoutMs, () => {
      const defH = vm.getProp(nsH, "default");
      try {
        const defObj = isNonNullObject(vm, helpers, defH) ? defH : null;

        const pickExport = (key: string): QuickJSHandle => {
          const direct = vm.getProp(nsH, key);
          if (!isUndefined(vm, direct) || !defObj) return direct;
          direct.dispose();
          return vm.getProp(defObj, key);
        };

        const rawInit = pickExport("init");
        if (!isUndefined(vm, rawInit)) {
          if (vm.typeof(rawInit) !== "function") {
            rawInit.dispose();
            throw new Error("sim.js export `init` must be a function");
          }
          try {
            assertSyncPlainFunction(vm, helpers, rawInit, "init");
          } catch (e) {
            rawInit.dispose();
            throw e;
          }
          picked.initFn = rawInit;
        } else {
          rawInit.dispose();
        }

        const rawStep = pickExport("step");
        if (!isUndefined(vm, rawStep)) {
          if (vm.typeof(rawStep) !== "function") {
            rawStep.dispose();
            throw new Error("sim.js export `step` must be a function");
          }
          try {
            assertSyncPlainFunction(vm, helpers, rawStep, "step");
          } catch (e) {
            rawStep.dispose();
            throw e;
          }
          picked.stepFn = rawStep;
        } else {
          rawStep.dispose();
        }

        const rawChecks = pickExport("checks");
        if (!isUndefined(vm, rawChecks)) {
          if (!callBoolPredicate(vm, helpers.isArrayFn, rawChecks)) {
            rawChecks.dispose();
            throw new Error("sim.js export `checks` must be an array");
          }
          picked.checksHandle = rawChecks;
        } else {
          rawChecks.dispose();
        }
      } finally {
        defH.dispose();
      }
    });

    const checkMetas = picked.checksHandle
      ? withDeadline(rt, callTimeoutMs, () => extractCheckMetas(vm, picked.checksHandle!, helpers))
      : [];

    return {
      initFn: picked.initFn,
      stepFn: picked.stepFn,
      checksHandle: picked.checksHandle,
      checkMetas,
    };
  } catch (e) {
    if (picked.checksHandle?.alive) picked.checksHandle.dispose();
    if (picked.stepFn?.alive) picked.stepFn.dispose();
    if (picked.initFn?.alive) picked.initFn.dispose();
    throw e;
  } finally {
    if (nsH.alive) nsH.dispose();
  }
}

interface VmInstance {
  rt: QuickJSRuntime;
  vm: QuickJSContext;
  helpers: BootstrapHelpers;
  stateHandle: QuickJSHandle;
  worldHandle: QuickJSHandle;
  readFns: Record<string, QuickJSHandle>;
  initFn: QuickJSHandle | null;
  stepFn: QuickJSHandle | null;
  checksHandle: QuickJSHandle | null;
}

export function createScriptRuntime(
  source: string,
  qjs: QuickJSWASMModule,
  host: ScriptHost,
  opts?: ScriptRuntimeOptions,
): ScriptRuntime {
  const callTimeoutMs = opts?.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
  const stepTimeoutMs = opts?.stepTimeoutMs ?? DEFAULT_STEP_TIMEOUT_MS;

  let prng = makeMulberry32(SIM_PRNG_SEED);
  let activeVm: VmInstance | null = null;
  let compileError: string | null = null;
  let runtimeError: string | null = null;
  let checkMetas: ScriptCheckMeta[] = [];
  let hasStep = false;
  let compiledOnce = false;

  let tick = 0;
  let tickPrepared = false;
  let teleported = false;
  let peakScriptForceN = 0;
  let peakScriptTorqueNm = 0;
  let peakActuatorForceN = 0;
  let peakActuatorTorqueNm = 0;
  let gravityOverride: Vec3 | null = null;
  let gravityOverrideDiff = 0;
  let windOverride: Vec3 | null = null;
  let windOverrideMag = 0;
  const eqToggledSet = new Set<string>();
  const stopsSet = new Set<string>();
  let eqDirty = false;
  let actuationThisTick = false;

  const controls = new Map<string, SimControl>();
  const controlValues = new Map<string, number | boolean>();
  const momentaryClicks = new Set<string>();
  const readouts = new Map<string, ScriptReadout>();
  let overlay: SimDrawCmd[] = [];

  let bufferedWrenches: BufferedBodyWrench[] = [];
  let bufferedJointTorques: BufferedJointTorque[] = [];
  const tickNetForceByBody = new Map<number, Vec3>();
  const tickNetTorqueByBody = new Map<number, Vec3>();
  let cachedContacts: Array<{ bodyA: string; bodyB: string; forceN: number; pos: Vec3; normal: Vec3 }> = [];

  function disposeVm() {
    if (!activeVm) return;
    const inst = activeVm;
    activeVm = null;
    if (inst.checksHandle?.alive) inst.checksHandle.dispose();
    if (inst.stepFn?.alive) inst.stepFn.dispose();
    if (inst.initFn?.alive) inst.initFn.dispose();
    for (const fnH of Object.values(inst.readFns)) {
      if (fnH.alive) fnH.dispose();
    }
    if (inst.worldHandle.alive) inst.worldHandle.dispose();
    if (inst.stateHandle.alive) inst.stateHandle.dispose();
    disposeBootstrapHelpers(inst.helpers);
    if (inst.vm.alive) inst.vm.dispose();
    if (inst.rt.alive) inst.rt.dispose();
  }

  function recordForcePeak(mjBody: number, f: Vec3) {
    const callMag = Math.hypot(f[0], f[1], f[2]);
    const prev = tickNetForceByBody.get(mjBody);
    const net: Vec3 = prev ? [prev[0] + f[0], prev[1] + f[1], prev[2] + f[2]] : [f[0], f[1], f[2]];
    tickNetForceByBody.set(mjBody, net);
    const netMag = Math.hypot(net[0], net[1], net[2]);
    if (callMag > peakScriptForceN) peakScriptForceN = callMag;
    if (netMag > peakScriptForceN) peakScriptForceN = netMag;
  }

  function recordTorquePeak(mjBody: number, tau: Vec3) {
    const callMag = Math.hypot(tau[0], tau[1], tau[2]);
    const prev = tickNetTorqueByBody.get(mjBody);
    const net: Vec3 = prev ? [prev[0] + tau[0], prev[1] + tau[1], prev[2] + tau[2]] : [tau[0], tau[1], tau[2]];
    tickNetTorqueByBody.set(mjBody, net);
    const netMag = Math.hypot(net[0], net[1], net[2]);
    if (callMag > peakScriptTorqueNm) peakScriptTorqueNm = callMag;
    if (netMag > peakScriptTorqueNm) peakScriptTorqueNm = netMag;
  }

  function pushOverlay(cmd: SimDrawCmd) {
    if (overlay.length >= MAX_OVERLAY_CMDS) return;
    overlay.push(cmd);
  }

  function applyWorldForce(bodyName: string, f: Vec3, worldPointM?: Vec3 | null) {
    const resolved = host.resolveBody(bodyName);
    if (!resolved || resolved.fixed) return;
    let tau: Vec3 = [0, 0, 0];
    if (worldPointM) {
      const com = host.bodyComM(resolved.mjBody);
      const r: Vec3 = [worldPointM[0] - com[0], worldPointM[1] - com[1], worldPointM[2] - com[2]];
      tau = cross3(r, f);
    }
    bufferedWrenches.push({ mjBody: resolved.mjBody, forceN: f, torqueNm: tau });
    recordForcePeak(resolved.mjBody, f);
    if (tau[0] || tau[1] || tau[2]) recordTorquePeak(resolved.mjBody, tau);
    actuationThisTick = true;
  }

  function applyWorldTorque(bodyName: string, tau: Vec3) {
    const resolved = host.resolveBody(bodyName);
    if (!resolved || resolved.fixed) return;
    bufferedWrenches.push({ mjBody: resolved.mjBody, forceN: [0, 0, 0], torqueNm: tau });
    recordTorquePeak(resolved.mjBody, tau);
    actuationThisTick = true;
  }

  function queryContacts(bodyName?: string): SimContactView[] {
    if (bodyName === undefined) {
      return cachedContacts.map((c) => ({
        bodyA: c.bodyA,
        bodyB: c.bodyB,
        other: c.bodyB,
        forceN: c.forceN,
        pos: [c.pos[0], c.pos[1], c.pos[2]],
        normal: [c.normal[0], c.normal[1], c.normal[2]],
      }));
    }
    const resolved = host.resolveBody(bodyName);
    const targetId = resolved ? resolved.id : bodyName;
    const out: SimContactView[] = [];
    for (const c of cachedContacts) {
      if (c.bodyA !== targetId && c.bodyB !== targetId) continue;
      out.push({
        bodyA: c.bodyA,
        bodyB: c.bodyB,
        other: c.bodyA === targetId ? c.bodyB : c.bodyA,
        forceN: c.forceN,
        pos: [c.pos[0], c.pos[1], c.pos[2]],
        normal: [c.normal[0], c.normal[1], c.normal[2]],
      });
    }
    return out;
  }

  function buildBodyViewHandle(vm: QuickJSContext, makeBodyViewFn: QuickJSHandle, b: SimBodyData): QuickJSHandle {
    const args: QuickJSHandle[] = [
      vm.newString(b.id),
      vm.newString(b.label),
      vm.newNumber(b.pos[0]),
      vm.newNumber(b.pos[1]),
      vm.newNumber(b.pos[2]),
      vm.newNumber(b.quat[0]),
      vm.newNumber(b.quat[1]),
      vm.newNumber(b.quat[2]),
      vm.newNumber(b.quat[3]),
      vm.newNumber(b.vel[0]),
      vm.newNumber(b.vel[1]),
      vm.newNumber(b.vel[2]),
      vm.newNumber(b.angvel[0]),
      vm.newNumber(b.angvel[1]),
      vm.newNumber(b.angvel[2]),
      vm.newNumber(b.forward[0]),
      vm.newNumber(b.forward[1]),
      vm.newNumber(b.forward[2]),
      vm.newNumber(b.right[0]),
      vm.newNumber(b.right[1]),
      vm.newNumber(b.right[2]),
      vm.newNumber(b.up[0]),
      vm.newNumber(b.up[1]),
      vm.newNumber(b.up[2]),
      vm.newNumber(b.mass),
      b.grabbed ? vm.true : vm.false,
    ];
    try {
      const res = vm.callFunction(makeBodyViewFn, vm.undefined, args);
      if (res.error) throw new Error(formatGuestError(vm, res.error));
      return res.value;
    } finally {
      for (const a of args) a.dispose();
    }
  }

  function readOptProp(vm: QuickJSContext, helpers: BootstrapHelpers, optsH: QuickJSHandle | undefined, key: string): QuickJSHandle | null {
    if (!isNonNullObject(vm, helpers, optsH)) return null;
    const keyH = vm.newString(key);
    let res;
    try {
      res = vm.callFunction(helpers.readPropFn, vm.undefined, optsH, keyH);
    } finally {
      keyH.dispose();
    }
    if (res.error) throw new Error(formatGuestError(vm, res.error, helpers));
    const h = res.value;
    if (isUndefined(vm, h)) {
      h.dispose();
      return null;
    }
    return h;
  }

  function buildGuestWorld(
    vm: QuickJSContext,
    helpers: BootstrapHelpers,
    stateHandle: QuickJSHandle,
  ): { worldHandle: QuickJSHandle; readFns: Record<string, QuickJSHandle> } {
    const worldHandle = vm.newObject();
    const readFns: Record<string, QuickJSHandle> = {};

    try {
      vm.defineProp(worldHandle, "t", {
        enumerable: true,
        configurable: false,
        get: () => vm.newNumber(host.time()),
      });
      vm.defineProp(worldHandle, "tick", {
        enumerable: true,
        configurable: false,
        get: () => vm.newNumber(tick),
      });
      const dtH = vm.newNumber(host.dt);
      try {
        vm.defineProp(worldHandle, "dt", { enumerable: true, configurable: false, value: dtH });
      } finally {
        dtH.dispose();
      }
      vm.defineProp(worldHandle, "state", {
        enumerable: true,
        configurable: false,
        value: stateHandle,
      });
      vm.defineProp(worldHandle, "grabbed", {
        enumerable: true,
        configurable: false,
        get: () => {
          const gid = host.grabbedBodyId?.() ?? null;
          return gid === null ? vm.null : vm.newString(gid);
        },
      });

      setOwnedProp(vm, worldHandle, "rand", vm.newFunction("rand", () => vm.newNumber(prng())));

      const bodyFn = vm.newFunction("body", (nameH) => {
        const resolved = host.resolveBody(guestToString(vm, nameH, MAX_LABEL_LEN, helpers));
        if (!resolved) return vm.null;
        return buildBodyViewHandle(vm, helpers.makeBodyViewFn, host.readBody(resolved.mjBody, resolved.id, resolved.label));
      });
      readFns.body = bodyFn;
      vm.setProp(worldHandle, "body", bodyFn);

      const siteFn = vm.newFunction("site", (nameH) => {
        const s = host.readSite(guestToString(vm, nameH, MAX_LABEL_LEN, helpers));
        return s ? hostToGuest(vm, s) : vm.null;
      });
      readFns.site = siteFn;
      vm.setProp(worldHandle, "site", siteFn);

      const jointFn = vm.newFunction("joint", (nameH) => {
        const j = host.readJoint(guestToString(vm, nameH, MAX_LABEL_LEN, helpers));
        return j ? hostToGuest(vm, j) : vm.null;
      });
      readFns.joint = jointFn;
      vm.setProp(worldHandle, "joint", jointFn);

      const sensorFn = vm.newFunction("sensor", (nameH) => {
        const s = host.readSensor(guestToString(vm, nameH, MAX_LABEL_LEN, helpers));
        return s === null ? vm.null : hostToGuest(vm, s);
      });
      readFns.sensor = sensorFn;
      vm.setProp(worldHandle, "sensor", sensorFn);

      const tendonFn = vm.newFunction("tendon", (nameH) => {
        const t = host.readTendon(guestToString(vm, nameH, MAX_LABEL_LEN, helpers));
        return t ? hostToGuest(vm, t) : vm.null;
      });
      readFns.tendon = tendonFn;
      vm.setProp(worldHandle, "tendon", tendonFn);

      const contactsFn = vm.newFunction("contacts", (bodyNameH) => {
        const hasFilter = !isUndefined(vm, bodyNameH) && !isNull(vm, helpers, bodyNameH);
        return hostToGuest(vm, queryContacts(hasFilter ? guestToString(vm, bodyNameH, MAX_LABEL_LEN, helpers) : undefined));
      });
      readFns.contacts = contactsFn;
      vm.setProp(worldHandle, "contacts", contactsFn);

      setOwnedProp(
        vm,
        worldHandle,
        "applyForce",
        vm.newFunction("applyForce", (bodyNameH, forceH, worldPtH) => {
          const f = guestToVec3(vm, helpers, forceH);
          if (!f) return;
          let pt: Vec3 | null = null;
          if (!isUndefined(vm, worldPtH) && !isNull(vm, helpers, worldPtH)) {
            pt = guestToVec3(vm, helpers, worldPtH);
            if (!pt) return;
          }
          applyWorldForce(guestToString(vm, bodyNameH, MAX_LABEL_LEN, helpers), f, pt);
        }),
      );

      setOwnedProp(
        vm,
        worldHandle,
        "applyTorque",
        vm.newFunction("applyTorque", (bodyNameH, torqueH) => {
          const tau = guestToVec3(vm, helpers, torqueH);
          if (!tau) return;
          applyWorldTorque(guestToString(vm, bodyNameH, MAX_LABEL_LEN, helpers), tau);
        }),
      );

      setOwnedProp(
        vm,
        worldHandle,
        "applyLocalForce",
        vm.newFunction("applyLocalForce", (bodyNameH, localForceH, localPtH) => {
          const resolved = host.resolveBody(guestToString(vm, bodyNameH, MAX_LABEL_LEN, helpers));
          if (!resolved || resolved.fixed) return;
          const lf = guestToVec3(vm, helpers, localForceH);
          if (!lf) return;
          const fWorld = host.rotateByBody(resolved.mjBody, lf);
          if (!isUndefined(vm, localPtH) && !isNull(vm, helpers, localPtH)) {
            const lp = guestToVec3(vm, helpers, localPtH);
            if (!lp) return;
            const rWorld = host.rotateByBody(resolved.mjBody, lp);
            const com = host.bodyComM(resolved.mjBody);
            applyWorldForce(resolved.id, fWorld, [com[0] + rWorld[0], com[1] + rWorld[1], com[2] + rWorld[2]]);
            return;
          }
          applyWorldForce(resolved.id, fWorld);
        }),
      );

      setOwnedProp(
        vm,
        worldHandle,
        "applyLocalTorque",
        vm.newFunction("applyLocalTorque", (bodyNameH, localTorqueH) => {
          const resolved = host.resolveBody(guestToString(vm, bodyNameH, MAX_LABEL_LEN, helpers));
          if (!resolved || resolved.fixed) return;
          const lt = guestToVec3(vm, helpers, localTorqueH);
          if (!lt) return;
          applyWorldTorque(resolved.id, host.rotateByBody(resolved.mjBody, lt));
        }),
      );

      setOwnedProp(
        vm,
        worldHandle,
        "setJointTorque",
        vm.newFunction("setJointTorque", (jointNameH, effortH) => {
          const resolved = host.resolveJoint(guestToString(vm, jointNameH, MAX_LABEL_LEN, helpers));
          const effort = guestToNumber(vm, effortH, helpers);
          if (!resolved || !Number.isFinite(effort)) return;
          bufferedJointTorques.push({ dofAdr: resolved.dofAdr, effort });
          const mag = Math.abs(effort);
          if (resolved.kind === "slide") {
            if (mag > peakScriptForceN) peakScriptForceN = mag;
          } else if (mag > peakScriptTorqueNm) {
            peakScriptTorqueNm = mag;
          }
          actuationThisTick = true;
        }),
      );

      setOwnedProp(
        vm,
        worldHandle,
        "setCtrl",
        vm.newFunction("setCtrl", (nameH, valueH) => {
          const value = guestToNumber(vm, valueH, helpers);
          if (!Number.isFinite(value)) return;
          if (host.setCtrl(guestToString(vm, nameH, MAX_LABEL_LEN, helpers), value)) {
            actuationThisTick = true;
          }
        }),
      );

      setOwnedProp(
        vm,
        worldHandle,
        "setEqActive",
        vm.newFunction("setEqActive", (nameH, activeH) => {
          const name = guestToString(vm, nameH, MAX_LABEL_LEN, helpers);
          if (host.setEqActive(name, guestToBoolean(vm, helpers, activeH))) {
            eqDirty = true;
            actuationThisTick = true;
            eqToggledSet.add(name);
          }
        }),
      );

      setOwnedProp(
        vm,
        worldHandle,
        "setJointRange",
        vm.newFunction("setJointRange", (jointNameH, minH, maxH) => {
          const name = guestToString(vm, jointNameH, MAX_LABEL_LEN, helpers);
          if (host.setJointRange(name, guestToNumber(vm, minH, helpers), guestToNumber(vm, maxH, helpers))) {
            actuationThisTick = true;
            stopsSet.add(name);
          }
        }),
      );

      setOwnedProp(
        vm,
        worldHandle,
        "setGravity",
        vm.newFunction("setGravity", (vecH) => {
          const g = guestToVec3(vm, helpers, vecH);
          if (!g) return;
          host.setGravity(g);
          actuationThisTick = true;
          const diff = Math.hypot(
            g[0] - host.defaultGravity[0],
            g[1] - host.defaultGravity[1],
            g[2] - host.defaultGravity[2],
          );
          if (diff > 1e-6 && (!gravityOverride || diff >= gravityOverrideDiff)) {
            gravityOverride = [g[0], g[1], g[2]];
            gravityOverrideDiff = diff;
          }
        }),
      );

      setOwnedProp(
        vm,
        worldHandle,
        "setWind",
        vm.newFunction("setWind", (vecH) => {
          const wind = guestToVec3(vm, helpers, vecH);
          if (!wind) return;
          host.setWind(wind);
          actuationThisTick = true;
          const diff = Math.hypot(
            wind[0] - host.defaultWind[0],
            wind[1] - host.defaultWind[1],
            wind[2] - host.defaultWind[2],
          );
          if (diff > 1e-6) {
            const mag = Math.hypot(wind[0], wind[1], wind[2]);
            if (!windOverride || mag >= windOverrideMag) {
              windOverride = [wind[0], wind[1], wind[2]];
              windOverrideMag = mag;
            }
          }
        }),
      );

      const controlObj = vm.newObject();
      try {
        setOwnedProp(
          vm,
          controlObj,
          "button",
          vm.newFunction("button", (idH, labelH, optsH) => {
            const key = guestToString(vm, idH, MAX_ID_LEN, helpers);
            const text = guestToString(vm, labelH, MAX_LABEL_LEN, helpers);
            let toggleH: QuickJSHandle | null = null;
            let activeH: QuickJSHandle | null = null;
            let toggle = false;
            let defaultActive = false;
            try {
              toggleH = readOptProp(vm, helpers, optsH, "toggle");
              activeH = readOptProp(vm, helpers, optsH, "active");
              toggle = toggleH ? guestToBoolean(vm, helpers, toggleH) : false;
              defaultActive = activeH ? guestToBoolean(vm, helpers, activeH) : false;
            } finally {
              activeH?.dispose();
              toggleH?.dispose();
            }

            const existing = controls.get(key);
            if (!existing && controls.size >= MAX_CONTROLS) {
              return defaultActive ? vm.true : vm.false;
            }
            if (toggle) {
              momentaryClicks.delete(key);
              let active: boolean;
              if (controlValues.has(key)) {
                active = Boolean(controlValues.get(key));
              } else if (existing?.kind === "button" && existing.toggle) {
                active = existing.active;
              } else {
                active = defaultActive;
              }
              controls.set(key, { kind: "button", id: key, label: text, toggle: true, active });
              return active ? vm.true : vm.false;
            }
            const clicked = momentaryClicks.has(key) || controlValues.get(key) === true;
            if (clicked) momentaryClicks.add(key);
            controls.set(key, { kind: "button", id: key, label: text, active: clicked });
            return clicked ? vm.true : vm.false;
          }),
        );

        setOwnedProp(
          vm,
          controlObj,
          "slider",
          vm.newFunction("slider", (idH, labelH, optsH) => {
            const key = guestToString(vm, idH, MAX_ID_LEN, helpers);
            const text = guestToString(vm, labelH, MAX_LABEL_LEN, helpers);
            let minH: QuickJSHandle | null = null;
            let maxH: QuickJSHandle | null = null;
            let stepH: QuickJSHandle | null = null;
            let valH: QuickJSHandle | null = null;
            let unitH: QuickJSHandle | null = null;
            let rawMin = Number.NaN;
            let rawMax = Number.NaN;
            let rawStep = Number.NaN;
            let rawDef = Number.NaN;
            let unit: string | undefined;
            try {
              minH = readOptProp(vm, helpers, optsH, "min");
              maxH = readOptProp(vm, helpers, optsH, "max");
              stepH = readOptProp(vm, helpers, optsH, "step");
              valH = readOptProp(vm, helpers, optsH, "value");
              unitH = readOptProp(vm, helpers, optsH, "unit");
              rawMin = minH ? guestToNumber(vm, minH, helpers) : Number.NaN;
              rawMax = maxH ? guestToNumber(vm, maxH, helpers) : Number.NaN;
              rawStep = stepH ? guestToNumber(vm, stepH, helpers) : Number.NaN;
              rawDef = valH ? guestToNumber(vm, valH, helpers) : Number.NaN;
              unit = unitH ? guestToString(vm, unitH, MAX_UNIT_LEN, helpers) : undefined;
            } finally {
              unitH?.dispose();
              valH?.dispose();
              stepH?.dispose();
              maxH?.dispose();
              minH?.dispose();
            }

            const min = Number.isFinite(rawMin) ? rawMin : 0;
            const max = Number.isFinite(rawMax) && rawMax >= min ? rawMax : min + 1;
            const def = Number.isFinite(rawDef) ? clamp(rawDef, min, max) : min;
            const existing = controls.get(key);
            if (!existing && controls.size >= MAX_CONTROLS) {
              return vm.newNumber(def);
            }
            let value = def;
            if (controlValues.has(key)) {
              const raw = Number(controlValues.get(key));
              if (Number.isFinite(raw)) value = clamp(raw, min, max);
            } else if (existing?.kind === "slider") {
              value = clamp(existing.value, min, max);
            }
            const ctrl: SimControl = {
              kind: "slider",
              id: key,
              label: text,
              min,
              max,
              ...(Number.isFinite(rawStep) && rawStep > 0 ? { step: rawStep } : {}),
              value,
              ...(unit !== undefined ? { unit } : {}),
            };
            controls.set(key, ctrl);
            return vm.newNumber(value);
          }),
        );
      } finally {
        setOwnedProp(vm, worldHandle, "control", controlObj);
      }

      setOwnedProp(
        vm,
        worldHandle,
        "show",
        vm.newFunction("show", (idH, labelH, valueH, unitH) => {
          const key = guestToString(vm, idH, MAX_ID_LEN, helpers);
          if (!readouts.has(key) && readouts.size >= MAX_READOUTS) return;
          const val = guestToNumber(vm, valueH, helpers);
          const unit = !isUndefined(vm, unitH) && !isNull(vm, helpers, unitH) ? guestToString(vm, unitH, MAX_UNIT_LEN, helpers) : "";
          readouts.set(key, {
            id: key,
            label: guestToString(vm, labelH, MAX_LABEL_LEN, helpers),
            value: Number.isFinite(val) ? val : 0,
            unit,
          });
        }),
      );

      const drawObj = vm.newObject();
      try {
        setOwnedProp(
          vm,
          drawObj,
          "arrow",
          vm.newFunction("arrow", (fromH, toH, optsH) => {
            const from = guestToVec3(vm, helpers, fromH);
            const to = guestToVec3(vm, helpers, toH);
            if (!from || !to) return;
            let colorH: QuickJSHandle | null = null;
            let radiusH: QuickJSHandle | null = null;
            let labelH: QuickJSHandle | null = null;
            try {
              colorH = readOptProp(vm, helpers, optsH, "color");
              radiusH = readOptProp(vm, helpers, optsH, "radiusMm");
              labelH = readOptProp(vm, helpers, optsH, "label");
              const color = colorH ? guestToString(vm, colorH, MAX_COLOR_LEN, helpers) || DEFAULT_DRAW_COLOR : DEFAULT_DRAW_COLOR;
              const radiusMm = radiusH ? guestToNumber(vm, radiusH, helpers) : Number.NaN;
              const label = labelH ? guestToString(vm, labelH, MAX_LABEL_LEN, helpers) : undefined;
              pushOverlay({
                kind: "arrow",
                fromM: from,
                toM: to,
                color,
                ...(Number.isFinite(radiusMm) ? { radiusMm } : {}),
                ...(label !== undefined ? { label } : {}),
              });
            } finally {
              labelH?.dispose();
              radiusH?.dispose();
              colorH?.dispose();
            }
          }),
        );

        setOwnedProp(
          vm,
          drawObj,
          "line",
          vm.newFunction("line", (pointsH, optsH) => {
            if (!isNonNullObject(vm, helpers, pointsH)) return;
            if (!callBoolPredicate(vm, helpers.isArrayFn, pointsH)) return;
            const len = vm.getLength(pointsH) ?? 0;
            if (len < 2 || len > MAX_LINE_POINTS) return;
            const pts: Vec3[] = [];
            for (let i = 0; i < len; i++) {
              const pH = vm.getProp(pointsH, i);
              try {
                const v = guestToVec3(vm, helpers, pH);
                if (!v) return;
                pts.push(v);
              } finally {
                pH.dispose();
              }
            }
            let colorH: QuickJSHandle | null = null;
            let widthH: QuickJSHandle | null = null;
            try {
              colorH = readOptProp(vm, helpers, optsH, "color");
              widthH = readOptProp(vm, helpers, optsH, "width");
              const color = colorH ? guestToString(vm, colorH, MAX_COLOR_LEN, helpers) || DEFAULT_DRAW_COLOR : DEFAULT_DRAW_COLOR;
              const width = widthH ? guestToNumber(vm, widthH, helpers) : Number.NaN;
              pushOverlay({
                kind: "line",
                pointsM: pts,
                color,
                ...(Number.isFinite(width) ? { width } : {}),
              });
            } finally {
              widthH?.dispose();
              colorH?.dispose();
            }
          }),
        );

        setOwnedProp(
          vm,
          drawObj,
          "ring",
          vm.newFunction("ring", (centerH, normalH, radiusH, optsH) => {
            const center = guestToVec3(vm, helpers, centerH);
            const normal = guestToVec3(vm, helpers, normalH);
            const radiusMm = guestToNumber(vm, radiusH, helpers);
            if (!center || !normal || !Number.isFinite(radiusMm) || radiusMm <= 0) return;
            let colorH: QuickJSHandle | null = null;
            try {
              colorH = readOptProp(vm, helpers, optsH, "color");
              const color = colorH ? guestToString(vm, colorH, MAX_COLOR_LEN, helpers) || DEFAULT_DRAW_COLOR : DEFAULT_DRAW_COLOR;
              pushOverlay({ kind: "ring", centerM: center, normal, radiusMm, color });
            } finally {
              colorH?.dispose();
            }
          }),
        );

        setOwnedProp(
          vm,
          drawObj,
          "sphere",
          vm.newFunction("sphere", (centerH, radiusH, optsH) => {
            const center = guestToVec3(vm, helpers, centerH);
            const radiusMm = guestToNumber(vm, radiusH, helpers);
            if (!center || !Number.isFinite(radiusMm) || radiusMm <= 0) return;
            let colorH: QuickJSHandle | null = null;
            let alphaH: QuickJSHandle | null = null;
            try {
              colorH = readOptProp(vm, helpers, optsH, "color");
              alphaH = readOptProp(vm, helpers, optsH, "alpha");
              const color = colorH ? guestToString(vm, colorH, MAX_COLOR_LEN, helpers) || DEFAULT_DRAW_COLOR : DEFAULT_DRAW_COLOR;
              const alpha = alphaH ? guestToNumber(vm, alphaH, helpers) : Number.NaN;
              pushOverlay({
                kind: "sphere",
                centerM: center,
                radiusMm,
                color,
                ...(Number.isFinite(alpha) ? { alpha: clamp(alpha, 0, 1) } : {}),
              });
            } finally {
              alphaH?.dispose();
              colorH?.dispose();
            }
          }),
        );

        setOwnedProp(
          vm,
          drawObj,
          "label",
          vm.newFunction("label", (posH, textH, optsH) => {
            const pos = guestToVec3(vm, helpers, posH);
            if (!pos) return;
            let colorH: QuickJSHandle | null = null;
            try {
              colorH = readOptProp(vm, helpers, optsH, "color");
              const color = colorH ? guestToString(vm, colorH, MAX_COLOR_LEN, helpers) || DEFAULT_DRAW_COLOR : DEFAULT_DRAW_COLOR;
              pushOverlay({ kind: "label", posM: pos, text: guestToString(vm, textH, MAX_LABEL_LEN, helpers), color });
            } finally {
              colorH?.dispose();
            }
          }),
        );
      } finally {
        setOwnedProp(vm, worldHandle, "draw", drawObj);
      }

      return { worldHandle, readFns };
    } catch (e) {
      for (const fnH of Object.values(readFns)) {
        if (fnH.alive) fnH.dispose();
      }
      if (worldHandle.alive) worldHandle.dispose();
      throw e;
    }
  }

  function runWithHonestyCheck<T>(fn: () => T): T {
    host.snapshotQState();
    try {
      return fn();
    } finally {
      if (host.didQStateChange()) teleported = true;
    }
  }

  function callSyncGuestHook(
    inst: VmInstance,
    fnH: QuickJSHandle,
    argH: QuickJSHandle,
    budgetMs: number,
  ): void {
    const res = withDeadline(inst.rt, budgetMs, () => inst.vm.callFunction(fnH, inst.vm.undefined, argH));
    if (res.error) {
      throw new Error(formatGuestError(inst.vm, res.error, inst.helpers));
    }
    const retH = res.value;
    try {
      const { isAsync, isGen } = withDeadline(inst.rt, INSPECT_TIMEOUT_MS, () => ({
        isAsync: isPromiseOrThenable(inst.vm, inst.helpers, retH) || inst.rt.hasPendingJob(),
        isGen: callBoolPredicate(inst.vm, inst.helpers.isGeneratorLikeFn, retH),
      }));
      if (isAsync) {
        throw new Error(ASYNC_NOT_SUPPORTED);
      }
      if (isGen) {
        throw new Error(GENERATOR_NOT_SUPPORTED);
      }
    } finally {
      if (retH.alive) retH.dispose();
    }
  }

  function beginTick() {
    bufferedWrenches = [];
    bufferedJointTorques = [];
    tickNetForceByBody.clear();
    tickNetTorqueByBody.clear();
    overlay = [];
    eqDirty = false;
    actuationThisTick = false;
    tickPrepared = true;
  }

  function endTick() {
    bufferedWrenches = [];
    bufferedJointTorques = [];
    tickNetForceByBody.clear();
    tickNetTorqueByBody.clear();
    tickPrepared = false;
  }

  function clearMomentaryButtons() {
    if (momentaryClicks.size === 0) return;
    for (const id of momentaryClicks) {
      controlValues.delete(id);
      const ctrl = controls.get(id);
      if (ctrl?.kind === "button" && !ctrl.toggle) {
        controls.set(id, { ...ctrl, active: false });
      }
    }
    momentaryClicks.clear();
  }

  function resetAndInit() {
    disposeVm();
    tick = 0;
    tickPrepared = false;
    teleported = false;
    peakScriptForceN = 0;
    peakScriptTorqueNm = 0;
    peakActuatorForceN = 0;
    peakActuatorTorqueNm = 0;
    gravityOverride = null;
    gravityOverrideDiff = 0;
    windOverride = null;
    windOverrideMag = 0;
    eqToggledSet.clear();
    stopsSet.clear();
    controls.clear();
    controlValues.clear();
    momentaryClicks.clear();
    readouts.clear();
    cachedContacts = [];
    overlay = [];
    bufferedWrenches = [];
    bufferedJointTorques = [];
    tickNetForceByBody.clear();
    tickNetTorqueByBody.clear();
    eqDirty = false;
    actuationThisTick = false;
    host.restoreEnvironment();

    prng = makeMulberry32(SIM_PRNG_SEED);

    // Avoid re-running a script that already failed top-level compilation (e.g. a top-level infinite loop).
    if (compiledOnce && compileError) {
      runtimeError = compileError;
      return;
    }

    runtimeError = null;
    const rt = qjs.newRuntime();
    rt.setMemoryLimit(MEMORY_LIMIT_BYTES);
    rt.setMaxStackSize(MAX_STACK_BYTES);
    rt.setModuleLoader((name) => ({ error: new Error(`Imports are not allowed in sim.js: ${name}`) }));
    const vm = rt.newContext();
    let helpers: BootstrapHelpers | null = null;
    let stateHandle: QuickJSHandle | null = null;
    let worldHandle: QuickJSHandle | null = null;
    let readFns: Record<string, QuickJSHandle> = {};
    let extracted: ExtractedExports | null = null;

    try {
      helpers = installSandboxGlobals(vm, () => prng(), () => host.time() * 1000);
      extracted = evalAndExtractModule(rt, vm, source, helpers, callTimeoutMs);
      stateHandle = vm.newObject();
      const built = buildGuestWorld(vm, helpers, stateHandle);
      worldHandle = built.worldHandle;
      readFns = built.readFns;

      activeVm = {
        rt,
        vm,
        helpers,
        stateHandle,
        worldHandle,
        readFns,
        initFn: extracted.initFn,
        stepFn: extracted.stepFn,
        checksHandle: extracted.checksHandle,
      };
      compileError = null;
      compiledOnce = true;
      checkMetas = extracted.checkMetas;
      hasStep = extracted.stepFn !== null;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      compileError = msg;
      runtimeError = msg;
      compiledOnce = true;
      checkMetas = [];
      hasStep = false;
      for (const fnH of Object.values(readFns)) if (fnH.alive) fnH.dispose();
      if (worldHandle?.alive) worldHandle.dispose();
      if (stateHandle?.alive) stateHandle.dispose();
      if (extracted?.checksHandle?.alive) extracted.checksHandle.dispose();
      if (extracted?.stepFn?.alive) extracted.stepFn.dispose();
      if (extracted?.initFn?.alive) extracted.initFn.dispose();
      disposeBootstrapHelpers(helpers);
      if (vm.alive) vm.dispose();
      if (rt.alive) rt.dispose();
      return;
    }

    if (activeVm.initFn) {
      try {
        runWithHonestyCheck(() => callSyncGuestHook(activeVm!, activeVm!.initFn!, activeVm!.worldHandle, callTimeoutMs));
      } catch (e) {
        runtimeError = e instanceof Error ? e.message : String(e);
      }
    }
    // Keep init's draw overlay visible until the first step, but clear any wrenches emitted before stepping.
    bufferedWrenches = [];
    bufferedJointTorques = [];
    tickNetForceByBody.clear();
    tickNetTorqueByBody.clear();
    clearMomentaryButtons();
  }

  function runStep() {
    if (!tickPrepared) beginTick();
    if (runtimeError || !activeVm?.stepFn) {
      clearMomentaryButtons();
      tick++;
      return;
    }
    try {
      runWithHonestyCheck(() => callSyncGuestHook(activeVm!, activeVm!.stepFn!, activeVm!.worldHandle, stepTimeoutMs));
    } catch (e) {
      runtimeError = e instanceof Error ? e.message : String(e);
    }
    clearMomentaryButtons();
    tick++;
  }

  function applySubstepActuation() {
    if (bufferedWrenches.length === 0 && bufferedJointTorques.length === 0) return;
    host.applyBufferedWrenches(bufferedWrenches, bufferedJointTorques);
  }

  function recordActuatorEffort(forceN: number, torqueNm: number) {
    if (Number.isFinite(forceN) && forceN > peakActuatorForceN) peakActuatorForceN = forceN;
    if (Number.isFinite(torqueNm) && torqueNm > peakActuatorTorqueNm) peakActuatorTorqueNm = torqueNm;
  }

  function captureSolvedContacts() {
    cachedContacts = host.snapshotSolvedContacts();
  }

  function consumeEqDirty(): boolean {
    if (!eqDirty) return false;
    eqDirty = false;
    return true;
  }

  function setInput(id: string, value: number | boolean) {
    const key = String(id);
    const existing = controls.get(key);
    if (existing?.kind === "slider") {
      const raw = Number(value);
      if (!Number.isFinite(raw)) return;
      const clamped = clamp(raw, existing.min, existing.max);
      controlValues.set(key, clamped);
      controls.set(key, { ...existing, value: clamped });
      return;
    }
    if (existing?.kind === "button") {
      const flag = Boolean(value);
      if (existing.toggle) {
        controlValues.set(key, flag);
        controls.set(key, { ...existing, active: flag });
      } else if (flag) {
        controlValues.set(key, true);
        momentaryClicks.add(key);
        controls.set(key, { ...existing, active: true });
      } else {
        controlValues.delete(key);
        momentaryClicks.delete(key);
        controls.set(key, { ...existing, active: false });
      }
      return;
    }
    if (typeof value === "boolean") {
      controlValues.set(key, value);
      if (value) momentaryClicks.add(key);
      else momentaryClicks.delete(key);
    } else if (typeof value === "number" && Number.isFinite(value)) {
      controlValues.set(key, value);
    }
  }

  function runScheduleEvent(checkIndex: number, scheduleIndex: number): void {
    const inst = activeVm;
    if (!inst?.checksHandle) return;
    const { vm } = inst;
    const itemH = vm.getProp(inst.checksHandle, checkIndex);
    try {
      const schedH = vm.getProp(itemH, "schedule");
      try {
        const evH = vm.getProp(schedH, scheduleIndex);
        try {
          const runH = vm.getProp(evH, "run");
          try {
            if (vm.typeof(runH) !== "function") return;
            runWithHonestyCheck(() => callSyncGuestHook(inst, runH, inst.worldHandle, callTimeoutMs));
          } finally {
            runH.dispose();
          }
        } finally {
          evH.dispose();
        }
      } finally {
        schedH.dispose();
      }
    } finally {
      itemH.dispose();
    }
  }

  function parseCheckOutcome(inst: VmInstance, retH: QuickJSHandle): ScriptCheckOutcome {
    const { vm, helpers } = inst;
    if (isPromiseOrThenable(vm, helpers, retH) || inst.rt.hasPendingJob()) {
      return { passed: false, error: ASYNC_NOT_SUPPORTED, notes: [ASYNC_NOT_SUPPORTED] };
    }
    if (isBoolTrue(vm, retH)) {
      return { passed: true, notes: [] };
    }
    if (isBoolFalse(vm, retH)) {
      return { passed: false, notes: ["Check returned false"] };
    }
    const t = vm.typeof(retH);
    if (t === "string") {
      const text = guestToString(vm, retH, MAX_NOTE_LEN, helpers).trim();
      return { passed: false, notes: [text || "Check returned an empty string"] };
    }
    if (t === "undefined") {
      return { passed: false, notes: [`${CHECK_RETURN_CONTRACT} (got undefined)`] };
    }
    if (isNull(vm, helpers, retH)) {
      return { passed: false, notes: [`${CHECK_RETURN_CONTRACT} (got null)`] };
    }
    if (t === "number") {
      const num = vm.getNumber(retH);
      return { passed: false, notes: [`${CHECK_RETURN_CONTRACT} (got number ${num})`] };
    }
    if (t === "object") {
      if (callBoolPredicate(vm, helpers.isArrayFn, retH)) {
        return { passed: false, notes: [`${CHECK_RETURN_CONTRACT} (got array)`] };
      }
      if (!callBoolPredicate(vm, helpers.isPlainObjectFn, retH)) {
        return { passed: false, notes: [`${CHECK_RETURN_CONTRACT} (got non-plain object)`] };
      }
      const passedH = vm.getProp(retH, "passed");
      try {
        if (vm.typeof(passedH) !== "boolean") {
          return {
            passed: false,
            notes: [`${CHECK_RETURN_CONTRACT} (got object without boolean \`passed\`)`],
          };
        }
        const passed = isBoolTrue(vm, passedH);
        const notes: string[] = [];
        const noteH = vm.getProp(retH, "note");
        try {
          if (!isUndefined(vm, noteH) && !isNull(vm, helpers, noteH)) {
            const noteText = guestToString(vm, noteH, MAX_NOTE_LEN, helpers);
            if (noteText) notes.push(noteText);
          }
        } finally {
          noteH.dispose();
        }
        const notesH = vm.getProp(retH, "notes");
        try {
          if (isNonNullObject(vm, helpers, notesH) && callBoolPredicate(vm, helpers.isArrayFn, notesH)) {
            const len = Math.min(MAX_CHECK_NOTES, vm.getLength(notesH) ?? 0);
            for (let i = 0; i < len; i++) {
              const elH = vm.getProp(notesH, i);
              try {
                const s = guestToString(vm, elH, MAX_NOTE_LEN, helpers);
                if (s) notes.push(s);
              } finally {
                elH.dispose();
              }
            }
          }
        } finally {
          notesH.dispose();
        }
        return { passed, notes };
      } finally {
        passedH.dispose();
      }
    }
    return { passed: false, notes: [`${CHECK_RETURN_CONTRACT} (got ${t})`] };
  }

  function evaluateCheck(checkIndex: number, summary: ScriptCheckSummaryData): ScriptCheckOutcome {
    const inst = activeVm;
    if (!inst?.checksHandle) return { passed: true, notes: [] };
    const { vm, rt } = inst;
    const itemH = vm.getProp(inst.checksHandle, checkIndex);
    try {
      const checkH = vm.getProp(itemH, "check");
      try {
        const ct = vm.typeof(checkH);
        if (ct === "undefined") return { passed: true, notes: [] };
        if (ct !== "function") {
          return { passed: false, notes: ["Check spec `check` must be a function"] };
        }
        const summaryH = vm.newObject();
        try {
          setOwnedProp(vm, summaryH, "t", vm.newNumber(summary.t));
          setOwnedProp(vm, summaryH, "durationMs", vm.newNumber(summary.durationMs));
          vm.setProp(summaryH, "state", inst.stateHandle);
          setOwnedProp(vm, summaryH, "readouts", hostToGuest(vm, summary.readouts));
          setOwnedProp(vm, summaryH, "readoutStats", hostToGuest(vm, summary.readoutStats));
          setOwnedProp(vm, summaryH, "bodies", hostToGuest(vm, summary.bodies));
          setOwnedProp(vm, summaryH, "joints", hostToGuest(vm, summary.joints));
          for (const [k, fnH] of Object.entries(inst.readFns)) {
            vm.setProp(summaryH, k, fnH);
          }
          setOwnedProp(vm, summaryH, "peakScriptForceN", vm.newNumber(summary.peakScriptForceN));
          setOwnedProp(vm, summaryH, "peakScriptTorqueNm", vm.newNumber(summary.peakScriptTorqueNm));
          setOwnedProp(vm, summaryH, "peakActuatorForceN", vm.newNumber(summary.peakActuatorForceN));
          setOwnedProp(vm, summaryH, "peakActuatorTorqueNm", vm.newNumber(summary.peakActuatorTorqueNm));
          setOwnedProp(vm, summaryH, "peakContactForceN", vm.newNumber(summary.peakContactForceN));
          vm.setProp(summaryH, "teleported", summary.teleported ? vm.true : vm.false);
          vm.setProp(summaryH, "diverged", summary.diverged ? vm.true : vm.false);

          const callRes = runWithHonestyCheck(() =>
            withDeadline(rt, callTimeoutMs, () => vm.callFunction(checkH, itemH, summaryH)),
          );
          if (callRes.error) {
            const msg = formatGuestError(vm, callRes.error, inst.helpers);
            return { passed: false, error: msg, notes: [msg] };
          }
          const retH = callRes.value;
          try {
            return withDeadline(rt, INSPECT_TIMEOUT_MS, () => parseCheckOutcome(inst, retH));
          } finally {
            if (retH.alive) retH.dispose();
          }
        } finally {
          summaryH.dispose();
        }
      } finally {
        checkH.dispose();
      }
    } finally {
      itemH.dispose();
    }
  }

  function hadIntervention(): boolean {
    return (
      peakScriptForceN > 0 ||
      peakScriptTorqueNm > 0 ||
      peakActuatorForceN > 0 ||
      peakActuatorTorqueNm > 0 ||
      gravityOverride !== null ||
      windOverride !== null ||
      eqToggledSet.size > 0 ||
      stopsSet.size > 0 ||
      teleported ||
      runtimeError !== null
    );
  }

  return {
    get compileError() {
      return compileError;
    },
    get error() {
      return runtimeError;
    },
    get hasStep() {
      return hasStep;
    },
    get teleported() {
      return teleported;
    },
    get peakScriptForceN() {
      return peakScriptForceN;
    },
    get peakScriptTorqueNm() {
      return peakScriptTorqueNm;
    },
    get peakActuatorForceN() {
      return peakActuatorForceN;
    },
    get peakActuatorTorqueNm() {
      return peakActuatorTorqueNm;
    },
    get gravityOverride(): Vec3 | null {
      return gravityOverride ? [gravityOverride[0], gravityOverride[1], gravityOverride[2]] : null;
    },
    get windOverride(): Vec3 | null {
      return windOverride ? [windOverride[0], windOverride[1], windOverride[2]] : null;
    },
    get eqToggled() {
      return [...eqToggledSet];
    },
    get stopsSet() {
      return [...stopsSet];
    },
    hadIntervention,
    resetAndInit,
    beginTick,
    runStep,
    endTick,
    applySubstepActuation,
    recordActuatorEffort,
    captureSolvedContacts,
    consumeEqDirty,
    hadActuation: () => actuationThisTick || bufferedWrenches.length > 0 || bufferedJointTorques.length > 0,
    setInput,
    getControls: () => [...controls.values()].map((c) => ({ ...c })),
    getOverlay: () => overlay.slice(),
    getReadouts: () => [...readouts.values()].map((r) => ({ ...r })),
    getChecks: () => checkMetas.slice(),
    getCheckAt: (index: number) => checkMetas[index],
    getCheckNames: () => checkMetas.map((c) => c.name),
    runScheduleEvent,
    evaluateCheck,
    dispose: disposeVm,
  };
}
