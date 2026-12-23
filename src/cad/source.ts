import { memo, perProcess } from "@platform/shared/process.ts";
import { madeOnce, readMade } from "../engine/build/outputs";
import { renderProgram, timeoutFrom } from "../engine/build/runner";
import type { Build, BuildState } from "../engine/build/state";
import { inferRange } from "../engine/params/params";
import { placeOf } from "../shared/numberAt";
import { refOf, withProject } from "../store/project";
import { readPython } from "./build123d/program";
import type { Surface } from "./mesh/triangles";
import type { FaceNote } from "./pointed";
import type { SourceNumber, SourceStep } from "./shared";

/**
 * The code each face of a build came by: the calls of main.py that made it,
 * drew it and put it where it is, with the parameters and plain numbers they
 * are given. Asked of the program itself by a run of its own
 * (`build123d/sources.py`) as a person first picks a face of a build, and
 * kept beside it, so a build nobody picks a face of pays nothing for it.
 */

/** What a traced run writes: each face as the build has it, and the steps it came by, by their number among `sources`. */
export interface Traced {
  faces: Array<{ body: number; area: number; center: V3; surface: Surface; source?: number }>;
  sources: Array<Array<{ role: SourceStep["role"]; line: number; endLine: number; start: number; end: number; settings: string[]; numbers: Array<{ label: string; line: number; start: number; end: number; value: number; whole?: true }> }>>;
  /** What went wrong in following the program, which costs a face its steps and the part nothing. */
  faults: string[];
}

type V3 = [number, number, number];

/** How long a build that could not be traced is not tried again. */
const REFUSED_MS = 60_000;

const traces = perProcess("face-sources", () => memo<string, Promise<Traced | { refused: string }>>({ keep: (t) => ("refused" in t ? REFUSED_MS : Infinity), most: 16 }));

/** A program of a build's project run to say where its faces come from: the build's own, or one with a number turned (handles.ts), which waits its turn. */
export async function traced(build: Build, code = build.code): Promise<Uint8Array | { refused: string }> {
  const ran = await withProject(refOf(build), () => renderProgram(code, { format: "sources", timeoutMs: timeoutFrom(build.ms), ...(code === build.code ? { now: true } : {}) }));
  return ran.ok && ran.output.length ? new Uint8Array(ran.output) : { refused: ran.errors[0] ?? "the program could not be traced" };
}

export const readTraced = (bytes: Uint8Array): Traced => JSON.parse(new TextDecoder().decode(bytes)) as Traced;

/** Where the faces of a build come from, asked of its program once. */
export function tracedOf(build: Build): Promise<Traced | { refused: string }> {
  return traces.get(build.output, async () => {
    const name = `${build.output}.sources.json`;
    try {
      await madeOnce(name, async () => {
        const ran = await traced(build);
        if ("refused" in ran) throw new Error(ran.refused);
        const { faults } = readTraced(ran);
        if (faults.length) console.error(`[cad] tracing ${build.output} missed ${faults.length}: ${faults.slice(0, 3).join("; ")}`);
        return ran;
      });
      const kept = await readMade(name);
      return kept ? readTraced(kept) : { refused: "the trace could not be read back" };
    } catch (e) {
      return { refused: e instanceof Error ? e.message : String(e) };
    }
  });
}

/** How far off a face's middle and size may be on the page, whose triangles only come near a curved one, mm, and as a share of its side. */
const OFF_MM = 0.5;
const OFF_SIDE = 0.05;

/** Which of a build's faces the page means, by the solid it is of, where it is and its size; none where none is near it, as a face of another build. */
export function faceIn(t: Traced, f: FaceNote): number | undefined {
  const at = f.rest ?? f.center;
  const side = Math.sqrt(f.area);
  let face: number | undefined;
  let near = OFF_MM + OFF_SIDE * side;
  t.faces.forEach((x, i) => {
    if (f.body !== undefined && x.body !== f.body) return;
    const off = Math.hypot(x.center[0] - at[0], x.center[1] - at[1], x.center[2] - at[2]) + Math.abs(Math.sqrt(x.area) - side);
    if (off <= near) [face, near] = [i, off];
  });
  return face;
}

/** The steps a build's faces came by, as the page and a model are told them, by their number among `sources`: each call's text, and its numbers by where they stand. */
export async function stepsOf(build: Build, t: Traced): Promise<(source: number) => SourceStep[]> {
  const { params } = await readPython(build.code);
  const hidden = new Map(params.filter((p) => p.hidden && p.value.kind === "number").map((p) => [p.name, p]));
  const numberOf = (label: string, start: number, end: number, value: number, whole?: boolean): SourceNumber[] => {
    const at = placeOf(build.code, start, end);
    const { step } = inferRange({ name: label, raw: build.code.slice(start, end), value: { kind: "number", value }, ...(whole ? { whole } : {}), valueStart: start, valueEnd: end, line: 0, group: "", hidden: false });
    return at ? [{ label, at, value, step, ...(whole ? { whole: true } : {}) }] : [];
  };
  return (source) =>
    t.sources[source]!.map(({ role, line, endLine, start, end, settings, numbers }) => ({
      role,
      line,
      endLine,
      code: build.code.slice(start, end),
      settings,
      numbers: [
        ...numbers.flatMap((n) => numberOf(n.label, n.start, n.end, n.value, n.whole)),
        ...settings.flatMap((name) => {
          const p = hidden.get(name);
          return p?.value.kind === "number" ? numberOf(name, p.valueStart, p.valueEnd, p.value.value, p.whole) : [];
        }),
      ],
    }));
}

/** The steps each of these faces of the build on screen came by; null for one nothing is known of. */
export async function sourcesOf(doc: BuildState, faces: readonly FaceNote[]): Promise<Array<SourceStep[] | null>> {
  const t = faces.length && doc.shown ? await tracedOf(doc.shown) : undefined;
  if (!t || "refused" in t) return faces.map(() => null);
  const steps = await stepsOf(doc.shown!, t);
  return faces.map((f) => {
    const face = faceIn(t, f);
    const source = face === undefined ? undefined : t.faces[face]!.source;
    return source === undefined ? null : steps(source);
  });
}

/** How long what a model is told waits for the trace: a message goes without it rather than be held up by a part slow to build. */
const TOLD_MS = 5_000;

/** The steps of the faces pointed at, for a note to a model: null for each while they are not known in time. */
export async function sourcesInTime(doc: BuildState, faces: readonly FaceNote[]): Promise<Array<SourceStep[] | null>> {
  let late: ReturnType<typeof setTimeout> | undefined;
  const unknown = new Promise<null[]>((settled) => {
    late = setTimeout(() => settled(faces.map(() => null)), TOLD_MS);
  });
  return Promise.race([sourcesOf(doc, faces).catch(() => faces.map(() => null)), unknown]).finally(() => clearTimeout(late));
}
