import { plural } from "@platform/shared/fmt.ts";
import type { Comparison, Face, Inspection, Region, SurfaceGap, Vec3 } from "./jobs";

/**
 * A model file's inspection (jobs.ts `import.model`'s `inspect`) in words,
 * for the agent that rebuilds it as a program: its size and bodies, its
 * flat faces by the planes they lie in, its holes, bosses and rounds with
 * their diameters, axes and spans, how much of it plain solids rebuild,
 * and a section's outline as points a polygon() can take.
 */

const AXES = ["x", "y", "z"] as const;

/** A length in millimeters, to a hundredth, without trailing zeros. */
const mm = (x: number) => String(Math.round(x * 100) / 100);

const point = (p: ArrayLike<number>) => `(${Array.from(p).map(mm).join(", ")})`;

/** "along z" for an axis, or its direction. */
function direction(a: Vec3): string {
  const k = a.findIndex((x) => Math.abs(x) === 1);
  return k >= 0 ? `along ${AXES[k]}` : `along (${a.map((x) => x.toFixed(3)).join(", ")})`;
}

/** Where a face is, as the plane it lies in: "z = 5, facing +z". */
function planeWords(f: Face): string {
  const k = f.normal!.findIndex((x) => Math.abs(x) === 1);
  if (k >= 0) return `${AXES[k]} = ${mm(f.offset! * f.normal![k])}, facing ${f.normal![k] > 0 ? "+" : "-"}${AXES[k]}`;
  return `facing (${f.normal!.map((x) => x.toFixed(3)).join(", ")}), ${mm(f.offset!)} mm from the origin`;
}

/** The size of a face across its plane, for one facing an axis: "40 × 30 mm". */
function faceSize(f: Face): string {
  const k = f.normal!.findIndex((x) => Math.abs(x) === 1);
  const dims = [0, 1, 2].filter((i) => (k >= 0 ? i !== k : f.max[i] - f.min[i] > 1e-6)).map((i) => mm(f.max[i] - f.min[i]));
  return `${dims.join(" × ")} mm`;
}

/** Where a round face's axis runs, for one along an axis: the other two coordinates. */
function roundPlace(f: Face): string {
  const k = f.axis!.findIndex((x) => Math.abs(x) === 1);
  if (k < 0) return `through ${point(f.at!)}`;
  return `(${[0, 1, 2].filter((i) => i !== k).map((i) => mm(f.at![i])).join(", ")})`;
}

function spanWords(f: Face): string {
  const k = f.axis!.findIndex((x) => Math.abs(x) === 1);
  const s = k >= 0 ? f.span!.map((x) => x * f.axis![k]).sort((a, b) => a - b) : f.span!;
  return `${k >= 0 ? AXES[k] : "along the axis"} ${mm(s[0])} to ${mm(s[1])}`;
}

/** How many faces are described one by one, per kind. */
const LISTED = 14;

