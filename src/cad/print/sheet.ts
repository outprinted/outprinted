import { capital, fmt, plural } from "@platform/shared/fmt.ts";
import { loadedSession } from "../../document/session";
import { builtVersion } from "../../engine/build/state";
import type { Exporter } from "../../engine/output/exporter";
import { brand } from "../../shared/built";
import { PRINT_SHEET } from "../../shared/exports";
import { projectFile } from "../../store/project";
import { readPython } from "../build123d/program";
import { measurementsOn } from "../measure/measurements";
import { sizeRow, sizesOnFile, unconfirmed } from "../measure/sizes";
import { cadExported } from "../read";
import { viewSheet } from "../sheet";
import { billOf, slicesSaid } from "./bill";
import { activeOffer } from "./bom/listings";
import { listOf } from "./bom/lists";
import type { BomChoices, Bought, Purchase, Stock } from "./bom/types";
import { scopeOfBuild } from "./cards";
import type { PrintDoc } from "./choices";
import { isOwn, printerNow } from "./chosen";
import { estimateBuildCost, formatLinePrice, formatUsd } from "./cost";
import { presetNow, printPlan } from "./file";
import { printSettings } from "./group";
import { readInventory } from "./inventory/store";
import { changedSaid } from "./options";
import { pieceSlug } from "./settings";
import { grams, presetSaid, printTime } from "./shared";
import { slicedBefore } from "./slice";
import { allSliced, ofPlate, sliceAt, slicedPlates, slicesIn, totalsOf } from "./sliced";
import { cardsOf, type Group as StepGroup, stepsOf } from "./steps";

/**
 * Offline A4 printable HTML export (`sheet`): self-contained document with no
 * external URLs or scripts, combining assembled/exploded/plate renders,
 * cached slicer metrics & cost estimates, parts & per-piece overrides, bought
 * parts BOM, measured sizes, open warnings, and evaluated `how-to-print.md`.
 */

const STEPS_FILE = "how-to-print.md";
const SAFE_HEX = /^#[0-9a-fA-F]{3,8}$/;
const SAFE_PNG_DATA_URL = /^data:image\/png;base64,[A-Za-z0-9+/=]+$/;

interface PrintSheetPart {
  name: string;
  count: number;
  colors: Array<string | null>;
  size: [number, number, number];
  plates: number[];
  /** What is set of it alone, in words. */
  settings: string[];
}

interface PrintSheetPlate {
  index: number;
  pieces: string[];
  picture: string | null;
  seconds?: number;
  swaps?: number;
  pauses: Array<{ z: number; pieces: string[] }>;
}

interface PrintSheetSize {
  title: string;
  step: string;
  reading: string;
  how: string;
  unsure: boolean;
}

interface PrintSheetData {
  brandName: string;
  title: string;
  version: number;
  date: string;
  printer: string;
  nozzle: string;
  bed?: [number, number, number];
  material: string;
  layerHeight?: number;
  process?: string;
  /** What is set of the whole print, in words. */
  settings: string[];
  supports: "Yes" | "No" | "—";
  sliced?: {
    slicer: string;
    bed: string;
    seconds: number;
    totalGrams: number;
    swaps: number;
    wastedGrams: number;
    filament: Array<{ material: string; color: string | null; grams: number }>;
  };
  assembled?: string | null;
  exploded?: string | null;
  plates: PrintSheetPlate[];
  parts: PrintSheetPart[];
  bought: Bought[];
  purchases?: Record<string, Purchase>;
  bomChoices?: BomChoices;
  stock?: Stock[];
  sizes: PrintSheetSize[];
  checks: string[];
  steps: StepGroup[];
}

/**
 * Self-contained A4 print sheet exporter. Sets `asBuilt: true` so `exportFile`
 * hands over the assembled document (for assembled/exploded renders) while
 * `printPlan` and `billOf` handle `printLayout` internally.
 */
