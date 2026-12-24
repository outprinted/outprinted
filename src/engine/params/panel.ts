import { z } from "zod";
import { BUILD123D } from "../../cad/build123d/names";
import { addPython, inactivePython, measuredOf, motionsOf, readPython, setPython, setPythonRange } from "../../cad/build123d/program";
import { hasHardwarePanel } from "../../cad/build123d/tree";
import { type ResolvedSize, sizeRow } from "../../cad/measure/sizes";
import { isPrintParam, isWholePrintParam } from "../../cad/print/group";
import { COUNT, COUNTS, MATERIALS, PRINT_SEQUENCES } from "../../cad/print/settings";
import type { CadPanel } from "../../cad/shared";
import { capital, formatNumber } from "@platform/shared/fmt.ts";
import { numberAt } from "../../shared/numberAt";
import type { PanelEdit, PanelParam, ParamValue } from "../../shared/types";
import type { PanelLines } from "../checks/check";
import { atSetting, formatValue, inferRange, isColor, type Param, type Reading, writtenNumber } from "./params";

/**
 * Server-computed program panel (`panelOf`) and panel-edit application over
 * `src/cad/build123d/program.ts`: labels, ranges, inactive parameters, reset
 * baselines, and parameter-sweep lines (`checks/check.ts PanelLines`).
 */

/** A heading longer than this is a sentence, and reads better as the line under the control. */
const HEADING_MAX = 48;

/**
 * A control's heading and the line under it. The comment above a parameter is
 * written for a person — "Length (inches)" — so its first line is the heading
 * when it is short enough to be one, and its second the description; without
 * one the name is the heading, spaced and capitalized, and a long first line
 * the description.
 */
