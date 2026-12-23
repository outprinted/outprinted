import { posix } from "node:path";
import { plural } from "@platform/shared/fmt.ts";
import type { KicadBoard, KicadHole } from "./kicad";
import type { PlacedKicadModel, ResolvedKicadModels } from "./kicadModels";
import { circleOfLoop, type KicadLoop, r2, round } from "./kicadOutline";

/**
 * What importing a KiCad board writes: a build123d module of the board, its
 * cutouts and holes and its components, each its STEP model placed and scaled
 * as the board says or a courtyard box of about its height; and the summary of
 * the board the modeling agent is told.
 */

const MAX_COURTYARD_FALLBACKS = 250;

const pyNum = (x: number) => String(round(x, 4));
const pyStr = (s: string) => JSON.stringify(s);

/** The components, those with a STEP model first, then the largest first: the order the module lists and places them in and the summary names them in. */
const byModel = (board: KicadBoard, resolved: ResolvedKicadModels) =>
  board.components
    .map((c, idx) => ({ c, idx, hasStep: resolved.componentModels.has(idx) }))
    .sort((a, b) => Number(b.hasStep) - Number(a.hasStep) || b.c.width * b.c.depth - a.c.width * a.c.depth);

function emitLoop(loop: KicadLoop, mode: "ADD" | "SUBTRACT"): string[] {
  const m = mode === "SUBTRACT" ? ", mode=Mode.SUBTRACT" : "";
  if (loop.kind === "circle") {
    return [
      `        with Locations((${pyNum(loop.cx)}, ${pyNum(loop.cy)})):`,
      `            Circle(${pyNum(loop.r)}${m})`,
    ];
  }
  const lines = ["        with BuildLine():"];
  for (const e of loop.edges) {
    if (e.kind === "line") {
      lines.push(`            Line((${pyNum(e.start[0])}, ${pyNum(e.start[1])}), (${pyNum(e.end[0])}, ${pyNum(e.end[1])}))`);
    } else {
      lines.push(`            ThreePointArc((${pyNum(e.start[0])}, ${pyNum(e.start[1])}), (${pyNum(e.mid[0])}, ${pyNum(e.mid[1])}), (${pyNum(e.end[0])}, ${pyNum(e.end[1])}))`);
    }
  }
  lines.push(`        make_face(${mode === "SUBTRACT" ? "mode=Mode.SUBTRACT" : ""})`);
  return lines;
}

