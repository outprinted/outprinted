import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import type { FaceHandle, SourceNumber, SourceStep } from "../../cad/shared";
import { numberAt, placeKey } from "../../shared/numberAt";
import type { PanelParam, ParamValue } from "../../shared/types";
import { type Grip, type Picked, usePicked, useTellGrips } from "../cad/picked";
import type { PanelEdits } from "../state/panel";
import { NumberField } from "./ParamRow";
import { capital, plural } from "@platform/shared/fmt.ts";
import { Button } from "@platform/ui/button.tsx";
import { sendJson } from "@platform/ui/fetch.ts";

/**
 * The face picked on the stage, in the Parameters tab: the calls of main.py
 * it came by, only the parameters those read, and the numbers written out in
 * them, which no slider has (cad/source.ts). Each is turned on the panel's
 * one queue, and so is what drags the face on the stage (cad/handles.ts),
 * which is handed to it from here.
 */

const ask = async <T,>(url: string, body: unknown): Promise<T> => {
  const res = await sendJson(url, body);
  if (!res.ok) throw new Error(`${url} answered ${res.status}`);
  return (await res.json()) as T;
};

/** A question of the faces picked: its answer of the build before is shown while the same pick's is on its way for the next, and never another pick's. */
const asked = <T,>(what: string, picked: Picked | null, on: boolean, read: (p: Picked) => Promise<T>) => ({
  queryKey: [what, picked?.sessionId, picked?.n, picked?.build, picked?.faces] as const,
  enabled: on,
  queryFn: () => read(picked!),
  staleTime: Infinity,
  retry: false,
  placeholderData: (last: T | undefined, query?: { queryKey: readonly unknown[] }) => (query?.queryKey[2] === picked?.n ? last : undefined),
});

/** A number written out in the program as a control: its value as the program shown has it; none where its line is gone. */
function controlOf(n: SourceNumber, code: string): PanelParam | null {
  const now = numberAt(code, n.at);
  return now && { name: placeKey(n.at), at: n.at, line: now.line, value: { kind: "number", value: now.value }, group: "", heading: capital(n.label.replaceAll("_", " ")), slider: { min: 0, max: 0, step: n.step } };
}

const AXES = ["x", "y", "z"];

/** What drags a face, on the control its handle turns; none where the program as it stands has none. */
function gripOf(handle: FaceHandle, body: number, { shown, shownCode, valued, setValue, commit, cancel, limits }: PanelEdits): Grip[] {
  const { turns } = handle;
  const item = "name" in turns ? turns.item : undefined;
  const of = "name" in turns ? shown.params.find((p) => p.name === turns.name) : controlOf(turns.number, shownCode);
  const p = of && valued(of);
  const value = p?.value.kind === "number" ? p.value.value : p?.value.kind === "vector" && item !== undefined ? p.value.values[item] : undefined;
  if (!p?.slider || value === undefined) return [];
  const given = (x: number): ParamValue => (p.value.kind === "vector" ? { kind: "vector", values: p.value.values.map((v, i) => (i === item ? x : v)) } : { kind: "number", value: x });
  const { min, max, step } = p.slider;
  const limit = limits.get(p.name)?.why;
  return [
    {
      key: item === undefined ? p.name : `${p.name}[${item}]`,
      body,
      handle,
      label: item === undefined ? p.heading : `${p.heading} ${p.value.kind === "vector" && p.value.values.length <= 3 ? AXES[item] : item + 1}`,
      value,
      step,
      ...(p.unit ? { unit: p.unit } : {}),
      ...(p.declared && p.value.kind === "number" ? { min, max } : handle.radius ? { min: step } : {}),
      ...(limit ? { limit } : {}),
      turn: (x) => setValue(p, given(x)),
      commit: () => commit(p),
      cancel: () => cancel(p),
    },
  ];
}

export interface PickedFaces {
  /** Which pick this is (cad/picked.ts). */
  n: number;
  /** How many faces are picked. */
  count: number;
  /** The calls they came by, each once. */
  steps: SourceStep[];
  /** The parameters those read, as the panel has them. */
  params: PanelParam[];
}

/** The faces picked on the stage, with what they are made by; null with none picked, or nothing known of them. Hands the stage the handles of one picked alone. */
export function usePickedFaces(sessionId: string, edits: PanelEdits, busy: boolean): PickedFaces | null {
  const picked = usePicked(sessionId);
  const [face, ...others] = picked?.faces ?? [];
  const sources = useQuery(asked("source", picked, !!picked, (p) => ask<{ faces: Array<SourceStep[] | null> }>(`/api/session/${sessionId}/source`, { faces: p.faces }))).data;
  const steps = [...new Map((sources?.faces ?? []).flatMap((s) => s ?? []).map((s) => [`${s.line}\n${s.code}`, s])).values()];
  const alone = !!face && !others.length && steps.length > 0;
  const handles = useQuery(asked("handles", picked, alone, () => ask<{ handles: FaceHandle[] }>(`/api/session/${sessionId}/source/handles`, { face }))).data;
  useTellGrips(sessionId, alone && !busy ? (handles?.handles ?? []).flatMap((h) => gripOf(h, face.body ?? 0, edits)) : []);
  if (!picked || !steps.length) return null;
  const read = new Set(steps.flatMap((s) => s.settings));
  return { n: picked.n, count: picked.faces.length, steps, params: edits.shown.params.filter((p) => read.has(p.name)) };
}