function words(p: Param): { heading: string; description?: string } {
  const lines = (p.description ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
  if (lines.length && lines[0].length <= HEADING_MAX) return { heading: capital(lines[0]), description: lines[1] };
  return { heading: capital(p.name.replace(/^\$/, "").replace(/_/g, " ")), description: lines[0] };
}

/**
 * A slider's ends. The program's range when it gives one; else a guess from
 * the baseline's value — not the value as it moves, or the slider would run
 * away under the pointer — grown to take in a value typed past either end.
 */
function sliderOf(p: Param, base: Param | undefined): { min: number; max: number; step: number } {
  if (p.range) return inferRange(p);
  const ref = base && base.value.kind === p.value.kind && isPrintParam(base) === isPrintParam(p) ? base : p;
  const r = inferRange(ref);
  const v = p.value.kind === "number" ? p.value.value : undefined;
  return v === undefined ? r : { ...r, min: Math.min(r.min, v), max: Math.max(r.max, v) };
}

/**
 * Whether a parameter as the program declares it takes the value another
 * reading held, the baseline's, which Reset puts back: of its kind, a list
 * of its length, whole where it is whole. One declared otherwise since takes
 * none of it, and is not reset.
 */
function takes(p: Param, v: ParamValue): boolean {
  const now = p.value;
  if (v.kind === "vector" || now.kind === "vector") return v.kind === "vector" && now.kind === "vector" && v.values.length === now.values.length;
  const whole = p.whole || isWholePrintParam(p);
  return v.kind === now.kind && (!whole || (v.kind === "number" && Number.isInteger(v.value)));
}

function paramOf(p: Param, base: Param | undefined, check: PanelParam["check"] | undefined): PanelParam {
  const v = p.value;
  const { heading, description } = words(p);
  const was = base && takes(p, base.value) && formatValue(base.value) !== formatValue(v) ? formatValue(base.value) : undefined;
  const off = v.kind === "number" && p.range && (v.value < p.range.min || v.value > p.range.max) ? `Outside the program's range ${formatNumber(p.range.min)}–${formatNumber(p.range.max)}; the checks did not sample it there.` : undefined;
  const options =
    p.options ??
    (isPrintParam(p) && (p.name === "material" || p.name === "support_material") && v.kind === "string"
      ? MATERIALS.map((m) => ({ value: m, label: m }))
      : isPrintParam(p) && p.name === "print_sequence" && v.kind === "string"
        ? PRINT_SEQUENCES.map((s) => ({ value: s, label: s }))
        : undefined);
  return {
    name: p.name,
    line: p.line,
    value: v,
    group: p.group,
    heading,
    ...(description ? { description } : {}),
    ...(p.unit ? { unit: p.unit } : {}),
    ...(isColor(p) ? { color: true } : {}),
    ...(options ? { options } : {}),
    ...(v.kind === "number" || v.kind === "vector" ? { slider: sliderOf(p, base) } : {}),
    ...(p.range ? { declared: true } : {}),
    ...(off ? { offRange: off } : {}),
    ...(was !== undefined ? { was } : {}),
    ...(p.advanced ? { advanced: true as const } : {}),
    ...(check ? { check } : {}),
  };
}

/** The controls the panel shows for a program: none hidden, none another setting switches off. */
async function controls(read: Reading): Promise<Param[]> {
  const idle = await inactivePython(read)();
  return read.params.filter((p) => !p.hidden && !idle.has(p.name));
}

/** Names of visible panel controls for `code`, excluding hidden and inactive parameters. */
export async function visibleParamNames(code: string): Promise<string[]> {
  if (!code.trim()) return [];
  const read = await readPython(code).catch(() => null);
  if (!read || read.broken) return [];
  return (await controls(read)).map((p) => p.name);
}

/**
 * The panel of `code`: its controls against `baseline`, a check's lines
 * under them, what it computes, and the sizes it reads from the measuring
 * sheets as `sizes` has them (the document's measurements.json, and its
 * project's, measurements.ts sizesOf), with the project's it does not read
 * after them, which its parts share; `shown`, the program of the build on
 * screen, which the viewport's fields are of.
 */
export async function panelOf(
  code: string,
  { baseline, lines: of, shown = code, sizes = [] }: { baseline?: string; lines?: (read: Reading, readOf: (code: string) => Promise<Reading>) => Promise<PanelLines | undefined>; shown?: string; sizes?: readonly ResolvedSize[] } = {},
): Promise<CadPanel> {
  const texts = new Map<string, Promise<Reading>>();
  const readOf = (src: string) => texts.get(src) ?? texts.set(src, readPython(src)).get(src)!;
  const read = await readOf(code);
  const base = new Map((baseline === undefined ? [] : (await readOf(baseline)).params).map((p) => [p.name, p]));
  const lines = await of?.(read, readOf);
  const params = (await controls(read)).map((p) => paramOf(p, base.get(p.name), lines?.under(p)));
  const reads = await measuredOf(code);
  return {
    params,
    groups: [...new Set(["", ...read.groups])].filter((g) => params.some((p) => p.group === g)),
    derived: read.derived.map(({ name, expr, line }) => ({ name, expr, line })),
    measured: [
      ...reads.map(({ step, line }) => {
        const x = sizes.find((s) => s.step === step);
        return { step, line, ...(x ? rowOf(x) : {}) };
      }),
      ...sizes.filter((x) => x.of && !reads.some((r) => r.step === x.step)).map((x) => ({ step: x.step, ...rowOf(x) })),
    ],
    ...(lines?.over ? { sweep: lines.over } : {}),
    ...hasHardwarePanel(await readOf(shown)),
    moves: (await motionsOf(shown)).length > 0,
  };
}

/** A size as its Measured row shows it: the reading and its unit, how it was taken, whose it is, and the project's it takes the place of. */
const rowOf = (x: ResolvedSize) => ({ ...sizeRow(x), unit: x.unit, ...(x.unsure ? { unsure: true as const } : {}), ...(x.of ? { of: x.of } : {}), ...(x.over ? { over: sizeRow(x.over).reading } : {}) });

/** The parameters whose value `to` changed from `from`: what a Render waiting in Manual counts. */
export async function changedParams(from: string, to: string): Promise<string[]> {
  const was = new Map((await readPython(from)).params.map((p) => [p.name, p.raw]));
  return (await readPython(to)).params.filter((p) => was.has(p.name) && was.get(p.name) !== p.raw).map((p) => p.name);
}

export async function acceptedProgram(code: string, before: string, baseline: string): Promise<string> {
  const was = new Map((await readPython(before)).params.map((p) => [p.name, p.raw]));
  const base = new Map((await readPython(baseline)).params.map((p) => [p.name, p]));
  const turned = (await readPython(code)).params.flatMap((p): Array<[Param, ParamValue]> => {
    const b = base.get(p.name);
    if (!b || was.get(p.name) !== p.raw || b.raw === p.raw || b.value.kind !== p.value.kind) return [];
    const v = b.value;
    const offered = !p.options?.length || (v.kind !== "vector" && p.options.some((o) => String(o.value) === String(v.value)));
    return offered ? [[p, v]] : [];
  });
  return setPython(code, turned);
}

/**
 * The version label of a batch of edits. It decides the baseline
 * (session.ts movesBaseline): turning, ranging and resetting values are
 * adjustments of a revision, and leave it; the source
 * written is a new revision.
 */
export function labelOf(edits: PanelEdit[]): string {
  if (edits.some((e) => e.op === "source")) return "edited in panel";
  const named = (e: PanelEdit) => (e.op === "number" ? `${e.label} on line ${e.at.line}` : e.op === "material" ? "material" : "group" in e ? `group ${e.group}` : "name" in e ? e.name : "");
  const names = (list: PanelEdit[]) => [...new Set(list.map(named))].join(", ");
  if (edits.every((e) => e.op === "reset")) return `reset ${names(edits)}`;
  if (edits.every((e) => e.op === "range")) return `range ${names(edits)}`;
  return `set ${names(edits.filter((e) => e.op !== "reset" || "name" in e))}`;
}

/** What a control edits: its value, its slider's range, a reset of it or of its group; and how many of a piece is printed, and in what material. */
const CONTROL_EDIT = [
  z.object({ op: z.literal("set"), name: z.string().min(1), value: z.union([z.number(), z.boolean(), z.string(), z.array(z.number())]) }),
  z.object({ op: z.literal("range"), name: z.string().min(1), min: z.number(), step: z.number(), max: z.number() }),
  z.object({ op: z.literal("number"), at: z.object({ line: z.number().int().min(1), shape: z.string(), index: z.number().int().min(0) }), label: z.string().min(1).max(80), value: z.number() }),
  z.object({ op: z.literal("reset"), name: z.string().min(1) }),
  z.object({ op: z.literal("reset"), group: z.string() }),
  z.object({ op: z.literal("count"), name: z.string().regex(COUNT), count: z.number().int().min(COUNTS.least).max(COUNTS.most) }),
  z.object({ op: z.literal("material"), material: z.enum(MATERIALS) }),
] as const;

/** The panel's edits as a request carries them (types.ts PanelEdit): what the edit and panel routes take. */
export const PANEL_EDITS: z.ZodType<PanelEdit[]> = z.array(z.union([...CONTROL_EDIT, z.object({ op: z.literal("source"), code: z.string() })])).min(1);

/** The controls' edits alone, the program never written over: what a chat's view of the document sends (mcp/server.ts `view_edit`). */
export const CONTROL_EDITS: z.ZodType<Array<Exclude<PanelEdit, { op: "source" }>>> = z.array(z.union(CONTROL_EDIT)).min(1);

/**
 * The panel's edits applied in order to `code`, the program they land on.
 * Values, ranges and resets name their parameter, and a number written out
 * its line, so they apply to whatever the program has become; the source
 * written replaces it. An edit already in the program is no change. `at` is
 * the edit refused.
 */
export async function applyEdits(code: string, edits: PanelEdit[], baseline: string | undefined): Promise<{ code: string } | { refused: string; at: number }> {
  let out = code;
  for (const [at, e] of edits.entries()) {
    const r = await applyEdit(out, e, baseline);
    if ("refused" in r) return { refused: r.refused, at };
    out = r.code;
  }
  return { code: out };
}

async function applyEdit(code: string, e: PanelEdit, baseline: string | undefined): Promise<{ code: string } | { refused: string }> {
  switch (e.op) {
    case "set": {
      const at = await atSetting(code, { [e.name]: e.value }, { range: false });
      return "refused" in at ? at : { code: at.code };
    }
    case "range": {
      const p = (await readPython(code)).params.find((x) => x.name === e.name);
      if (!p || p.value.kind !== "number") return { refused: `${BUILD123D.main} has no number named ${e.name}` };
      if (!(e.step > 0) || !(e.min < e.max)) return { refused: `${e.min}:${e.step}:${e.max} is no range: the step must be more than 0, and min less than max` };
      return { code: setPythonRange(code, p, e) };
    }
    case "number": {
      const now = numberAt(code, e.at);
      if (!now) return { refused: `line ${e.at.line} of ${BUILD123D.main} reads otherwise now, so its ${e.label} cannot be set from here: pick the face again` };
      return { code: code.slice(0, now.start) + writtenNumber(e.value) + code.slice(now.end) };
    }
    case "reset": {
      if (baseline === undefined) return { refused: "there is no accepted version to reset to" };
      const base = new Map((await readPython(baseline)).params.map((p) => [p.name, p]));
      const read = await readPython(code);
      const chosen = "name" in e ? read.params.filter((p) => p.name === e.name) : (await controls(read)).filter((p) => p.group === e.group);
      const back = chosen.flatMap((now): Array<[Param, string]> => {
        const b = base.get(now.name);
        return b && takes(now, b.value) && b.raw !== now.raw ? [[now, b.raw]] : [];
      });
      return { code: back.sort(([a], [b]) => b.valueStart - a.valueStart).reduce((out, [p, raw]) => out.slice(0, p.valueStart) + raw + out.slice(p.valueEnd), code) };
    }
    case "count": {
      const p = (await readPython(code)).params.find((x) => x.name === e.name);
      if (p && !isPrintParam(p)) return { refused: `${e.name} is a setting of the part's own, outside # [Print], so it cannot count a piece: rename it, or the piece` };
      if (p) {
        const at = await atSetting(code, { [e.name]: e.count }, { range: false });
        return "refused" in at ? at : { code: at.code };
      }
      const piece = e.name.slice("count_".length).replace(/_/g, " ");
      return { code: await addPython(code, "Print", [{ name: e.name, value: { kind: "number", value: e.count }, range: { min: COUNTS.least, step: 1, max: COUNTS.most }, description: `${piece}: how many to print` }]) };
    }
    case "material": {
      if (!(MATERIALS as readonly string[]).includes(e.material)) {
        return { refused: `${e.material} is not a known print material (${MATERIALS.join(", ")})` };
      }
      const p = (await readPython(code)).params.find((x) => x.name === "material");
      if (p && !isPrintParam(p)) return { refused: "material is a setting of the part's own, outside # [Print], so changing the print material cannot overwrite it" };
      if (p) {
        let updated = setPython(code, [[p, { kind: "string", value: e.material }]]);
        // Widen a narrower `# [PLA, PETG]` options bracket if the newly picked material is outside it.
        if (p.options?.length && !p.options.some((o) => String(o.value) === e.material)) {
          const updatedParam = (await readPython(updated)).params.find((x) => x.name === "material");
          if (updatedParam) {
            const eol = updated.indexOf("\n", updatedParam.valueEnd);
            const end = eol < 0 ? updated.length : updated[eol - 1] === "\r" ? eol - 1 : eol;
            const tail = updated.slice(updatedParam.valueEnd, end);
            const hash = tail.indexOf("#");
            const bracket = hash >= 0 ? /\[[^\]]*\]/.exec(tail.slice(hash)) : null;
            if (bracket) {
              const at = updatedParam.valueEnd + hash + bracket.index;
              updated = updated.slice(0, at) + `[${MATERIALS.join(", ")}]` + updated.slice(at + bracket[0].length);
            }
          }
        }
        return { code: updated };
      }
      return { code: await addPython(code, "Print", [{ name: "material", value: { kind: "string", value: e.material }, options: [...MATERIALS] }]) };
    }
    case "source":
      return { code: e.code };
  }
}
