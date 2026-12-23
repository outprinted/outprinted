import { useEffect, useMemo, useRef, useState } from "react";
import type { Material } from "../../cad/print/settings";
import { oneAtATime } from "./document";
import { sendJson } from "@platform/ui/fetch.ts";
import { post } from "./fetch";
import { inView } from "@platform/ui/held.ts";
import { useKeptSwitch } from "@platform/ui/keptSwitch.ts";
import { turnedBy } from "../../shared/numberAt";
import type { Panel, PanelEdit, PanelParam, ParamValue } from "../../shared/types";
import { brand } from "../../shared/built";
import { randomUuid } from "@platform/shared/uuid.ts";

/**
 * The edits the person makes to the program's parameters, wherever the
 * control is — the Parameters tab (Program.tsx) or a setting named in the
 * steps of how-to-print.md (print's StepCards.tsx) — on one queue, so both make
 * versions alike: one per drag, run of typing or choice, Undo taking it back.
 * The server reads the program for the panel and makes each edit
 * (engine/params/panel.ts): a splice into the model's own text, made on the
 * program as it is when the edit lands, so a write from elsewhere meanwhile
 * is kept. The page holds only what is in hand: a slider's value as it
 * moves, edits not built yet.
 *
 * Held by the inspector, so the queue outlives switching its tabs.
 */

/**
 * An edit not yet in the document's view: held (a drag's value, until its
 * control is let go), staged (Manual's, until Render), ready to go, on its
 * way, or built and waiting for the view that has it — the write count its
 * answer said (`until`), or any count lower than the one it was sent at
 * (`from`): the server started over (held.ts inView).
 */
interface Entry {
  edit: PanelEdit;
  state: "held" | "staged" | "ready" | "sending" | "built";
  /** The value it gives its parameter, shown at once. */
  value?: { name: string; value: ParamValue };
  /** The drag or run of typing it belongs to: one version, its renders replacing each other on the server. */
  gesture?: string;
  until?: number;
  from?: number;
}

export type Range = { min: number; max: number; step: number };

/** A value the program refused, and its reason (shared/types.ts Limit). */
export type Refused = { value: ParamValue; why: string };

/** A value as an edit carries it. */
const raw = (v: ParamValue) => (v.kind === "vector" ? v.values : v.value);

/** How long a control rests before what it holds is rendered: past the gaps of a hand still moving, and no longer, since a value the hand then moves on from costs only the start of its build (draft.ts supersede). */
const PAUSE_MS = 150;

/** Whether `newer` is one value, of the one control `older` gives a value: what the server builds in its place. */
const replaces = (newer: Entry[], older: Entry[]) => {
  const [a, b] = [newer[0]!, older[0]!].map((e) => turnedBy(e.edit));
  return newer.length === 1 && older.length === 1 && a !== undefined && a === b;
};

const EMPTY: Panel = { params: [], groups: [], derived: [], measured: [], moves: false };

export interface PanelEdits {
  /** The panel as it will be: the view's, or with the edits in hand applied (the panel route); and its program. */
  shown: Panel;
  shownCode: string;
  /** A control with the value in hand, if any. */
  valued: (p: PanelParam) => PanelParam;
  /** A control turned: shown at once, rendered (when auto) once it lets go or rests. */
  setValue: (p: PanelParam, v: ParamValue) => void;
  /** The drag ended, the field lost focus: the version is done. */
  commit: (p: PanelParam) => void;
  /** What a control holds and has not sent is taken back: Escape in a field. */
  cancel: (p: PanelParam) => void;
  setRange: (p: PanelParam, r: Range) => void;
  /** Back to the baseline's values: one version of its own. */
  reset: (edit: PanelEdit) => void;
  /** How many of a piece to print, by the setting that counts it, which the program may not have yet (print's PlateList.tsx): one version, shown at once. */
  count: (name: string, count: number) => void;
  /** The print's filament material in `# [Print]`, set or added where the program has none: one version, shown at once. */
  material: (material: Material) => void;
  /** A setting's value by its name: the one in hand, which the program may not have yet, else the panel's; undefined where neither has it. */
  held: (name: string) => ParamValue | undefined;
  /** Why the last edit was not applied, or null: refused, or `built` and the build failed, which the panel says once while the document's latest edit does not build either (Program.tsx `failed`). */
  error: { text: string; built: boolean } | null;
  /** The values the program's own `assert` refused, by slider, and why: said under each (ParamRow `limit`), not as an error, until the slider is turned again or the program changes. */
  limits: ReadonlyMap<string, Refused>;
  /** An edit is on its way or held: the document is about to change. */
  working: boolean;
  /** Manual's edits waiting for Render, and how many values they change. */
  unrendered: boolean;
  waiting: number;
  auto: boolean;
  switchAuto: (on: boolean) => void;
  renderStaged: () => void;
}

