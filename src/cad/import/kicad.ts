import { boardLoops, circleOfLoop, collectShapeNode, dist, type KicadLoop, loopBounds, r2, type RawGeometry, round } from "./kicadOutline";
import { atom, child, children, hasLayer, isList, type KicadExpr, num, type P2, parseSexpr, readAt, readXy, readXyz } from "./kicadSexpr";

export { describeKicadBoard, generateKicadModule } from "./kicadModule";
export { resolveKicadModels } from "./kicadModels";

/**
 * KiCad `.kicad_pcb` import: the board read (kicadSexpr.ts) into its closed
 * outline and internal cutouts (kicadOutline.ts), its drills and mounting
 * holes, and its footprints' placements, sizes and 3D models; those models
 * found as STEP files (kicadModels.ts); and the build123d module and summary
 * the import writes of it (kicadModule.ts).
 */

export interface KicadHole {
  ref: string;
  x: number;
  y: number;
  diameter: number;
  width: number;
  angle: number;
  plated: boolean;
  mounting: boolean;
}

interface KicadModelRef {
  path: string;
  offset: readonly [number, number, number];
  rotate: readonly [number, number, number];
  scale: readonly [number, number, number];
}

interface KicadComponent {
  ref: string;
  value: string;
  footprint: string;
  side: "top" | "bottom";
  x: number;
  y: number;
  angle: number;
  localCenter: P2;
  width: number;
  depth: number;
  height: number;
  color: string;
  models: KicadModelRef[];
}

export interface KicadBoard {
  thickness: number;
  color: string;
  size: P2;
  min: P2;
  max: P2;
  loops: KicadLoop[];
  holes: KicadHole[];
  mountingHoles: KicadHole[];
  components: KicadComponent[];
}

const MASK_COLORS: Record<string, string> = {
  green: "#1f6f3f",
  red: "#a61c1c",
  blue: "#1a4b8c",
  black: "#1f2328",
  white: "#e8eaed",
  yellow: "#d4a017",
  purple: "#5b2c6f",
};

