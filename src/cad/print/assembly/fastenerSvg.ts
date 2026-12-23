import type { Bought, PartSpecs } from "../bom/types";

/**
 * Browser-safe 1:1 actual-size SVG silhouette generator for metric screws and
 * heat-set inserts: outputs SVGs sized in physical millimeters (`mm`) so users
 * can hold real hardware against the printed booklet or calibrated screen.
 */

type FastenerHead = "shcs" | "bhcs" | "fhcs" | "hex_bolt" | "insert";

export interface FastenerProfile {
  kind: FastenerHead;
  /** Nominal thread label (e.g., "M4"). */
  thread: string;
  /** Nominal thread diameter in mm. */
  d: number;
  /** Nominal length in mm (under-head for SHCS/BHCS/hex, overall for FHCS/insert). */
  lengthMm: number;
  /** Head diameter in mm. */
  headDia: number;
  /** Head height in mm. */
  headHeight: number;
  /** Human-readable callout (e.g., "M4 × 16 mm"). */
  label: string;
}

/** ISO metric screw dimensions in mm: [d, shcsHeadDia, shcsHeadH, bhcsHeadDia, bhcsHeadH, fhcsHeadDia, fhcsHeadH, hexFlats, hexH]. */
const METRIC_DIMS: Record<string, [number, number, number, number, number, number, number, number, number]> = {
  "M1.6": [1.6, 3.0, 1.6, 3.0, 0.9, 3.2, 1.0, 3.2, 1.1],
  M2: [2.0, 3.8, 2.0, 3.5, 1.3, 4.0, 1.2, 4.0, 1.4],
  "M2.5": [2.5, 4.5, 2.5, 4.5, 1.5, 5.0, 1.5, 5.0, 1.7],
  M3: [3.0, 5.5, 3.0, 5.7, 1.65, 6.0, 1.7, 5.5, 2.0],
  M4: [4.0, 7.0, 4.0, 7.6, 2.2, 8.0, 2.3, 7.0, 2.8],
  M5: [5.0, 8.5, 5.0, 9.5, 2.75, 10.0, 2.8, 8.0, 3.5],
  M6: [6.0, 10.0, 6.0, 10.5, 3.3, 12.0, 3.3, 10.0, 4.0],
  M8: [8.0, 13.0, 8.0, 14.0, 4.4, 16.0, 4.4, 13.0, 5.3],
  M10: [10.0, 16.0, 10.0, 17.5, 5.5, 20.0, 5.5, 16.0, 6.4],
  M12: [12.0, 18.0, 12.0, 21.0, 6.6, 24.0, 6.5, 18.0, 7.5],
};

/** CNCKitchen standard heat-set insert [odMm, lengthMm]. */
const INSERT_DIMS: Record<string, [number, number]> = {
  M2: [3.6, 3.0],
  "M2.5": [4.6, 4.0],
  M3: [4.6, 5.7],
  M4: [6.3, 8.1],
  M5: [7.1, 9.5],
  M6: [8.7, 12.7],
};