export function usePanelEdits({ sessionId, code, panel, rev, onWorking }: { sessionId: string; code: string; panel: Panel | null; rev: number; onWorking: (working: boolean) => void }): PanelEdits {
  const entries = useRef<Entry[]>([]);
  const [, setTick] = useState(0);
  const touched = () => setTick((n) => n + 1);
  const [error, setError] = useState<PanelEdits["error"]>(null);
  const [limits, setLimits] = useState<ReadonlyMap<string, Refused>>(new Map());
  const unlimit = (name?: string) => setLimits((was) => (name === undefined ? (was.size ? new Map() : was) : was.has(name) ? new Map([...was].filter(([n]) => n !== name)) : was));
  // What the program refused was of the program as it was.
  useEffect(() => unlimit(), [code]);
  const seenRev = useRef(rev);
  seenRev.current = rev;

  /** Built edits the view now has in: they are the document's own. */
  const settle = () => {
    const left = entries.current.filter((e) => !(e.state === "built" && inView(seenRev.current, e.until!, e.from!)));
    if (left.length === entries.current.length) return;
    entries.current = left;
    touched();
  };
  useEffect(settle, [rev]);

  /** Edits leave the list: built and seen, rolled back, or refused. */
  const drop = (gone: Entry[]) => {
    entries.current = entries.current.filter((e) => !gone.includes(e));
  };

  /**
   * A drag builds the value it is let go at, and the ones it rests on. A
   * build takes from half a second to several: sending every step of a drag
   * would start one for each value dragged past (measured, 2 to 4 times the
   * machine's work and a render slot each, shared/limits.ts). So a gesture's
   * value (a slider, a number field) is held until the control commits —
   * pointer up, key up, Enter, blur — or rests on it, and only the newest
   * value is kept: sliding from 1 to 4 builds 4. Other edits (reset, a
   * range) go at once; what is ready goes together, one request in flight
   * at a time — but for a newer value of the one parameter in flight, which
   * goes at once: the server stops the build it replaces (draft.ts
   * supersede), whose answer says so and nothing else. Each says when it
   * was sent, so the server takes the later one for the newer however the
   * two arrive. One the server does not take for now, the person's
   * rendering at its ceiling (shared/limits.ts, its "try again in a
   * moment"), goes again after the wait it names, its values kept: a value
   * set is not lost to work of the person's elsewhere.
   */
  const flying = useRef<Entry[] | null>(null);
  const pump = async () => {
    const batch = entries.current.filter((e) => e.state === "ready");
    if (!batch.length || (flying.current && !replaces(batch, flying.current))) return;
    flying.current = batch;
    for (const e of batch) e.state = "sending";
    touched();
    const from = seenRev.current;
    let r: Awaited<ReturnType<typeof post>>;
    try {
      r = await post(sessionId, { op: "edit", edits: batch.map((e) => e.edit), coalesce: (batch.length === 1 && batch[0].gesture) || false, sent: Date.now() });
    } catch (err) {
      r = { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    if (r.retryAfter !== undefined) {
      // Not taken for now, the person's renders at their ceiling (shared/limits.ts): the values stay, shown as they are, and go again after the wait the server names.
      for (const e of batch) if (e.state === "sending") e.state = "ready";
      if (flying.current === batch) flying.current = null;
      touched();
      setTimeout(() => void pump(), r.retryAfter * 1000);
      return;
    }
    if (r.superseded) {
      // The value that replaced it is on its way, and says how it went.
      drop(batch);
    } else {
      // A value the design does not take is said under its slider, and is no error.
      setError(r.ok || r.limit ? null : { text: r.error ?? "render failed", built: !!r.build });
      if (r.limit) {
        const { why, params } = r.limit;
        const refused = batch.flatMap((e) => (e.value && params.includes(e.value.name) ? [[e.value.name, { value: e.value.value, why }] as const] : []));
        setLimits((was) => new Map([...was, ...refused]));
      }
      if (r.ok) {
        for (const e of batch) Object.assign(e, { state: "built", until: r.rev ?? from, from });
        settle();
      } else if (r.at !== undefined && batch[r.at]) {
        // That edit cannot be made on the program as it is now; the rest go again without it.
        drop([batch[r.at]]);
        for (const e of batch) if (e.state === "sending") e.state = "ready";
      } else {
        // The server rolled back, and so does the panel: the values go back, a draft stays in its box.
        drop(batch);
      }
    }
    if (flying.current === batch) flying.current = null;
    touched();
    void pump();
  };

  /** An edit made: in place of the not-yet-sent ones it supersedes, and sent at once, held or staged. */
  const add = (entry: Entry, supersedes?: (e: PanelEdit) => boolean) => {
    const gone = supersedes ? entries.current.filter((e) => (e.state === "held" || e.state === "staged" || e.state === "ready") && supersedes(e.edit)) : [];
    drop(gone);
    entries.current = [...entries.current, entry];
    touched();
    if (entry.state === "ready") void pump();
  };

  /**
   * One gesture per parameter — a drag, a run of typing, a run of arrow
   * presses — is one undo step: its renders replace each other on the
   * server, and the next gesture starts a new version. One whose value the
   * next replaced before it was built makes none: stepper clicks faster
   * than the part builds are one step, the last click's.
   */
  const gestures = useRef(new Map<string, string>());
  const gestureFor = (name: string) => {
    let g = gestures.current.get(name);
    if (!g) gestures.current.set(name, (g = randomUuid()));
    return g;
  };

  /**
   * Auto render on, an edit renders as it is made; off, the edits pile up
   * — the program the server holds stays as it was — until Render sends
   * them as one version. Remembered in this browser.
   */
  const [auto, setAuto] = useKeptSwitch(`${brand().id}.autoRender`, true);
  const renderStaged = () => {
    for (const e of entries.current) if (e.state === "staged") e.state = "ready";
    touched();
    void pump();
  };
  const switchAuto = (on: boolean) => {
    setAuto(on);
    // Back on: what was held renders now.
    if (on) renderStaged();
  };
  /** What is typed into a control and not yet sent goes, the control back at the value the document holds: Escape in a field. */
  const cancel = (p: PanelParam) => {
    unpause(p.name);
    gestures.current.delete(p.name);
    drop(entries.current.filter((e) => (e.state === "held" || e.state === "staged") && turnedBy(e.edit) === p.name));
    touched();
  };

  /** A held value goes: the control let go, or paused on it. */
  const send = (name: string) => {
    for (const e of entries.current) if (e.state === "held" && turnedBy(e.edit) === name) e.state = "ready";
    touched();
    void pump();
  };
  /**
   * A control that stops changing for a moment renders what it holds, its
   * gesture going on: a text field typed into and left focused is built
   * without leaving it, and the next keystrokes replace that render.
   */
  const pauses = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const unpause = (name: string) => {
    clearTimeout(pauses.current.get(name));
    pauses.current.delete(name);
  };
  useEffect(() => () => pauses.current.forEach(clearTimeout), []);
  const setValue = (p: PanelParam, v: ParamValue) => {
    unlimit(p.name);
    const edit: PanelEdit = p.at && v.kind === "number" ? { op: "number", at: p.at, label: p.heading.toLowerCase(), value: v.value } : { op: "set", name: p.name, value: raw(v) };
    add({ edit, value: { name: p.name, value: v }, state: auto ? "held" : "staged", ...(auto ? { gesture: gestureFor(p.name) } : {}) }, (e) => turnedBy(e) === p.name);
    unpause(p.name);
    if (auto) pauses.current.set(p.name, setTimeout(() => { pauses.current.delete(p.name); send(p.name); }, PAUSE_MS));
  };
  const commit = (p: PanelParam) => {
    unpause(p.name);
    gestures.current.delete(p.name);
    send(p.name);
  };
  /** A new slider range is a `// [min:step:max]` comment spliced onto the line: one version. */
  const setRange = (p: PanelParam, r: Range) => add({ edit: { op: "range", name: p.name, ...r }, state: auto ? "ready" : "staged" }, (e) => e.op === "range" && e.name === p.name);
  /**
   * Reset puts values back to the baseline — the program as the last accepted
   * revision had it — through the same splice and render as any edit, as one
   * version of its own, so a reset is undone like anything else.
   */
  const reset = (edit: PanelEdit) => add({ edit, state: auto ? "ready" : "staged" });
  const count = (name: string, n: number) =>
    add({ edit: { op: "count", name, count: n }, value: { name, value: { kind: "number", value: n } }, state: auto ? "ready" : "staged" }, (e) => (e.op === "count" || e.op === "set") && e.name === name);
  const material = (m: Material) =>
    add({ edit: { op: "material", material: m }, value: { name: "material", value: { kind: "string", value: m } }, state: auto ? "ready" : "staged" }, (e) => e.op === "material" || (e.op === "set" && e.name === "material"));

  /**
   * With edits not yet in the view, the panel shows the server's reading of
   * the program with them applied (the panel route), asked for again as they
   * change and when the program does: after a write from elsewhere, held
   * edits are shown on top of it, as Render will build them. Until the first
   * answer, the view's, with the values in hand.
   */
  const [preview, setPreview] = useState<{ code: string; panel: Panel; waiting: number } | null>(null);
  const previewer = useMemo(
    () =>
      oneAtATime(async () => {
        const sent = entries.current.slice();
        if (!sent.length) return setPreview(null);
        const res = await sendJson(`/api/session/${sessionId}/panel`, { edits: sent.map((e) => e.edit) });
        const r = (await res.json()) as { ok: true; code: string; panel: Panel; waiting: number } | { ok: false; error: string; at?: number };
        if (!entries.current.length) return setPreview(null);
        if (r.ok) setPreview({ code: r.code, panel: r.panel, waiting: r.waiting });
        else if (r.at !== undefined && sent[r.at]) {
          setError({ text: r.error, built: false });
          drop([sent[r.at]]);
          touched();
        }
      }),
    [sessionId],
  );
  const edits = JSON.stringify(entries.current.map((e) => e.edit));
  useEffect(() => {
    if (entries.current.length) previewer();
    else setPreview(null);
  }, [edits, code, previewer]);

  const pending = entries.current.length > 0;
  const shownCode = pending && preview ? preview.code : code;
  const shown = (pending && preview ? preview.panel : panel) ?? EMPTY;
  /** The values in hand, newest last; a reset or a rewrite hands them back to the server's reading. */
  const inHand = useMemo(() => {
    const m = new Map<string, ParamValue>();
    for (const e of entries.current) {
      const edit = e.edit;
      if (e.value) m.set(e.value.name, e.value.value);
      else if (edit.op === "reset") {
        for (const p of shown.params) if ("name" in edit ? p.name === edit.name : p.group === edit.group) m.delete(p.name);
      }
    }
    return m;
  }, [edits, shown]);
  const valued = (p: PanelParam): PanelParam => {
    const v = inHand.get(p.name);
    return v ? { ...p, value: v } : p;
  };
  const held = (name: string) => inHand.get(name) ?? shown.params.find((p) => p.name === name)?.value;

  const working = entries.current.some((e) => e.state === "held" || e.state === "ready" || e.state === "sending");
  useEffect(() => onWorking(working), [working, onWorking]);
  const unrendered = entries.current.some((e) => e.state === "staged");

  return { shown, shownCode, valued, setValue, commit, cancel, setRange, reset, count, material, held, error, limits, working, unrendered, waiting: unrendered ? (preview?.waiting ?? 0) : 0, auto, switchAuto, renderStaged };
}