/** Generate a self-contained build123d Python module for a parsed KiCad PCB and its resolved models. */
export function generateKicadModule(
  board: KicadBoard,
  resolved: ResolvedKicadModels,
  opts: { file: string; module: string },
): string {
  const { file, module } = opts;
  const orderedLoops = [...board.loops].sort((a, b) => a.depth - b.depth);
  const circleHoles = board.holes.filter((h) => Math.abs(h.diameter - h.width) < 1e-4);
  const slotHoles = board.holes.filter((h) => Math.abs(h.diameter - h.width) >= 1e-4);

  const lines: string[] = [
    `# ${file.replace(/[\r\n]+/g, " ")}: KiCad PCB, ${board.size[0]} x ${board.size[1]} x ${board.thickness} mm, centered at X=0, Y=0 (bottom Z=0, top Z=${board.thickness}).`,
    `# ${board.mountingHoles.length} mounting holes, ${board.components.length} components (${resolved.stepCount} STEP, ${resolved.courtyardCount} courtyard).`,
    "from pathlib import Path",
    "",
    "from build123d import *",
    "",
    `__all__ = ${JSON.stringify(["BOARD_SIZE", "BOARD_THICKNESS", "MOUNTING_HOLES", "COMPONENTS", module, `${module}_board`, `${module}_components`])}`,
    "",
    "HERE = Path(__file__).parent",
    "",
    `BOARD_SIZE = (${pyNum(board.size[0])}, ${pyNum(board.size[1])})`,
    `BOARD_THICKNESS = ${pyNum(board.thickness)}`,
    "MOUNTING_HOLES = (",
  ];

  for (const h of board.mountingHoles) {
    lines.push(`    {"ref": ${pyStr(h.ref)}, "x": ${pyNum(h.x)}, "y": ${pyNum(h.y)}, "diameter": ${pyNum(h.diameter)}, "plated": ${h.plated ? "True" : "False"}},`);
  }
  lines.push(")", "", "COMPONENTS = (");

  const sortedComps = byModel(board, resolved);

  for (const { c, hasStep } of sortedComps) {
    lines.push(
      `    {"ref": ${pyStr(c.ref)}, "value": ${pyStr(c.value)}, "footprint": ${pyStr(c.footprint)}, "side": ${pyStr(c.side)}, "x": ${pyNum(c.x)}, "y": ${pyNum(c.y)}, "angle": ${pyNum(c.angle)}, "size": (${pyNum(c.width)}, ${pyNum(c.depth)}, ${pyNum(c.height)}), "model": ${pyStr(hasStep ? "step" : "courtyard")}},`,
    );
  }
  lines.push(")", "");

  lines.push(
    `def ${module}_board():`,
    `    ${pyStr("PCB board substrate with cutouts and mounting holes, centered at X=0, Y=0 on Z=0..BOARD_THICKNESS.")}`,
    "    with BuildSketch(Plane.XY) as sk:",
  );
  for (const l of orderedLoops) lines.push(...emitLoop(l, l.hole ? "SUBTRACT" : "ADD"));
  for (const h of circleHoles) {
    lines.push(`        with Locations((${pyNum(h.x)}, ${pyNum(h.y)})):`);
    lines.push(`            Circle(${pyNum(h.diameter / 2)}, mode=Mode.SUBTRACT)`);
  }
  for (const h of slotHoles) {
    lines.push(`        with Locations((${pyNum(h.x)}, ${pyNum(h.y)})):`);
    lines.push(`            SlotOverall(${pyNum(h.diameter)}, ${pyNum(h.width)}, rotation=${pyNum(h.angle)}, mode=Mode.SUBTRACT)`);
  }
  lines.push(
    "    part = extrude(sk.sketch, amount=BOARD_THICKNESS)",
    '    part.label = "pcb"',
    `    part.color = Color(${pyStr(board.color)})`,
    "    return part",
    "",
  );

  lines.push(
    "def _courtyard_box(x, y, angle, bottom, lcx, lcy, w, d, h, color_hex, label):",
    "    align_z = Align.MAX if bottom else Align.MIN",
    "    box = Pos(lcx, lcy, 0) * Box(w, d, h, align=(Align.CENTER, Align.CENTER, align_z))",
    "    part = Pos(x, y, 0.0 if bottom else BOARD_THICKNESS) * Rot(0, 0, angle) * box",
    "    part.label = label",
    "    part.color = Color(color_hex)",
    "    return part",
    "",
    "def _scale_shape(sh, factor, parent_loc=Location()):",
    "    loc = sh.location if sh.location is not None else Location()",
    "    cur_loc = parent_loc * loc",
    "    kids = list(getattr(sh, 'children', ()))",
    "    if kids:",
    "        res = Compound(children=[_scale_shape(k, factor, cur_loc) for k in kids], label=getattr(sh, 'label', '') or '')",
    "        if getattr(sh, 'color', None) is not None:",
    "            res.color = sh.color",
    "        return res",
    "    if getattr(sh, '_wrapped', None) is None:",
    "        return sh",
    "    out = (cur_loc * sh.located(Location())).scale(factor, about=(0, 0, 0))",
    "    out.label = getattr(sh, 'label', '') or ''",
    "    if getattr(sh, 'color', None) is not None:",
    "        out.color = sh.color",
    "    return out",
    "",
    "def _place_step(rel_path, x, y, angle, bottom, ox, oy, oz, rx, ry, rz, sx, sy, sz, fallback_fn, label):",
    "    try:",
    "        part = import_step(HERE / rel_path)",
    "        if not part.solids():",
    "            return fallback_fn()",
    "        if sx > 1e-6 and sy > 1e-6 and sz > 1e-6 and (abs(sx - 1.0) > 1e-6 or abs(sy - 1.0) > 1e-6 or abs(sz - 1.0) > 1e-6):",
    "            part = _scale_shape(part, sx if abs(sx - sy) < 1e-6 and abs(sy - sz) < 1e-6 else (sx, sy, sz))",
    "        loc = Pos(x, y, 0.0) * Rot(0, 0, angle)",
    "        if bottom:",
    "            loc = loc * Rot(180, 0, 0) * Pos(ox, oy, oz)",
    "        else:",
    "            loc = loc * Pos(ox, oy, oz + BOARD_THICKNESS)",
    "        loc = loc * Rot(0, 0, -rz) * Rot(0, -ry, 0) * Rot(-rx, 0, 0)",
    "        part = loc * part",
    "        part.label = label",
    "        return part",
    "    except Exception:",
    "        return fallback_fn()",
    "",
  );

  lines.push(`def ${module}_components():`, `    ${pyStr("Placed 3D STEP models and courtyard keepout boxes for board components.")}`, "    parts = []");
  let fallbacksEmitted = 0;
  for (const { c, idx } of sortedComps) {
    const models = resolved.componentModels.get(idx);
    const label = c.ref || c.footprint || `part_${idx + 1}`;
    const at = `${pyNum(c.x)}, ${pyNum(c.y)}, ${pyNum(c.angle)}, ${c.side === "bottom" ? "True" : "False"}`;
    const courtyard = `_courtyard_box(${at}, ${pyNum(c.localCenter[0])}, ${pyNum(c.localCenter[1])}, ${pyNum(c.width)}, ${pyNum(c.depth)}, ${pyNum(c.height)}, ${pyStr(c.color)}, ${pyStr(label)})`;
    const placed = (m: PlacedKicadModel, name: string) =>
      `_place_step(${pyStr(m.relPath)}, ${at}, ${[...m.offset, ...m.rotate, ...m.scale].map(pyNum).join(", ")}, lambda: ${courtyard}, ${pyStr(name)})`;
    if (models?.length) {
      if (models.length === 1) {
        lines.push(`    parts.append(${placed(models[0]!, label)})`);
      } else {
        lines.push("    sub = []");
        models.forEach((m, mi) => lines.push(`    sub.append(${placed(m, `${label}_${mi + 1}`)})`));
        lines.push(`    parts.append(Compound(children=sub, label=${pyStr(label)}))`);
      }
    } else if (fallbacksEmitted < MAX_COURTYARD_FALLBACKS) {
      fallbacksEmitted++;
      lines.push(`    parts.append(${courtyard})`);
    }
  }
  lines.push("    return parts", "");

  lines.push(
    `def ${module}():`,
    `    ${pyStr("Complete KiCad PCB assembly: board substrate and components.")}`,
    `    return Compound(children=[${module}_board(), *${module}_components()], label=${pyStr(module)})`,
    "",
  );
  return lines.join("\n");
}