/** Parse a bought part's name and specs into a metric fastener profile for 1:1 drawing, or null if not a supported fastener. */
export function parseFastenerProfile(part: Pick<Bought, "name"> & { specs?: PartSpecs }): FastenerProfile | null {
  const n = part.name.toLowerCase();
  const kindSpec = typeof part.specs?.kind === "string" ? part.specs.kind.toLowerCase() : "";

  let thread: string | undefined;
  if (typeof part.specs?.thread === "string") {
    const m = /\b(m\d+(?:\.\d+)?)\b/i.exec(part.specs.thread);
    if (m) thread = m[1]!.toUpperCase();
  }
  if (!thread) {
    const m = /\b(m\d+(?:\.\d+)?)(?:[x×-]|(?:\s|$))/i.exec(part.name);
    if (m) thread = m[1]!.toUpperCase();
  }
  if (!thread) return null;

  if (/\bheat[- ]?set|threaded insert/.test(n) || kindSpec.includes("heat-set")) {
    const ins = INSERT_DIMS[thread];
    if (!ins) return null;
    const len = typeof part.specs?.length_mm === "number" && part.specs.length_mm > 0 ? part.specs.length_mm : ins[1];
    return {
      kind: "insert",
      thread,
      d: ins[0],
      lengthMm: len,
      headDia: ins[0],
      headHeight: 0,
      label: `${thread} × ${len} mm insert`,
    };
  }

  const dims = METRIC_DIMS[thread];
  if (!dims) return null;

  let lengthMm: number | undefined;
  if (typeof part.specs?.length_mm === "number" && Number.isFinite(part.specs.length_mm) && part.specs.length_mm > 0) {
    lengthMm = part.specs.length_mm;
  } else {
    const lm = /\bm\d+(?:\.\d+)?\s*[x×]\s*(\d+(?:\.\d+)?)\b/i.exec(part.name);
    if (lm) lengthMm = Number(lm[1]);
  }
  if (!lengthMm || !Number.isFinite(lengthMm) || lengthMm < 2 || lengthMm > 120) return null;

  let kind: FastenerHead = "shcs";
  if (/\b(?:bhcs|button[- ]?head|iso\s*7380)\b/.test(n) || kindSpec === "bhcs") kind = "bhcs";
  else if (/\b(?:fhcs|countersunk|flat[- ]?head|iso\s*10642)\b/.test(n) || kindSpec === "fhcs") kind = "fhcs";
  else if (/\b(?:hex[- ]?bolt|hex[- ]?head|iso\s*4014)\b/.test(n) || kindSpec === "hex bolt") kind = "hex_bolt";
  else if (!/\b(?:shcs|socket|cap|screw|bolt|iso\s*4762|din\s*912)\b/.test(n) && kindSpec !== "shcs") return null;

  const [d, shcsD, shcsH, bhcsD, bhcsH, fhcsD, fhcsH, hexD, hexH] = dims;
  const [headDia, headHeight] =
    kind === "bhcs"
      ? [bhcsD, bhcsH]
      : kind === "fhcs"
        ? [fhcsD, fhcsH]
        : kind === "hex_bolt"
          ? [hexD, hexH]
          : [shcsD, shcsH];

  const lenText = Number.isInteger(lengthMm) ? String(lengthMm) : String(Number(lengthMm.toFixed(1)));
  return { kind, thread, d, lengthMm, headDia, headHeight, label: `${thread} × ${lenText} mm` };
}

export interface FastenerSvg {
  svg: string;
  widthMm: number;
  heightMm: number;
  profile: FastenerProfile;
}

const f = (n: number) => Number(n.toFixed(2));
const escapeXml = (text: string) =>
  text.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);

