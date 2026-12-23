import type { CheckItem, Diagnostic, Spot } from "../shared/types";
import { faultOf } from "../engine/checks/intended";
import { firstSentence } from "../engine/checks/checks";
import { fmt, plural } from "@platform/shared/fmt.ts";
import type { CadReport } from "./shared";
import { type PieceFaults, PRINT_WALL } from "./shapes";

/**
 * What the checks say of a part's build, as items of the status bar's list
 * (read.ts cadView): the surface, the walls, the
 * render's warnings and each piece of an assembly, and the line that says
 * what was built. The list they open, with the sweep's after them, and its
 * count and color are the core's (engine/checks/checks.ts). Items made from
 * a printing diagnostic, and the wall, overhang and base items, are advice
 * and shown apart from faults. Nothing here imports Node: the box measures
 * walls against PRINT_WALL (engine/cad/printability.cpp).
 */

/** One piece's faults, its diagnostics left out where it has none. */
type PieceFault = Omit<PieceFaults[number], "diagnostics"> & { diagnostics?: Diagnostic[] };

/** Diagnostics the list already words from the printability numbers. */
const SHOWN = new Set(["open-surface", "touching-edges", "thin-wall", "narrow-wall", "overhang", "no-base"]);
const LEVEL = { error: "error", warning: "warn", info: "info" } as const;

/** What a mark on the part is called, by the code of what it marks: a name read at a glance beside the ring, never more than 14 characters. */
const MARKED: Record<string, string> = {
  "open-surface": "open edges",
  "touching-edges": "edges touch",
  "thin-wall": "thin wall",
  "narrow-wall": "narrow wall",
  "knife-edge": "knife edge",
  "zero-skin": "zero skin",
  "touching-faces": "faces touch",
  "fragment-candidate": "loose body",
  "pieces-overlap": "pieces overlap",
  "small-letters": "small letters",
  "letters-on-bed": "letters on bed",
  "inlay-gap": "inlay gap",
};

/** Where a diagnostic is on the part, where it says so as a point. */
const spotOf = (d: Diagnostic | undefined): { spot: Spot } | object => (d?.at ? { spot: { at: d.at, name: MARKED[d.code] ?? d.code.replace(/-/g, " ") } } : {});

/** The surface's own diagnostic, which says where its first hole or seam is. */
const surfaceOf = (diagnostics: Diagnostic[] | undefined) => diagnostics?.find((d) => d.code === "open-surface" || d.code === "touching-edges");

/** A diagnostic's message as an item says it: its first sentence, then the whole with `where`, unless that is all it says. */
function worded(message: string, where = ""): Pick<CheckItem, "title" | "detail"> {
  const title = firstSentence(message);
  const detail = `${message}${where}`;
  return { title, ...(detail === title ? {} : { detail }) };
}

/** Walls under this, mm, get a note; the threshold engine/cad/printability.cpp notes. */
const WALL_WARN = PRINT_WALL.advice;

/**
 * Open edges and non-manifold edges are different faults and are never added
 * together: an open edge is a hole a slicer may refuse, a non-manifold edge
 * is a closed surface touching itself along a line, which slicers repair.
 * Calling the second "open" sends people rewriting a part that prints.
 */
export function surfaceCheck(p: { openEdges?: number; nonManifoldEdges?: number } | undefined, piece?: string, said?: Diagnostic): CheckItem | null {
  if (!p) return null;
  const open = p.openEdges ?? 0;
  const touching = p.nonManifoldEdges ?? 0;
  const where = piece ? `${piece}: ` : "";
  const id = `surface${piece ? `:${piece}` : ""}`;
  // The fault as the diagnostic that says it names it (engine/cad/printability.cpp), so one mark covers both.
  const place = piece ? { place: piece } : {};
  if (open) {
    return {
      id,
      level: "error",
      title: `${where}not watertight — ${plural(open, "open edge")}${touching ? `, ${plural(touching, "non-manifold edge")}` : ""}`,
      detail: "Open edges are holes in the surface. A slicer may refuse the file or fill it wrongly.",
      fault: { kind: "open-surface", ...place, size: open, worse: "more" },
      ...spotOf(said),
    };
  }
  if (touching) {
    return {
      id,
      level: "warn",
      title: `${where}${plural(touching, "non-manifold edge")}`,
      detail: "Two walls only just meet along an edge. The surface is closed, and slicers repair this; overlapping them slightly, or parting them, removes it.",
      fault: { kind: "touching-edges", ...place, size: touching, worse: "more" },
      ...spotOf(said),
    };
  }
  return piece ? null : { id, level: "ok", title: "Watertight surface" };
}

/**
 * The build's own checks: size and pieces, surface, walls, overhangs, base, pieces inside each other (`overlap`, explode.ts overlapFault), and the render's warnings.
 * `named` is how many pieces the assembly names: its bodies being those pieces, the report's count of separate bodies, advice to the
 * author on whether they were meant as one, says to the person only what the build line's "2 pieces" says.
 */