/** The inspection as lines for a model to read, the document's language named where it cannot use a body (`language`, "build123d"). */
export function describeInspection(ins: Inspection, language: string, opts: { only?: string } = {}): string[] {
  const lines: string[] = [];
  const size = [0, 1, 2].map((k) => mm(ins.max[k] - ins.min[k])).join(" × ");
  lines.push(`Size ${size} mm, from ${point(ins.min)} to ${point(ins.max)}; volume ${mm(ins.volume / 1000)} cm³, surface ${mm(ins.area)} mm².`);
  if (ins.bodies.length > 1 || !ins.bodies[0]?.closed || (ins.bodies[0]?.shells ?? 1) > 1) {
    lines.push(`${plural(ins.bodies.length, "body", "bodies")}:`);
    for (const b of ins.bodies.slice(0, 24)) {
      lines.push(`- ${b.name || "unnamed"}${b.color ? `, ${b.color}` : ""}: ${mm(b.volume)} mm³, ${point(b.min)} to ${point(b.max)}${b.closed ? "" : `, NOT a closed solid (open edges): shown and exported as it is, but ${language} cannot cut or join it`}${b.shells > 1 ? `, ${b.shells} pieces that do not touch` : ""}`);
    }
    if (ins.bodies.length > 24) lines.push(`- … and ${ins.bodies.length - 24} more`);
  }
  const scope = opts.only ? ` of ${opts.only}` : ins.bodies.length > 1 ? " of every body" : "";
  const flats = ins.faces.filter((f) => f.kind === "flat");
  if (flats.length) {
    // One line per plane: the faces that lie in it, together.
    const planes = grouped(flats, (f) => `${f.body}:${f.normal!.map((x) => x.toFixed(3)).join(",")}:${mm(f.offset!)}`);
    const byArea = [...planes.values()].sort((a, b) => b.reduce((s, f) => s + f.area, 0) - a.reduce((s, f) => s + f.area, 0));
    lines.push(`Flat faces${scope}, largest first (${flats.length} in all):`);
    for (const group of byArea.slice(0, LISTED)) {
      const area = group.reduce((s, f) => s + f.area, 0);
      lines.push(`- ${planeWords(group[0])}: ${group.length > 1 ? `${group.length} faces, ` : ""}${faceSize(merge(group))}${bodyOf(ins, group[0], opts)}, ${mm(area)} mm²`);
    }
    if (byArea.length > LISTED) lines.push(`- … and ${byArea.length - LISTED} smaller planes`);
  }
  const rounds = ins.faces.filter((f) => f.kind === "round");
  const kinds: Array<[string, (f: Face) => boolean]> = [
    ["Holes (round, facing their axis)", (f) => !!f.hole && f.arc! >= 300],
    ["Round bosses and shafts", (f) => !f.hole && f.arc! >= 300],
    ["Rounds and partial round faces (fillets, rounded edges, slot ends)", (f) => f.arc! < 300],
  ];
  for (const [title, which] of kinds) {
    const these = rounds.filter(which);
    if (!these.length) continue;
    // The same feature repeated: one line with every place it is.
    const alike = grouped(these, (f) => `${f.body}:${mm(f.radius! * 2)}:${direction(f.axis!)}:${spanWords(f)}:${f.arc}`);
    lines.push(`${title}${scope}:`);
    for (const group of [...alike.values()].sort((a, b) => b[0].radius! - a[0].radius!).slice(0, LISTED)) {
      const f = group[0];
      const what = f.arc! < 300 ? `r ${mm(f.radius!)} (${f.arc}° of the circle)` : `Ø${mm(f.radius! * 2)}`;
      const places = group.map((g) => ({ g, key: g.at!.map((x) => Math.round(x * 100)) })).sort((a, b) => a.key[0] - b.key[0] || a.key[1] - b.key[1] || a.key[2] - b.key[2]).map((x) => roundPlace(x.g));
      lines.push(`- ${group.length > 1 ? `${group.length} × ` : ""}${what} ${direction(f.axis!)}, ${spanWords(f)}, at ${places.slice(0, 12).join(", ")}${group.length > 12 ? ", …" : ""}${bodyOf(ins, f, opts)}`);
    }
    if (alike.size > LISTED) lines.push(`- … and ${alike.size - LISTED} more`);
  }
  const share = Math.round(ins.regular * 100);
  lines.push(
    share >= 85
      ? `${share}% of the surface is flat or round faces: a program of plain solids can rebuild it.`
      : share >= 50
        ? `${share}% of the surface is flat or round faces; the rest is free-form (lofts, fillets between curves, blends): a rebuild matches the flat and round parts and approximates the rest.`
        : `Only ${share}% of the surface is flat or round faces: this is a free-form shape (a scan, a sculpt, a figure) that no program of plain solids rebuilds. Use the imported mesh as it is, and cut, drill and add to it.`,
  );
  if (ins.section) {
    const s = ins.section;
    const [a, b] = ["x", "y", "z"].filter((x) => x !== s.axis);
    lines.push(`Section at ${s.axis} = ${mm(s.offset)}: ${s.loops.length ? `${plural(s.loops.length, "loop")}, points as (${a}, ${b})` : "the plane misses the model"}`);
    for (const l of s.loops.slice(0, 16)) {
      if (l.circle) lines.push(`- ${l.hole ? "a hole" : "an outline"}: a circle Ø${mm(l.circle.radius * 2)} at (${l.circle.at.map(mm).join(", ")})`);
      else lines.push(`- ${l.hole ? "a hole" : "an outline"}, ${mm(l.area)} mm², ${l.points.length} points: ${JSON.stringify(l.points)}`);
    }
    if (s.loops.length > 16) lines.push(`- … and ${s.loops.length - 16} more loops`);
  }
  return lines;
}

/**
 * The faces by their key, each group in the order its faces came, each
 * face added to its group: a group made anew for each face, as it was,
 * copied the group each time, and 80,000 faces apart in one plane, a 4 MB
 * STL, held the server's one thread for 26 s.
 */
function grouped(faces: Face[], key: (f: Face) => string): Map<string, Face[]> {
  const out = new Map<string, Face[]>();
  for (const f of faces) {
    const k = key(f);
    const group = out.get(k);
    if (group) group.push(f);
    else out.set(k, [f]);
  }
  return out;
}