/** Render a physical-scale `1:1` horizontal SVG silhouette in millimeters for a metric screw or heat-set insert. */
export function renderFastener1to1Svg(profile: FastenerProfile): FastenerSvg {
  const padX = 2.5;
  const padTop = 2.0;
  const dimBand = 5.5;
  const { kind, d, lengthMm, headDia, headHeight } = profile;
  const totalLen = kind === "fhcs" || kind === "insert" ? lengthMm : headHeight + lengthMm;
  const maxH = Math.max(headDia, d);
  const widthMm = f(totalLen + padX * 2);
  const heightMm = f(maxH + padTop + dimBand);
  const cy = f(padTop + maxH / 2);

  const shapes: string[] = [];
  const x0 = padX;
  const shankStart = kind === "fhcs" ? x0 + headHeight : kind === "insert" ? x0 : x0 + headHeight;
  const xEnd = x0 + totalLen;

  if (kind === "insert") {
    const r = d / 2;
    shapes.push(`<rect x="${f(x0)}" y="${f(cy - r)}" width="${f(lengthMm)}" height="${f(d)}" rx="0.4" fill="#e5e7eb" stroke="#111827" stroke-width="0.35"/>`);
    // Two knurled band hints matching brass heat-set inserts.
    const bandW = lengthMm * 0.28;
    for (const bx of [x0 + lengthMm * 0.14, x0 + lengthMm * 0.58]) {
      for (let gx = bx; gx < bx + bandW; gx += 0.9) {
        shapes.push(`<line x1="${f(gx)}" y1="${f(cy - r)}" x2="${f(gx + 0.55)}" y2="${f(cy + r)}" stroke="#6b7280" stroke-width="0.2"/>`);
      }
    }
  } else {
    const hr = headDia / 2;
    const sr = d / 2;
    if (kind === "shcs") {
      shapes.push(`<rect x="${f(x0)}" y="${f(cy - hr)}" width="${f(headHeight)}" height="${f(headDia)}" rx="0.35" fill="#f3f4f6" stroke="#111827" stroke-width="0.35"/>`);
      shapes.push(`<line x1="${f(x0 + headHeight * 0.28)}" y1="${f(cy - hr + 0.4)}" x2="${f(x0 + headHeight * 0.28)}" y2="${f(cy + hr - 0.4)}" stroke="#9ca3af" stroke-width="0.2"/>`);
    } else if (kind === "bhcs") {
      const dome = `M${f(x0 + headHeight)},${f(cy - hr)} Q${f(x0 - headHeight * 0.15)},${f(cy - hr * 0.72)} ${f(x0)},${f(cy)} Q${f(x0 - headHeight * 0.15)},${f(cy + hr * 0.72)} ${f(x0 + headHeight)},${f(cy + hr)} Z`;
      shapes.push(`<path d="${dome}" fill="#f3f4f6" stroke="#111827" stroke-width="0.35"/>`);
    } else if (kind === "fhcs") {
      const cone = `M${f(x0)},${f(cy - hr)} L${f(x0 + headHeight)},${f(cy - sr)} L${f(x0 + headHeight)},${f(cy + sr)} L${f(x0)},${f(cy + hr)} Z`;
      shapes.push(`<path d="${cone}" fill="#f3f4f6" stroke="#111827" stroke-width="0.35"/>`);
    } else {
      shapes.push(`<rect x="${f(x0)}" y="${f(cy - hr)}" width="${f(headHeight)}" height="${f(headDia)}" rx="0.2" fill="#f3f4f6" stroke="#111827" stroke-width="0.35"/>`);
      shapes.push(`<line x1="${f(x0)}" y1="${f(cy - hr * 0.5)}" x2="${f(x0 + headHeight)}" y2="${f(cy - hr * 0.5)}" stroke="#6b7280" stroke-width="0.22"/>`);
      shapes.push(`<line x1="${f(x0)}" y1="${f(cy + hr * 0.5)}" x2="${f(x0 + headHeight)}" y2="${f(cy + hr * 0.5)}" stroke="#6b7280" stroke-width="0.22"/>`);
    }
    const tip = Math.min(0.6, sr * 0.35);
    const shankPath = `M${f(shankStart)},${f(cy - sr)} L${f(xEnd - tip)},${f(cy - sr)} L${f(xEnd)},${f(cy - sr + tip)} L${f(xEnd)},${f(cy + sr - tip)} L${f(xEnd - tip)},${f(cy + sr)} L${f(shankStart)},${f(cy + sr)} Z`;
    shapes.push(`<path d="${shankPath}" fill="#ffffff" stroke="#111827" stroke-width="0.35"/>`);
    const pitch = Math.max(0.5, d * 0.22);
    for (let tx = shankStart + pitch; tx < xEnd - tip - 0.3; tx += pitch) {
      shapes.push(`<line x1="${f(tx)}" y1="${f(cy - sr + 0.15)}" x2="${f(tx + pitch * 0.45)}" y2="${f(cy + sr - 0.15)}" stroke="#9ca3af" stroke-width="0.18"/>`);
    }
  }

  // Nominal length dimension line (under-head for cap/button/hex, overall for countersunk/insert)
  const dimStart = kind === "fhcs" || kind === "insert" ? x0 : shankStart;
  const dimY = f(padTop + maxH + 2.4);
  shapes.push(`<line x1="${f(dimStart)}" y1="${f(cy + d / 2 + 0.5)}" x2="${f(dimStart)}" y2="${f(dimY + 0.9)}" stroke="#6b7280" stroke-width="0.2"/>`);
  shapes.push(`<line x1="${f(xEnd)}" y1="${f(cy + d / 2 + 0.5)}" x2="${f(xEnd)}" y2="${f(dimY + 0.9)}" stroke="#6b7280" stroke-width="0.2"/>`);
  shapes.push(`<line x1="${f(dimStart)}" y1="${f(dimY)}" x2="${f(xEnd)}" y2="${f(dimY)}" stroke="#374151" stroke-width="0.24"/>`);
  const safeLabel = escapeXml(profile.label);
  shapes.push(
    `<text x="${f((dimStart + xEnd) / 2)}" y="${f(dimY + 2.3)}" text-anchor="middle" font-family="ui-monospace, SFMono-Regular, monospace" font-size="2.1" fill="#374151">${safeLabel}</text>`,
  );

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${widthMm}mm" height="${heightMm}mm" viewBox="0 0 ${widthMm} ${heightMm}" role="img" aria-label="1:1 actual size ${safeLabel}">${shapes.join("")}</svg>`;
  return { svg, widthMm, heightMm, profile };
}