export const PRINT_SHEET_EXPORTER: Exporter = {
  ...PRINT_SHEET,
  asBuilt: true,
  async make(s: PrintDoc) {
    const ready = cadExported(s);
    if ("refused" in ready) return ready;
    const built = builtVersion(s);
    const { settings } = printSettings(await readPython(built.code));
    const { printer: chosenPrinter } = printerNow();

    const [plan, bill, { slicing, short, hurried }, assembledShot, explodedShot, measText, stepsBytes, stock] = await Promise.all([
      printPlan(s),
      billOf(s),
      slicedBefore(s).then((had) => slicesSaid(s, had)),
      viewSheet(s, { views: ["isometric"], hardware: true, width: 520 }),
      viewSheet(s, { views: ["isometric"], hardware: true, apart: true, width: 520 }),
      measurementsOn(s).catch(() => undefined),
      projectFile(built.filesId, STEPS_FILE).catch(() => undefined),
      readInventory().catch(() => [] as Stock[]),
    ]);

    const planned = plan && "plates" in plan ? plan : null;
    const slices = slicesIn(slicing);
    const totals = slices && allSliced(slices) ? totalsOf(slices) : null;
    const assembled = assembledShot && typeof assembledShot === "object" ? assembledShot.dataUrl : null;
    const exploded = explodedShot && typeof explodedShot === "object" && !explodedShot.shows.includes("nothing pulled apart") ? explodedShot.dataUrl : null;

    const plates: PrintSheetPlate[] = (planned?.plates ?? []).map((p, i) => {
      const sliced = sliceAt(slices, i);
      return { index: i + 1, pieces: p.pieces, picture: p.picture, ...(sliced ? { seconds: sliced.seconds, swaps: sliced.swaps } : {}), pauses: p.pauses.map((h) => ({ z: h.z, pieces: h.pieces })) };
    });

    // What prints: what the program asks, and over it what the person set on the Print tab.
    const choices = s.printChoices;
    const set = { ...planned?.asked, ...choices?.changed };
    const parts: PrintSheetPart[] = (bill?.printed ?? []).map((row) => {
      const piece = planned?.pieces.find((p) => row.setting && p.key === pieceSlug(row.setting));
      return { name: row.name, count: row.count, colors: row.colors, size: row.size, plates: piece?.plates.map((at) => at + 1) ?? [], settings: piece ? changedSaid({ ...piece.asked, ...choices?.pieces?.[piece.key]?.changed }, "piece") : [] };
    });

    const allSizes = sizesOnFile(measText);
    const doubt = unconfirmed(measText);
    const doubtKeys = new Set(doubt.map((x) => `${x.sheet}/${x.step}`));
    const sizes: PrintSheetSize[] = allSizes.map((x) => {
      const row = sizeRow(x);
      return { title: x.title, step: x.step, reading: row.reading, how: row.how, unsure: doubtKeys.has(`${x.sheet}/${x.step}`) };
    });

    const checks: string[] = [];
    if (plan && "refused" in plan) checks.push(`Print layout refused: ${plan.refused}`);
    if (planned) {
      checks.push(...planned.oversize);
      for (const pl of planned.plates) {
        checks.push(...[...pl.support, ...pl.tips].map(({ said }) => said));
      }
      for (const z of planned.unpaused) checks.push(`Pause height ${fmt(z, 2)} mm passes through no piece`);
    }
    checks.push(...[...short, ...hurried].map(({ said }) => said), ...(bill?.uncounted ?? []));
    if (slices) for (const { at, plate } of slicedPlates(slices)) if (plate.warning) checks.push(capital(ofPlate(slices, at, plate.warning)));
    for (const x of doubt) {
      const row = sizeRow(x);
      checks.push(`Unconfirmed measurement: ${x.title} (${row.reading}) — verify fit on a test print`);
    }

    let steps: StepGroup[] = [];
    if (stepsBytes) {
      const raw = new TextDecoder().decode(stepsBytes);
      const evaluated = stepsOf(raw, await scopeOfBuild(s));
      steps = cardsOf(evaluated).filter((g) => g.intro.length > 0 || g.cards.length > 0);
    }

    const process = planned?.process;
    const supports = set.enable_support ?? (process && (await presetNow("process", process.name))?.enable_support);

    const bought = (s.shown?.read.bought as Bought[] | undefined) ?? [];
    const session = loadedSession(s.id);
    const purchases = session?.purchases;
    const bomChoices = session?.bomChoices;

    const html = renderPrintSheet({
      brandName: brand().name,
      title: s.title?.trim() || "Untitled part",
      version: Math.max(1, s.history.length),
      date: new Date().toISOString().slice(0, 10),
      printer: planned?.printer ?? (isOwn(chosenPrinter) ? "Custom printer" : chosenPrinter.name),
      nozzle: "0.4 mm",
      ...(planned?.bed ? { bed: planned.bed } : {}),
      material: [...new Set(planned?.filaments.map((f) => presetSaid(f.preset)))].join(", ") || (settings.material ?? "PLA"),
      ...(process ? { process: process.name, layerHeight: process.height } : {}),
      settings: [...changedSaid(set, "print"), ...(settings.variableLayers ? ["Variable layers"] : []), ...(settings.singleColor ? ["Single color"] : [])],
      supports: supports === undefined ? "—" : supports === "1" ? "Yes" : "No",
      ...(slices && totals ? { sliced: { slicer: slices.slicer, bed: slices.bed, seconds: totals.seconds, totalGrams: totals.grams, swaps: totals.swaps, wastedGrams: totals.flushed + totals.tower, filament: totals.filament } } : {}),
      assembled,
      exploded,
      plates,
      parts,
      bought,
      ...(purchases ? { purchases } : {}),
      ...(bomChoices ? { bomChoices } : {}),
      stock,
      sizes,
      checks,
      steps,
    });

    return { body: html, contentType: "text/html; charset=utf-8" };
  },
};