/** The first of the faces, its box theirs: by a loop, as so many faces spread into Math.min overflow the stack. */
function merge(faces: Face[]): Face {
  const min = [...faces[0].min] as Vec3, max = [...faces[0].max] as Vec3;
  for (const f of faces)
    for (let k = 0; k < 3; k++) {
      min[k] = Math.min(min[k], f.min[k]);
      max[k] = Math.max(max[k], f.max[k]);
    }
  return { ...faces[0], min, max };
}

/** ", of <body>" where the model has several bodies and the faces are of all of them. */
function bodyOf(ins: Inspection, f: Face, opts: { only?: string }): string {
  return ins.bodies.length > 1 && !opts.only ? `, of ${ins.bodies[f.body]?.name || `body ${f.body + 1}`}` : "";
}

const whereRegion = (r: Region) => `${mm(r.volume)} mm³ at (${r.at.map(mm).join(", ")}), ${[0, 1, 2].map((k) => mm(r.max[k] - r.min[k])).join(" × ")} mm`;

function boxOff(c: Comparison, a: string, b: string): string | undefined {
  const off = [0, 1, 2].map((k) => ({ k, lo: c.part.min[k] - c.model.min[k], hi: c.part.max[k] - c.model.max[k] })).filter((d) => Math.abs(d.lo) > c.tolerance || Math.abs(d.hi) > c.tolerance);
  return off.length ? `Box: ${a}'s ${off.map((d) => `${"xyz"[d.k]} runs ${mm(c.part.min[d.k])} to ${mm(c.part.max[d.k])} where ${b}'s runs ${mm(c.model.min[d.k])} to ${mm(c.model.max[d.k])}`).join("; ")}.` : undefined;
}

function diffPieces(c: Comparison, list: Region[]): string | undefined {
  const big = list.filter((r) => r.volume > Math.max(0.5, c.model.volume * 1e-4));
  return big.length ? `${big.slice(0, 6).map(whereRegion).join("; ")}${big.length > 6 ? `; and ${big.length - 6} more` : ""}` : undefined;
}

/** The comparison as lines for a model to read, and the verdict. */
export function describeComparison(c: Comparison, name: string): string[] {
  const lines: string[] = [];
  const share = (x: number) => `${Math.round(x * 1000) / 10}%`;
  lines.push(c.match ? `The part matches ${name} within ${mm(c.tolerance)} mm.` : `The part does not match ${name} yet (tolerance ${mm(c.tolerance)} mm).`);
  lines.push(`Volume: the part ${mm(c.part.volume)} mm³, the model ${mm(c.model.volume)} mm³${c.solids ? `; shared ${mm(c.solids.shared)} mm³, an overlap of ${share(c.solids.overlap)}` : ""}.`);
  lines.push(boxOff(c, "the part", "the model") ?? "Box: the same, within the tolerance.");
  if (c.solids) {
    const missing = diffPieces(c, c.solids.missing), extra = diffPieces(c, c.solids.extra);
    lines.push(missing ? `Missing — material the model has and the part lacks, largest first: ${missing}.` : "Missing: nothing to speak of.");
    lines.push(extra ? `Extra — material the part has and the model lacks, largest first: ${extra}.` : "Extra: nothing to speak of.");
  } else lines.push("One of them is not a closed solid, so only the surfaces are compared.");
  const gap = (g: SurfaceGap, of: string, from: string) =>
    `${of}'s surface: ${share(g.within)} within the tolerance of ${from}'s, ${mm(g.p95)} mm or closer for 95% of it; the largest gap ${mm(g.max)} mm at (${g.worst.map(mm).join(", ")}), ${g.outside ? `outside ${from}` : `inside ${from}`}.`;
  lines.push(gap(c.partToModel, "The part", "the model"));
  lines.push(gap(c.modelToPart, "The model", "the part"));
  return lines;
}

/** Two versions' builds compared (`import.versions`) for History and `compare_versions`. */
export function describeVersions(c: Comparison, names: { after: string; before: string }): string[] {
  const { after, before } = names;
  if (c.match) return [`${after} builds the same as ${before}, within ${mm(c.tolerance)} mm.`];
  const change = c.part.volume - c.model.volume;
  const lines = [`Volume: ${after} ${mm(c.part.volume)} mm³, ${before} ${mm(c.model.volume)} mm³ (${change >= 0 ? "+" : "−"}${mm(Math.abs(change))} mm³).`, boxOff(c, after, before) ?? "Box: the same, within the tolerance."];
  if (!c.solids) return [...lines, "One of them is not a closed solid, so where material moved is not told."];
  const added = diffPieces(c, c.solids.extra), removed = diffPieces(c, c.solids.missing);
  return [...lines, added ? `Added — material ${after} has and ${before} lacks, largest first: ${added}.` : "Added: nothing to speak of.", removed ? `Taken out — material ${before} has and ${after} lacks, largest first: ${removed}.` : "Taken out: nothing to speak of."];
}