export function buildChecks(report: CadReport | null | undefined, pieces: PieceFault[] = [], overlap?: Diagnostic, named = 0): CheckItem[] {
  if (!report?.ok) return [];
  const items: CheckItem[] = [];
  const p = report.printability;
  const surface = surfaceCheck(p, undefined, surfaceOf(report.diagnostics));
  if (surface) items.push(surface);
  if (p) {
    const thinnest = p.minWallAt ? { spot: { at: p.minWallAt, name: "thinnest wall" } } : {};
    if (p.minWall !== null && p.minWall < WALL_WARN) {
      const wallDiags = [...report.diagnostics, ...(p.diagnostics ?? [])].filter((d) => d.code === "thin-wall" || d.code === "narrow-wall");
      const hasThin = wallDiags.some((d) => d.code === "thin-wall");
      const narrow = wallDiags.filter((d) => d.code === "narrow-wall");
      const thinnestNarrow = narrow.slice().sort((a, b) => (a.measurements?.minWall ?? Infinity) - (b.measurements?.minWall ?? Infinity))[0];
      const wallNote = hasThin || !thinnestNarrow
        ? `Under ${WALL_WARN} mm may not print.`
        : /taper|rounded off/i.test(thinnestNarrow.message)
          ? "Two faces meet at a tapered tip or edge, which prints rounded off."
          : `Under ${WALL_WARN} mm prints poorly.`;
      items.push({ id: "wall", level: "info", advice: true, title: `Thinnest wall about ${fmt(p.minWall, 2)} mm`, detail: `${wallNote} Measured by sampled ray casts, so a thinner feature can be missed.`, ...thinnest });
    } else if (p.minWall !== null) {
      items.push({ id: "wall", level: "ok", title: `Thinnest wall about ${fmt(p.minWall, 1)} mm`, detail: "Measured by sampled ray casts, so a thinner feature can be missed.", ...thinnest });
    } else {
      items.push({ id: "wall", level: "info", title: "Wall thickness not measured", detail: "No sampled ray found a wall to measure; that is not a pass." });
    }
    // Of the part as it lies to print.
    const overhang = Math.round(p.overhangFraction * 100);
    if (overhang > 10) items.push({ id: "overhang", level: "info", advice: true, title: `${overhang}% of the surface overhangs more than 45°`, detail: `Those faces need support${report.supportVolumes?.length ? " where the supports made with the part do not hold them up" : ""}, or the part printed in another orientation.` });
    if (p.base === null) items.push({ id: "base", level: "info", advice: true, title: "No flat base to stand on", detail: "Add a flat face at the bottom, or plan to print on supports." });
  }
  for (const f of pieces) {
    const s = surfaceCheck(f, f.name, surfaceOf(f.diagnostics));
    if (s) items.push(s);
    if (f.minWall !== null && f.minWall < WALL_WARN) items.push({ id: `wall:${f.name}`, level: "info", advice: true, title: `${f.name}: thinnest wall about ${fmt(f.minWall, 2)} mm`, ...(f.minWallAt ? { spot: { at: f.minWallAt, name: "thinnest wall" } } : {}) });
  }
  if (overlap) items.push({ id: overlap.code, level: LEVEL[overlap.severity], ...worded(overlap.message), fault: faultOf(overlap), ...spotOf(overlap) });
  report.diagnostics.forEach((d, i) => {
    // Already said above, from the numbers.
    if (SHOWN.has(d.code)) return;
    // Echo tallies are surfaced in their own panel (e.g. BOM), not as status checks.
    if (d.category === "tally") return;
    if (d.code === "separate-bodies" && named > 1 && d.measurements?.bodies === named) return;
    const advice = d.category === "printing";
    items.push({ id: `diag:${d.code}:${i}`, level: advice ? "info" : LEVEL[d.severity], ...(advice ? { advice } : {}), ...worded(d.message, d.line ? ` (line ${d.line}${d.file ? ` of ${d.file}` : ""})` : ""), fault: faultOf(d), ...spotOf(d) });
  });
  return items;
}

/** "80 × 40 × 10 mm · 32 cm³ · 1 body + 1 print support": the line that says what was built; an assembly counts its pieces, which at rest are fused. */
export function buildLine(report: CadReport | null | undefined, pieces = 0): string | null {
  if (!report?.ok || !report.bbox) return null;
  const vol = (report.volume ?? 0) >= 10000 ? `${fmt((report.volume ?? 0) / 1000, 1)} cm³` : `${fmt(report.volume ?? 0, 1)} mm³`;
  const supports = report.supportVolumes?.length ?? 0;
  return `${report.bbox.size.map((x) => fmt(x, 1)).join(" × ")} mm · ${vol} · ${pieces > 1 ? `${pieces} pieces` : describeBodies(report)}${supports ? ` + ${plural(supports, "print support")}` : ""}`;
}

/** Format body count summary (e.g. "1 body + 4 inserts", "3 pieces + 1 fragment"). */
function describeBodies(report: CadReport): string {
  const { solidCount: count, bodyVolumes: volumes } = report;
  if (!volumes?.length) return plural(count ?? 0, "body", "bodies");
  const inserts = report.insertVolumes?.length ?? 0;
  const fragments = report.diagnostics.filter((d) => d.code === "fragment-candidate").reduce((n, d) => n + (d.measurements?.count ?? 1), 0);
  const pieces = volumes.length - fragments;
  const besides = [inserts && plural(inserts, "insert"), fragments && plural(fragments, "fragment")].filter(Boolean);
  return [pieces === 1 ? "1 body" : `${pieces} pieces`, ...besides].join(" + ");
}