const esc = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
const safeHex = (color: string | null): string | null => (color && SAFE_HEX.test(color.trim()) ? color.trim() : null);
const safePng = (url: string | null | undefined): string | null => (url && SAFE_PNG_DATA_URL.test(url) ? url : null);
const safeUrl = (raw: string | undefined): string | null => {
  if (!raw) return null;
  try {
    const u = new URL(raw.trim());
    return u.protocol === "https:" || u.protocol === "http:" ? u.href : null;
  } catch {
    return null;
  }
};

const swatch = (color: string | null): string => {
  const hex = safeHex(color);
  return hex ? `<span class="dot" style="background:${hex}"></span>` : `<span class="dot empty"></span>`;
};

/** Escape and convert a small safe subset of inline Markdown (code, bold, italic). */
function inlineMarkdown(raw: string): string {
  const parts = raw.split("`");
  return parts
    .map((part, i) => {
      const safe = esc(part);
      if (i % 2 === 1 && i < parts.length - 1) return `<code>${safe}</code>`;
      return safe.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>").replace(/\*([^*]+)\*/g, "<em>$1</em>");
    })
    .join("");
}

/** Render escaped Markdown blocks (paragraphs, headings, lists, fences) with zero raw HTML passthrough. */
function renderMarkdown(md: string): string {
  const lines = md.replace(/<!--[\s\S]*?-->/g, "").split(/\r?\n/);
  const out: string[] = [];
  let list: "ul" | "ol" | null = null;
  let fence: string[] | null = null;
  const closeList = () => {
    if (list) {
      out.push(`</${list}>`);
      list = null;
    }
  };
  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) {
      closeList();
      if (fence === null) fence = [];
      else {
        out.push(`<pre><code>${esc(fence.join("\n"))}</code></pre>`);
        fence = null;
      }
      continue;
    }
    if (fence !== null) {
      fence.push(line);
      continue;
    }
    const trimmed = line.trim();
    if (!trimmed) {
      closeList();
      continue;
    }
    const heading = /^#{1,6}\s+(.*)$/.exec(trimmed);
    if (heading) {
      closeList();
      out.push(`<h5>${inlineMarkdown(heading[1])}</h5>`);
      continue;
    }
    const ul = /^[-*]\s+(.*)$/.exec(trimmed);
    if (ul) {
      if (list !== "ul") {
        closeList();
        out.push("<ul>");
        list = "ul";
      }
      out.push(`<li>${inlineMarkdown(ul[1])}</li>`);
      continue;
    }
    const ol = /^\d+\.\s+(.*)$/.exec(trimmed);
    if (ol) {
      if (list !== "ol") {
        closeList();
        out.push("<ol>");
        list = "ol";
      }
      out.push(`<li>${inlineMarkdown(ol[1])}</li>`);
      continue;
    }
    closeList();
    out.push(`<p>${inlineMarkdown(trimmed)}</p>`);
  }
  closeList();
  if (fence !== null) out.push(`<pre><code>${esc(fence.join("\n"))}</code></pre>`);
  return out.join("");
}