/** Build a concise semantic summary of the PCB's mechanical features for the modeling agent. */
export function describeKicadBoard(
  board: KicadBoard,
  resolved: ResolvedKicadModels,
  opts: { placing: string; module: string },
): string[] {
  const isMountingCircleLoop = (l: KicadLoop) => {
    if (!l.hole || l.depth !== 1) return false;
    const c = circleOfLoop(l);
    return !!c && 2 * c.r >= 1.8 && 2 * c.r <= 8.0 && board.mountingHoles.some((h) => Math.hypot(h.x - c.cx, h.y - c.cy) < 0.15);
  };
  const cutouts = board.loops.filter((l) => l.hole && !isMountingCircleLoop(l)).length;
  const omittedCourtyards = Math.max(0, resolved.courtyardCount - MAX_COURTYARD_FALLBACKS);
  const copiedDir = posix.dirname(opts.placing) === "." ? opts.module : `${posix.dirname(opts.placing)}/${opts.module}`;
  const lines: string[] = [
    `KiCad PCB centered at X=0, Y=0, bottom at Z=0, top at Z=${board.thickness} mm: board ${board.size[0]} × ${board.size[1]} × ${board.thickness} mm${cutouts ? `, ${plural(cutouts, "internal cutout")}` : ""}.`,
  ];

  if (board.mountingHoles.length) {
    const groups = new Map<string, KicadHole[]>();
    for (const h of board.mountingHoles) {
      const key = `${r2(h.diameter)}:${h.plated ? "PTH" : "NPTH"}`;
      groups.set(key, [...(groups.get(key) ?? []), h]);
    }
    lines.push(`Mounting holes (${board.mountingHoles.length}):`);
    for (const group of groups.values()) {
      const h0 = group[0]!;
      const coords = group.map((h) => `${h.ref} (${r2(h.x)}, ${r2(h.y)})`).slice(0, 12).join(", ");
      lines.push(`- ${group.length} × Ø${r2(h0.diameter)} mm (${h0.plated ? "PTH" : "NPTH"}): ${coords}${group.length > 12 ? ", …" : ""}`);
    }
  } else {
    lines.push("Mounting holes: none found.");
  }

  const courtyardText = omittedCourtyards
    ? `${MAX_COURTYARD_FALLBACKS} as approximate-height courtyard boxes, ${omittedCourtyards} omitted by cap`
    : `${resolved.courtyardCount} as approximate-height courtyard boxes`;
  lines.push(
    `Components (${board.components.length} total: ${resolved.stepCount} with exact 3D STEP models, ${courtyardText}${resolved.skippedByBudget ? `, ${resolved.skippedByBudget} skipped by copy budget` : ""}):`,
  );
  const ordered = byModel(board, resolved);

  for (const { c, hasStep } of ordered.slice(0, 24)) {
    const tag = hasStep ? "STEP" : `courtyard, approx ${r2(c.height)} mm tall`;
    lines.push(`- ${c.ref}${c.value ? ` (${c.value})` : ""} [${c.footprint || "footprint"}], ${c.side} at (${r2(c.x)}, ${r2(c.y)}), rot ${r2(c.angle)}°, footprint ${r2(c.width)} × ${r2(c.depth)} mm [${tag}]`);
  }
  if (ordered.length > 24) lines.push(`- … and ${ordered.length - 24} more in ${opts.placing} (COMPONENTS)`);
  if (resolved.copiedFiles.size) {
    lines.push(`Copied ${plural(resolved.copiedFiles.size, "host 3D STEP file")} into ${copiedDir}/.`);
  }
  if (resolved.missingModels.length) {
    lines.push(
      `Missing 3D models (rendered as courtyard boxes): ${resolved.missingModels.slice(0, 6).join(", ")}${resolved.missingModels.length > 6 ? `, … (${resolved.missingModels.length} total)` : ""}.`,
    );
  }
  lines.push(`Module ${opts.placing} exports BOARD_SIZE, BOARD_THICKNESS, MOUNTING_HOLES, COMPONENTS, ${opts.module}(), ${opts.module}_board(), and ${opts.module}_components().`);
  return lines;
}