/** Rotate footprint-local KiCad (px, py) by fpAngle (deg, KiCad Y-down) and convert to CAD Y-up. */
function fpToBoardCad(px: number, py: number, fx: number, fy: number, fpAngle: number): P2 {
  const rad = (fpAngle * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  const bx = fx + px * c + py * s;
  const by = fy - px * s + py * c;
  return [bx, -by];
}

const boardToCad = (bx: number, by: number): P2 => [bx, -by];

function parseMaskColor(root: KicadExpr[]): string {
  const setup = child(root, "setup");
  const stackup = setup ? child(setup, "stackup") : undefined;
  if (!stackup) return MASK_COLORS.green!;
  for (const layer of children(stackup, "layer")) {
    if (atom(layer[1]) !== "F.Mask") continue;
    const raw = atom(child(layer, "color")?.[1]);
    if (!raw) continue;
    const low = raw.trim().toLowerCase();
    if (MASK_COLORS[low]) return MASK_COLORS[low]!;
    if (/^#[0-9a-f]{6}([0-9a-f]{2})?$/.test(low)) return low.slice(0, 7);
    const m = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/.exec(low);
    if (m) {
      const hex = [m[1]!, m[2]!, m[3]!].map((v) => Math.max(0, Math.min(255, Number(v))).toString(16).padStart(2, "0")).join("");
      return `#${hex}`;
    }
  }
  return MASK_COLORS.green!;
}

function classifyComponentFallback(ref: string, footprint: string): { height: number; color: string } {
  const hay = `${ref} ${footprint}`;
  if (/usb[_-]?c|type[_-]?c/i.test(hay)) return { height: 3.2, color: "#4a5568" };
  if (/usb|hdmi|rj45|jst|pinheader|pinsocket|barrel|audio|jack|terminal|molex|\b^J\d+/i.test(hay)) return { height: 5.0, color: "#4a5568" };
  if (/potentiometer|\bpot\b|rotary|encoder|\b^RV\d+/i.test(hay)) return { height: 6.5, color: "#2d3748" };
  if (/switch|button|\bsw\b|\bbtn\b|\b^SW\d+/i.test(hay)) return { height: 4.5, color: "#2d3748" };
  if (/oled|lcd|tft|display|screen/i.test(hay)) return { height: 3.5, color: "#1a202c" };
  if (/esp|module|shield|antenna/i.test(hay)) return { height: 3.2, color: "#24292f" };
  if (/qfp|qfn|soic|tssop|dip|bga|\b^U\d+/i.test(hay)) return { height: 2.0, color: "#24292f" };
  if (/radial|electrolytic|inductor|\b^L\d+/i.test(hay)) return { height: 5.0, color: "#8b7355" };
  if (/crystal|\b^Y\d+|\b^C\d+/i.test(hay)) return { height: 1.5, color: "#8b7355" };
  if (/led|\b^D\d+/i.test(hay)) return { height: 1.2, color: "#d69e2e" };
  return { height: 0.8, color: "#374151" };
}

function footprintText(fp: KicadExpr[], propName: string, fpTextKind: string): string {
  for (const p of children(fp, "property")) {
    if (atom(p[1]) === propName) return atom(p[2]) ?? "";
  }
  for (const t of children(fp, "fp_text")) {
    if (atom(t[1]) === fpTextKind) return atom(t[2]) ?? "";
  }
  return "";
}

function boundsInFootprint(fp: KicadExpr[]): { minX: number; minY: number; maxX: number; maxY: number } | undefined {
  const collectOn = (targets: string[]): { minX: number; minY: number; maxX: number; maxY: number } | undefined => {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    const grow = (px: number, py: number) => {
      const cx = px;
      const cy = -py;
      minX = Math.min(minX, cx);
      minY = Math.min(minY, cy);
      maxX = Math.max(maxX, cx);
      maxY = Math.max(maxY, cy);
    };
    for (const head of ["fp_line", "fp_rect", "fp_arc", "fp_circle", "fp_poly"] as const) {
      for (const item of children(fp, head)) {
        if (!targets.some((l) => hasLayer(item, l))) continue;
        if (head === "fp_circle") {
          const c = readXy(child(item, "center"));
          const e = readXy(child(item, "end"));
          if (c && e) {
            const r = dist(c, e);
            grow(c[0] - r, c[1] - r);
            grow(c[0] + r, c[1] + r);
          }
        } else if (head === "fp_poly") {
          const ptsNode = child(item, "pts");
          if (ptsNode) for (const pt of children(ptsNode, "xy")) {
            const p = readXy(pt);
            if (p) grow(p[0], p[1]);
          }
        } else {
          const s = readXy(child(item, "start"));
          const m = readXy(child(item, "mid"));
          const e = readXy(child(item, "end"));
          if (s) grow(s[0], s[1]);
          if (m) grow(m[0], m[1]);
          if (e) grow(e[0], e[1]);
        }
      }
    }
    return Number.isFinite(minX) ? { minX, minY, maxX, maxY } : undefined;
  };

  const crtyd = collectOn(["F.CrtYd", "B.CrtYd"]);
  if (crtyd && crtyd.maxX - crtyd.minX >= 0.2 && crtyd.maxY - crtyd.minY >= 0.2) return crtyd;
  const fab = collectOn(["F.Fab", "B.Fab"]);
  if (fab && fab.maxX - fab.minX >= 0.2 && fab.maxY - fab.minY >= 0.2) return fab;

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const pad of children(fp, "pad")) {
    const at = readAt(child(pad, "at"));
    const size = readXy(child(pad, "size"));
    if (!at || !size) continue;
    const hw = size[0] / 2;
    const hd = size[1] / 2;
    minX = Math.min(minX, at.x - hw);
    minY = Math.min(minY, -at.y - hd);
    maxX = Math.max(maxX, at.x + hw);
    maxY = Math.max(maxY, -at.y + hd);
  }
  return Number.isFinite(minX) ? { minX, minY, maxX, maxY } : undefined;
}

function parseModelRefs(fp: KicadExpr[]): KicadModelRef[] {
  const models: KicadModelRef[] = [];
  for (const m of children(fp, "model")) {
    const rawPath = atom(m[1]);
    if (!rawPath) continue;
    if (m.slice(2).some((x) => atom(x) === "hide" || (isList(x) && x[0] === "hide" && atom(x[1]) !== "no"))) continue;
    const offNode = child(m, "offset");
    const offXyz = offNode ? readXyz(child(offNode, "xyz")) : undefined;
    const legacyAt = !offXyz ? child(m, "at") : undefined;
    const atXyz = legacyAt ? readXyz(child(legacyAt, "xyz")) : undefined;
    const offset: readonly [number, number, number] = offXyz ?? (atXyz ? [atXyz[0] * 25.4, atXyz[1] * 25.4, atXyz[2] * 25.4] : [0, 0, 0]);
    const rotNode = child(m, "rotate");
    const rotate: readonly [number, number, number] = (rotNode ? readXyz(child(rotNode, "xyz")) : undefined) ?? [0, 0, 0];
    const scaleNode = child(m, "scale");
    const scale: readonly [number, number, number] = (scaleNode ? readXyz(child(scaleNode, "xyz")) : undefined) ?? [1, 1, 1];
    models.push({ path: rawPath, offset, rotate, scale });
  }
  return models;
}

/** Parse a `.kicad_pcb` file into a centered CAD board solid, holes, and components. */
export function parseKicadPcb(bytes: Uint8Array): KicadBoard | { error: string } {
  const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  const parsed = parseSexpr(text);
  if (!Array.isArray(parsed)) return parsed;

  const general = child(parsed, "general");
  const rawThickness = num(general ? child(general, "thickness")?.[1] : undefined);
  const thickness = rawThickness !== undefined && rawThickness > 0.05 && rawThickness <= 50 ? rawThickness : 1.6;
  const color = parseMaskColor(parsed);

  const rawGeom: RawGeometry = { openEdges: [], closedLoops: [] };
  for (const head of ["gr_line", "gr_arc", "gr_rect", "gr_circle", "gr_poly", "gr_curve"] as const) {
    for (const node of children(parsed, head)) {
      if (hasLayer(node, "Edge.Cuts")) collectShapeNode(node, boardToCad, rawGeom, false);
    }
  }

  const footprints = [...children(parsed, "footprint"), ...children(parsed, "module")];
  const rawHoles: KicadHole[] = [];
  const rawComponents: KicadComponent[] = [];

  for (const fp of footprints) {
    const fpAt = readAt(child(fp, "at")) ?? { x: 0, y: 0, angle: 0 };
    const fpAngle = fpAt.angle ?? 0;
    const toCad = (px: number, py: number) => fpToBoardCad(px, py, fpAt.x, fpAt.y, fpAngle);

    for (const head of ["fp_line", "fp_arc", "fp_rect", "fp_circle", "fp_poly", "fp_curve"] as const) {
      for (const node of children(fp, head)) {
        if (hasLayer(node, "Edge.Cuts")) collectShapeNode(node, toCad, rawGeom, true);
      }
    }

    const fullFootprint = atom(fp[1]) ?? "";
    const footprint = fullFootprint.includes(":") ? fullFootprint.split(":").pop()! : fullFootprint;
    const ref = footprintText(fp, "Reference", "reference");
    const value = footprintText(fp, "Value", "value");
    const side: "top" | "bottom" = atom(child(fp, "layer")?.[1]) === "B.Cu" ? "bottom" : "top";
    const attrs = new Set((child(fp, "attr")?.slice(1).map(atom).filter((a): a is string => !!a)) ?? []);
    const pads = children(fp, "pad");
    const models = parseModelRefs(fp);
    const isMountingFootprint = /mounting[_ -]?hole/i.test(fullFootprint) || /^(?:M?H|MTG)\d+$/i.test(ref);
    let footprintMountingHoles = 0;

    for (const pad of pads) {
      const padType = atom(pad[2]);
      if (padType !== "np_thru_hole" && padType !== "thru_hole") continue;
      const drill = child(pad, "drill");
      if (!drill) continue;
      const drillItems = drill.slice(1);
      const isOval = atom(drillItems[0]) === "oval";
      const dStart = isOval ? 1 : 0;
      const dx = num(drillItems[dStart]);
      const dy = num(drillItems[dStart + 1]) ?? dx;
      if (dx === undefined || dy === undefined || dx <= 0 || dy <= 0) continue;

      const padAt = readAt(child(pad, "at")) ?? { x: 0, y: 0 };
      // KiCad omits pad angle for 0° in board coordinates (not inherited from footprint rotation), and drill offset shifts copper only.
      const padAngle = padAt.angle ?? 0;
      const [hx, hy] = toCad(padAt.x, padAt.y);

      const maxD = Math.max(dx, dy);
      const minD = Math.min(dx, dy);
      const plated = padType === "thru_hole";
      const mounting =
        (isMountingFootprint && maxD >= 1.5) ||
        (!plated && maxD >= 1.8 && !models.length) ||
        (plated && maxD >= 2.0 && pads.length <= 1 && !models.length && !/connector|usb|switch|button|jack|pin|terminal/i.test(fullFootprint));
      if (mounting) footprintMountingHoles++;
      const cutBoard = mounting || (!plated && maxD >= 0.6) || (plated && maxD >= 1.8);
      if (!cutBoard) continue;

      const duplicate = rawHoles.some(
        (h) => Math.hypot(h.x - hx, h.y - hy) < 0.05 && Math.abs(h.diameter - maxD) < 0.05 && Math.abs(h.width - minD) < 0.05,
      );
      if (duplicate) continue;

      const slotAngle = dy > dx ? padAngle + 90 : padAngle;
      rawHoles.push({
        ref: ref || footprint || "H",
        x: hx,
        y: hy,
        diameter: maxD,
        width: minD,
        angle: slotAngle,
        plated,
        mounting,
      });
    }

    const boardOnly =
      attrs.has("board_only") ||
      ((isMountingFootprint || (footprintMountingHoles > 0 && footprintMountingHoles === pads.length) || /fiducial|testpoint|logo|silkscreen/i.test(fullFootprint)) && !models.length);
    if (boardOnly) continue;

    const bounds = boundsInFootprint(fp);
    const w = bounds ? bounds.maxX - bounds.minX : 0;
    const d = bounds ? bounds.maxY - bounds.minY : 0;
    if ((w < 0.2 || d < 0.2) && !models.length) continue;

    const [bx, by] = boardToCad(fpAt.x, fpAt.y);
    const lcx = bounds ? (bounds.minX + bounds.maxX) / 2 : 0;
    const lcy = bounds ? (bounds.minY + bounds.maxY) / 2 : 0;
    const fb = classifyComponentFallback(ref, footprint);

    rawComponents.push({
      ref: ref || footprint || "part",
      value,
      footprint,
      side,
      x: bx,
      y: by,
      angle: fpAngle,
      localCenter: [lcx, lcy],
      width: Math.max(w, 1.0),
      depth: Math.max(d, 1.0),
      height: fb.height,
      color: fb.color,
      models,
    });
  }

  const classified = boardLoops(rawGeom);
  const outers = classified.filter((l) => !l.hole);
  if (!outers.length) return { error: "has no closed board outline on Edge.Cuts" };

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const o of outers) {
    const b = loopBounds(o);
    minX = Math.min(minX, b.min[0]);
    minY = Math.min(minY, b.min[1]);
    maxX = Math.max(maxX, b.max[0]);
    maxY = Math.max(maxY, b.max[1]);
  }
  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;
  const shift = (p: P2): P2 => [round(p[0] - cx), round(p[1] - cy)];

  const loops: KicadLoop[] = classified.map((l) =>
    l.kind === "circle"
      ? { kind: "circle", cx: round(l.cx - cx), cy: round(l.cy - cy), r: round(l.r), hole: l.hole, depth: l.depth }
      : {
          kind: "path",
          hole: l.hole,
          depth: l.depth,
          edges: l.edges.map((e) =>
            e.kind === "line"
              ? { kind: "line", start: shift(e.start), end: shift(e.end) }
              : { kind: "arc", start: shift(e.start), mid: shift(e.mid), end: shift(e.end) },
          ),
        },
  );

  const holes = rawHoles.map((h) => ({ ...h, x: round(h.x - cx), y: round(h.y - cy), diameter: round(h.diameter), width: round(h.width), angle: round(h.angle, 2) }));
  const mountingHoles = holes.filter((h) => h.mounting);
  // Circular Edge.Cuts cutouts (1.8..8.0 mm) with no matching drill pad are commonly used as mounting holes.
  for (const l of loops) {
    if (!l.hole || l.depth !== 1) continue;
    const c = circleOfLoop(l);
    if (!c) continue;
    const d = round(2 * c.r);
    if (d < 1.8 || d > 8.0) continue;
    const dup = holes.some((h) => Math.hypot(h.x - c.cx, h.y - c.cy) < 0.15 && Math.abs(h.diameter - d) < 0.15);
    if (dup) continue;
    mountingHoles.push({ ref: "EdgeCut", x: round(c.cx), y: round(c.cy), diameter: d, width: d, angle: 0, plated: false, mounting: true });
  }
  const components = rawComponents.map((c) => ({
    ...c,
    x: round(c.x - cx),
    y: round(c.y - cy),
    angle: round(c.angle, 2),
    localCenter: [round(c.localCenter[0]), round(c.localCenter[1])] as P2,
    width: round(c.width, 2),
    depth: round(c.depth, 2),
    height: round(c.height, 2),
  }));

  const halfW = (maxX - minX) / 2;
  const halfH = (maxY - minY) / 2;
  return {
    thickness: round(thickness, 3),
    color,
    size: [r2(maxX - minX), r2(maxY - minY)],
    min: [round(-halfW, 2), round(-halfH, 2)],
    max: [round(halfW, 2), round(halfH, 2)],
    loops,
    holes,
    mountingHoles,
    components,
  };
}