/** The control of a number written out, at the value it has now. */
function numberNow(n: SourceNumber, edits: PanelEdits): { p: PanelParam; value: number } | null {
  const of = controlOf(n, edits.shownCode);
  const p = of && edits.valued(of);
  return p?.value.kind === "number" ? { p, value: p.value.value } : null;
}

const ROLES: Record<SourceStep["role"], string> = { made: "Made by", drawn: "Drawn by", placed: "Placed by", called: "Called from" };

/** One pick's section: mounted anew for the next (`n`), as what it folds away is told as the face is picked. */
export function PickedFace({ picked: { count, steps, params }, edits, busy, row, onAll }: { picked: PickedFaces; edits: PanelEdits; busy: boolean; row: (p: PanelParam) => ReactNode; onAll: () => void }) {
  const at0 = (n: SourceNumber) => numberNow(n, edits)?.value === 0;
  // A place is mostly zeros, which say little: folded away, but for one that is turned, or that was something else as the face was picked and is being set.
  const [were0] = useState(() => new Set(steps.flatMap((s) => s.numbers.filter(at0).map((n) => placeKey(n.at)))));
  const folds = (n: SourceNumber) => were0.has(placeKey(n.at)) && at0(n);
  const [unfolded, setUnfolded] = useState(false);
  const folded = steps.flatMap((s) => s.numbers).filter(folds).length;
  return (
    <section aria-label="Selected face" className="border-border border-b px-3 py-2">
      <div className="flex min-h-7 items-center gap-2">
        <span className="size-2 shrink-0 rounded-full bg-select" aria-hidden />
        <h3 className="min-w-0 flex-1 truncate font-medium text-body text-foreground">{count > 1 ? `${count} selected faces` : "Selected face"}</h3>
        <Button size="xs" variant="ghost" onClick={onAll} title="Show every parameter; the face stays selected">
          Show all
        </Button>
      </div>
      {params.map(row)}
      {!params.length && steps.every((s) => !s.numbers.length) && <p className="py-1 text-meta text-muted-foreground">No parameter or plain number sets this face.</p>}
      {steps.map((s) => (
        <div key={`${s.line}:${s.code}`} className="border-border border-t py-2 first-of-type:border-t-0">
          <div className="text-dim text-meta">
            {ROLES[s.role]} line {s.line}
          </div>
          <code className="thin-scrollbar block max-h-24 overflow-y-auto whitespace-pre-wrap break-words font-mono text-meta text-muted-foreground">{s.code}</code>
          {s.numbers.filter((n) => unfolded || !folds(n)).map((n) => (
            <NumberRow key={placeKey(n.at)} number={n} edits={edits} busy={busy} />
          ))}
        </div>
      ))}
      {folded > 0 && (
        <Button size="xs" variant="ghost" className="-ml-2" aria-expanded={unfolded} onClick={() => setUnfolded(!unfolded)}>
          {unfolded ? "Hide the numbers at 0" : `${plural(folded, "more number")} at 0`}
        </Button>
      )}
    </section>
  );
}

/** A number written out in the program, with its field. */
function NumberRow({ number, edits, busy }: { number: SourceNumber; edits: PanelEdits; busy: boolean }) {
  const [invalid, setInvalid] = useState<string | null>(null);
  const now = numberNow(number, edits);
  if (!now) return null;
  const { p, value } = now;
  const limit = edits.limits.get(p.name)?.why;
  const id = `number-${p.name}`;
  return (
    <div className="pt-1.5">
      <div className="flex items-center gap-2">
        <label htmlFor={id} className="min-w-0 flex-1 truncate text-body text-foreground" title={`Written out on line ${p.line}`}>
          {p.heading}
        </label>
        <NumberField
          id={id}
          value={value}
          step={number.step}
          disabled={busy}
          onChange={(x) => edits.setValue(p, { kind: "number", value: number.whole ? Math.round(x) : x })}
          onCommit={() => edits.commit(p)}
          onCancel={() => edits.cancel(p)}
          onInvalid={setInvalid}
        />
      </div>
      {invalid && <p role="alert" className="text-destructive text-meta">{invalid}</p>}
      {!invalid && limit && <p role="status" className="text-meta text-warning leading-snug">The program refuses that: {limit}.</p>}
    </div>
  );
}