/** Render a complete offline A4 printable HTML document from structured print sheet data. */
function renderPrintSheet(d: PrintSheetData): string {
  const cost = estimateBuildCost({ filament: d.sliced?.filament, bought: d.bought, purchases: d.purchases, bomChoices: d.bomChoices, stock: d.stock });
  const costLabel = cost.hasFilament || cost.hasHardware ? `${formatUsd(cost.totalUsd)}${cost.unpricedCount ? "+" : ""}` : "—";
  const costSub = cost.hasFilament && cost.hasHardware ? `mat ${formatUsd(cost.filamentUsd)} · hw ${formatUsd(cost.hardwareUsd)}` : cost.hasFilament ? "est. filament" : cost.hasHardware ? "hardware only" : "";

  const metaLines = [
    d.printer.toLowerCase().includes("nozzle") ? d.printer : `${d.printer} · ${d.nozzle}`,
    [d.material, d.layerHeight !== undefined && `${fmt(d.layerHeight, 2)} mm`, d.bed && `${d.bed.map((v) => fmt(v)).join(" × ")} mm`].filter(Boolean).join(" · "),
    d.date,
  ];

  const assembled = safePng(d.assembled);
  const exploded = safePng(d.exploded);
  const firstPlatePic = safePng(d.plates[0]?.picture);
  const heroCards: Array<{ label: string; src: string }> = [];
  if (assembled) heroCards.push({ label: "Assembled", src: assembled });
  if (exploded) heroCards.push({ label: "Exploded", src: exploded });
  else if (firstPlatePic && d.plates.length === 1) heroCards.push({ label: "Plate 1 layout", src: firstPlatePic });

  const stockList = d.stock ? [...d.stock] : undefined;
  const boughtRows = d.bought.map((b) => {
    const status = listOf(b, d.purchases, stockList);
    const offer = activeOffer(b, d.bomChoices);
    const href = safeUrl(offer.url ?? b.url);
    const name = href ? `<a href="${esc(href)}" rel="noopener noreferrer">${esc(b.name)}</a>` : esc(b.name);
    const price = !offer.excludedFromTotal && offer.price !== undefined && Number.isFinite(offer.price) ? formatLinePrice(b.count, offer.price, offer.pack) : "—";
    return `<tr><td>${name}</td><td class="mono num">${b.count}</td><td><span class="tag tag-${status}">${status}</span></td><td class="mono num">${esc(price)}</td></tr>`;
  });

  const showPlateGrid = d.plates.length > 0 && !(heroCards.some((c) => c.label === "Plate 1 layout") && d.plates.length === 1 && d.plates[0].pauses.length === 0);

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(d.title)} v${d.version} — ${esc(d.brandName)} print sheet</title>
<style>
  @page { size: A4; margin: 12mm; }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 20px;
    background: #eceef1;
    color: #16181d;
    font: 11px/1.42 system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    -webkit-print-color-adjust: exact;
    print-color-adjust: exact;
  }
  .sheet {
    max-width: 210mm;
    margin: 0 auto;
    background: #ffffff;
    border: 1px solid #d5d7dc;
    border-radius: 4px;
    padding: 16mm 16mm 14mm;
    box-shadow: 0 10px 28px rgba(0, 0, 0, 0.08);
  }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; font-variant-numeric: tabular-nums; }
  .num { text-align: right; white-space: nowrap; }
  .muted { color: #5c616c; }
  .kicker { font-size: 9px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.06em; color: #5c616c; margin: 0 0 4px; }
  header { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; padding-bottom: 10px; border-bottom: 1.5px solid #16181d; }
  .brand { font-size: 10px; font-weight: 700; letter-spacing: 0.02em; color: #16181d; margin-bottom: 3px; }
  h1 { margin: 0; font-size: 20px; font-weight: 700; letter-spacing: -0.02em; line-height: 1.15; }
  h1 .ver { font-weight: 400; font-size: 14px; color: #676c77; margin-left: 6px; }
  .sub { margin-top: 3px; font-size: 10px; color: #5c616c; }
  .meta { text-align: right; font-size: 10px; color: #454a54; line-height: 1.5; white-space: nowrap; }
  .stats { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 10px; padding: 9px 0; border-bottom: 1px solid #dfe1e6; }
  .stat-k { font-size: 9px; text-transform: uppercase; letter-spacing: 0.05em; color: #676c77; }
  .stat-v { font-size: 14px; font-weight: 700; color: #111317; margin-top: 1px; }
  .stat-s { font-size: 9px; color: #676c77; }
  .notice { margin: 8px 0 0; padding: 6px 8px; background: #f5f6f8; border: 1px solid #e1e3e8; border-radius: 3px; font-size: 10px; color: #4d525d; }
  .section { margin-top: 13px; break-inside: avoid; }
  .hero { display: grid; grid-template-columns: repeat(${Math.max(1, heroCards.length)}, minmax(0, 1fr)); gap: 10px; margin-top: 12px; break-inside: avoid; }
  .frame { border: 1px solid #dfe1e6; border-radius: 3px; padding: 6px; background: #f6f7f9; }
  .frame img { display: block; width: 100%; height: auto; max-height: 58mm; object-fit: contain; background: #15171b; border-radius: 2px; }
  .frame .cap { font-size: 9px; text-transform: uppercase; letter-spacing: 0.05em; color: #5c616c; margin-bottom: 4px; display: flex; justify-content: space-between; gap: 6px; }
  .frame .cap .mono { text-transform: none; letter-spacing: 0; }
  .plates { display: grid; grid-template-columns: repeat(${Math.min(3, Math.max(1, d.plates.length))}, minmax(0, 1fr)); gap: 8px; }
  .plate-meta { margin-top: 4px; font-size: 9.5px; color: #2c303a; }
  .pause { margin-top: 2px; font-size: 9px; color: #8a5300; background: #fff6e5; border: 1px solid #f0d7a8; border-radius: 2px; padding: 1px 4px; }
  .two { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; align-items: start; }
  table { width: 100%; border-collapse: collapse; font-size: 10px; }
  th { text-align: left; font-size: 8.5px; text-transform: uppercase; letter-spacing: 0.05em; color: #676c77; border-bottom: 1px solid #cfd2d8; padding: 4px 8px; font-weight: 700; }
  td { padding: 4px 8px; border-bottom: 1px solid #eceef1; color: #1d2026; vertical-align: top; }
  th:first-child, td:first-child { padding-left: 0; }
  th:last-child, td:last-child { padding-right: 0; }
  tr.off td { color: #8a909c; text-decoration: line-through; }
  .dot { display: inline-block; width: 8px; height: 8px; border-radius: 2px; border: 1px solid rgba(0,0,0,0.25); vertical-align: middle; margin-right: 3px; }
  .dot.empty { background: repeating-linear-gradient(45deg,#e5e7eb,#e5e7eb 2px,#fff 2px,#fff 4px); }
  .pill { display: inline-block; padding: 0 4px; border-radius: 2px; font-size: 9px; border: 1px solid #c7d9ea; background: #edf5fc; color: #0b5d8c; }
  .tag { display: inline-block; padding: 0 4px; border-radius: 2px; font-size: 8.5px; text-transform: uppercase; letter-spacing: 0.04em; font-weight: 600; }
  .tag-have { background: #e8f6ee; color: #156e3f; }
  .tag-shipping { background: #edf4fc; color: #0b5d8c; }
  .tag-buy { background: #fff3dc; color: #8a5300; }
  .unsure { color: #8a5300; font-weight: 600; }
  .checks { list-style: none; margin: 0; padding: 0; }
  .checks li { display: flex; align-items: flex-start; gap: 6px; padding: 2.5px 0; font-size: 10px; color: #262a33; }
  .box { display: inline-block; width: 10px; height: 10px; flex: none; margin-top: 2px; border: 1px solid #676c77; border-radius: 1.5px; }
  .step-group { margin-top: 8px; }
  .step-group h4 { margin: 0 0 4px; font-size: 11px; font-weight: 700; color: #16181d; }
  .step-card { border-left: 2px solid #cfd2d8; padding: 2px 0 2px 8px; margin: 5px 0; break-inside: avoid; }
  .step-card .st-title { font-weight: 600; font-size: 10.5px; color: #16181d; margin-bottom: 2px; }
  .step-card p, .step-card ul, .step-card ol, .step-card pre { margin: 2px 0 4px; font-size: 10px; color: #2c303a; }
  .step-card ul, .step-card ol { padding-left: 16px; }
  .step-card h5 { margin: 4px 0 2px; font-size: 10px; }
  .step-card code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 9.5px; background: #f2f3f6; padding: 0 2px; border-radius: 2px; }
  .step-card pre { background: #f2f3f6; padding: 5px 7px; border-radius: 3px; overflow-x: auto; }
  a { color: #0b5d8c; text-decoration: none; }
  a:hover { text-decoration: underline; }
  footer { margin-top: 16px; padding-top: 7px; border-top: 1px solid #dfe1e6; display: flex; justify-content: space-between; font-size: 9px; color: #676c77; }
  @media print {
    body { background: #ffffff; padding: 0; }
    .sheet { max-width: none; border: none; border-radius: 0; box-shadow: none; padding: 0; }
    a { color: inherit; }
  }
</style>
</head>
<body>
<article class="sheet">
  <header>
    <div>
      <div class="brand">${esc(d.brandName)} · print sheet</div>
      <h1>${esc(d.title)}<span class="ver mono">v${d.version}</span></h1>
      ${d.settings.length ? `<div class="sub">Settings: ${esc(d.settings.join(" · "))}</div>` : ""}
    </div>
    <div class="meta mono">${metaLines.map((l) => `<div>${esc(l)}</div>`).join("")}</div>
  </header>

  <section class="stats" aria-label="Summary">
    <div><div class="stat-k">Print time</div><div class="stat-v mono">${d.sliced ? esc(printTime(d.sliced.seconds)) : "—"}</div></div>
    <div><div class="stat-k">Filament</div><div class="stat-v mono">${d.sliced ? esc(grams(d.sliced.totalGrams)) : "—"}</div>${d.sliced && d.sliced.swaps > 0 ? `<div class="stat-s">${esc(plural(d.sliced.swaps, "swap"))} · ${esc(grams(d.sliced.wastedGrams))} waste</div>` : ""}</div>
    <div><div class="stat-k">Plates</div><div class="stat-v mono">${d.plates.length || "—"}</div></div>
    <div><div class="stat-k">Est. cost</div><div class="stat-v mono">${esc(costLabel)}</div>${costSub ? `<div class="stat-s">${esc(costSub)}</div>` : ""}</div>
    <div><div class="stat-k">Supports</div><div class="stat-v">${d.supports}</div></div>
  </section>

  ${!d.sliced ? `<p class="notice">${d.plates.some((pl) => pl.seconds !== undefined) ? "Some plates are not sliced yet" : "Not sliced yet"} — slice every plate on the Print tab in ${esc(d.brandName)} to include print time, filament weight, and material cost.</p>` : ""}

  ${heroCards.length ? `<section class="hero">${heroCards.map((c) => `<div class="frame"><div class="cap"><span>${esc(c.label)}</span></div><img src="${c.src}" alt="${esc(c.label)} view of ${esc(d.title)}"></div>`).join("")}</section>` : ""}

  ${showPlateGrid ? `<section class="section"><div class="kicker">Plates (${d.plates.length})</div><div class="plates">${d.plates
    .map((pl) => {
      const pic = safePng(pl.picture);
      const right = [pl.seconds !== undefined && printTime(pl.seconds), pl.swaps ? plural(pl.swaps, "swap") : null].filter(Boolean).join(" · ");
      return `<div class="frame"><div class="cap"><span>Plate ${pl.index}</span>${right ? `<span class="mono">${esc(right)}</span>` : ""}</div>${pic ? `<img src="${pic}" alt="Plate ${pl.index}">` : ""}<div class="plate-meta">${esc(pl.pieces.join(", "))}</div>${pl.pauses.map((h) => `<div class="pause mono">Pause at ${fmt(h.z, 2)} mm — ${esc(h.pieces.join(", "))}</div>`).join("")}</div>`;
    })
    .join("")}</div></section>` : ""}

  <section class="section ${d.sizes.length ? "two" : ""}">
    <div>
      <div class="kicker">Printed parts &amp; overrides</div>
      <table>
        <thead><tr><th>Part</th><th class="num">Qty</th><th class="num">Size (mm)</th><th class="num">Plate</th><th style="padding-left:14px">Settings</th></tr></thead>
        <tbody>
          ${d.parts
            .map((p) => {
              return `<tr${p.count === 0 ? ' class="off"' : ""}><td>${p.colors.map(swatch).join("")}${esc(p.name)}</td><td class="mono num">${p.count}</td><td class="mono num">${p.size.map((v) => fmt(v, 1)).join(" × ")}</td><td class="mono num">${p.plates.join(", ") || "—"}</td><td class="mono" style="padding-left:14px">${p.settings.length ? `<span class="pill">${esc(p.settings.join(" · "))}</span>` : '<span class="muted">default</span>'}</td></tr>`;
            })
            .join("")}
        </tbody>
      </table>
    </div>
    ${d.sizes.length ? `<div><div class="kicker">Measured sizes</div><table><thead><tr><th>Size</th><th class="num">Reading</th><th>Status</th></tr></thead><tbody>${d.sizes
      .map((s) => `<tr><td><div>${esc(s.title)}</div><div class="muted" style="font-size:8.5px">${esc(s.how)}</div></td><td class="mono num">${esc(s.reading)}</td><td>${s.unsure ? '<span class="unsure">not sure</span>' : '<span class="muted">ok</span>'}</td></tr>`)
      .join("")}</tbody></table></div>` : ""}
  </section>

  ${d.sliced && d.sliced.filament.length ? `<section class="section ${boughtRows.length ? "two" : ""}"><div><div class="kicker">Filament</div><table><thead><tr><th>Material</th><th>Color</th><th class="num">Weight</th></tr></thead><tbody>${d.sliced.filament
    .map((f) => `<tr><td>${swatch(f.color)}${esc(f.material)}</td><td class="mono muted">${esc(f.color ?? "unset")}</td><td class="mono num">${esc(grams(f.grams))}</td></tr>`)
    .join("")}</tbody></table><div class="sub">Sliced with ${esc(d.sliced.slicer)}${d.process ? ` · ${esc(d.process)}` : ""} · ${esc(d.sliced.bed)}</div></div>${boughtRows.length ? renderBoughtTable(boughtRows) : ""}</section>` : boughtRows.length ? `<section class="section">${renderBoughtTable(boughtRows)}</section>` : ""}

  ${d.checks.length ? `<section class="section"><div class="kicker">Check before printing</div><ul class="checks">${d.checks.map((c) => `<li><span class="box" aria-hidden="true"></span><span>${esc(c)}</span></li>`).join("")}</ul></section>` : ""}

  ${d.steps.length ? `<section class="section"><div class="kicker">Print &amp; assembly steps</div>${d.steps
    .map((g) => `<div class="step-group"><h4>${esc(g.title)}</h4>${g.intro ? `<div class="step-card">${renderMarkdown(g.intro)}</div>` : ""}${g.cards
      .map((c) => `<div class="step-card"><div class="st-title">${esc(c.title)}</div>${renderMarkdown(c.body)}</div>`)
      .join("")}</div>`)
    .join("")}</section>` : ""}

  <footer>
    <span>${esc(d.brandName)} · ${esc(d.title)} v${d.version}</span>
    <span>Offline print sheet · A4</span>
  </footer>
</article>
</body>
</html>
`;
}

function renderBoughtTable(rows: string[]): string {
  return `<div><div class="kicker">Bought parts (BOM)</div><table><thead><tr><th>Part</th><th class="num">Qty</th><th>Status</th><th class="num">Price</th></tr></thead><tbody>${rows.join("")}</tbody></table></div>`;
}
