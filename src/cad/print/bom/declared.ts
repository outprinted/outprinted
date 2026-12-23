import type { EchoReader } from "../../../engine/build/echoes";
import type { Reading } from "../../../engine/params/params";
import { type EchoLine, echoTruthy, echoValue } from "../../../shared/echo";
import type { Diagnostic } from "../../../shared/types";
import { BUILD123D } from "../../build123d/names";
import { markedBought } from "../../build123d/tree";
import { marketFromUrl } from "./listings";
import type { Bought, BoughtListing, MarkedBought } from "./types";

/**
 * Bought-parts echo reader (`BOUGHT`) and merger: collects bought parts
 * declared via `echo(bom=...)` or `.bought = True` marks on build solids,
 * warns on malformed or duplicate declarations, and exposes counts to the view.
 */

export const BOUGHT: EchoReader = {
  key: "bought",
  declares: ["bom", "have", "url", "price", "pack"],
  take(lines, { kept }) {
    const { bought, faults, rest } = declared(lines, markedBought(kept));
    return { rest, kept: bought, said: faults.map((message): Diagnostic => ({ code: "bom-declaration", category: "compilation", severity: "warning", message })) };
  },
  tally: (kept) => (Array.isArray(kept) && kept.length ? { code: "bought", message: tally(kept as Bought[]) } : undefined),
  view: (kept) => (Array.isArray(kept) && kept.length ? kept : undefined),
};

export function BOUGHT_NOTES(_read: Reading, readings: Readonly<Record<string, unknown>>): Diagnostic[] {
  const bought = readings.bought;
  const echoed = Array.isArray(bought) ? (bought as Bought[]).reduce((n, b) => n + b.count, 0) - markedBought(readings).length : 0;
  return echoed > 0 ? [{ code: "cannot-tell", category: "geometry", severity: "info", message: `${BUILD123D.name} cannot tell where it declares its bought parts, so the BOM's count of them is not checked against them` }] : [];
}

/**
 * The bought parts a build's echo lines declare (src/shared/echo.ts), each name
 * once with how many times it came — to buy and had apart — in the order
 * first declared; what the report warns of, each at its line: a line that
 * tries to declare a part and does not, which the BOM leaves out, and one
 * that gives a part another url than its first declaration did; and the
 * lines that are no declaration at all. A line tries when it has an
 * argument named `bom`, or begins with the word "bom" as an unnamed one.
 * `have` is taken as a condition is (echo.ts echoTruthy), so `have = 1` is had too,
 * and the arguments may come in any order.
 *
 * A part's link is the first url declared for it, whichever of its
 * declarations gives one: the BOM has one row per part, and the rows, the
 * person's lists and the inventory all go by its name. A declaration that
 * gives another url still counts, so the count stays right while the agent
 * hears of it.
 *
 * Where the language's build marks the bought parts it draws (`marked`),
 * they are declared too, after the echoes, in the program's order, each
 * thing bought one, its page held to the same rule; one of the same name as
 * an echo's is said to be declared twice, which the BOM counts both of.
 */
function declared(
  lines: EchoLine[],
  marked: readonly MarkedBought[] = [],
): { bought: Bought[]; faults: string[]; rest: EchoLine[] } {
  const parts = new Map<string, Bought>();
  const faults: string[] = [];
  const rest: EchoLine[] = [];
  const count = (
    d: Omit<MarkedBought, "have"> & { have: boolean },
    fault: (says: string) => string,
  ) => {
    const key = `${d.have}:${d.name}`;
    const part = parts.get(key);
    if (!part) {
      parts.set(key, {
        name: d.name,
        count: 1,
        ...(d.have ? { have: true as const } : {}),
        ...(d.url ? { url: d.url } : {}),
        ...(d.price !== undefined ? { price: d.price } : {}),
        ...(d.pack !== undefined ? { pack: d.pack } : {}),
        ...(d.specs ? { specs: d.specs } : {}),
        ...(d.listings?.length ? { listings: d.listings } : {}),
      });
    } else {
      part.count++;
      if (d.url && !part.url) part.url = d.url;
      else if (d.url && d.url !== part.url) faults.push(fault(`gives ${d.name} another url than its first declaration, ${part.url}, which the BOM links: give each part one url`));
      if (d.price !== undefined && part.price === undefined) part.price = d.price;
      if (d.pack !== undefined && part.pack === undefined) part.pack = d.pack;
      if (d.specs && !part.specs) part.specs = d.specs;
      if (d.listings?.length && !part.listings?.length) part.listings = d.listings;
    }
  };
  for (const line of lines) {
    const d = declaration(line);
    const fault = (says: string) => `echo: ${line.text} ${says}`;
    if (!d) rest.push(line);
    else if ("why" in d) faults.push(fault(`declares no part the BOM can list: ${d.why}; declare it as the guide says`));
    else count(d, fault);
  }
  const echoed = new Set([...parts.values()].map((b) => b.name));
  const twice = new Set<string>();
  for (const m of marked) {
    const name = m.name.trim();
    const fault = (says: string) => `the part marked bought as ${name} ${says}`;
    const page = m.url === undefined ? null : webPage(m.url);
    if (m.url !== undefined && !page) faults.push(fault(`gives url "${m.url}", which is not a web page's address, one that begins https:// or http://, so the BOM links it nowhere`));
    if (echoed.has(name) && !twice.has(name)) {
      twice.add(name);
      faults.push(fault(`is declared by an echo too, and the BOM counts both: a part drawn and marked bought is declared by its mark alone, so drop its echo`));
    }
    const price = typeof m.price === "number" && Number.isFinite(m.price) && m.price >= 0 ? m.price : undefined;
    const pack = typeof m.pack === "number" && Number.isInteger(m.pack) && m.pack >= 1 ? m.pack : undefined;
    const listings = cleanListings(m.listings);
    count(
      {
        name,
        have: !!m.have,
        ...(page ? { url: page } : {}),
        ...(price !== undefined ? { price } : {}),
        ...(pack !== undefined ? { pack } : {}),
        ...(m.specs && Object.keys(m.specs).length ? { specs: m.specs } : {}),
        ...(listings?.length ? { listings } : {}),
      },
      fault,
    );
  }
  return { bought: [...parts.values()], faults, rest };
}

function cleanListings(raw: readonly BoughtListing[] | undefined): BoughtListing[] | undefined {
  if (!raw?.length) return undefined;
  const out: BoughtListing[] = [];
  const seen = new Set<string>();
  for (const [i, item] of raw.entries()) {
    const url = webPage(item.url);
    if (!url) continue;
    const id = item.id?.trim() || `offer-${i + 1}`;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      market: item.market?.trim() || marketFromUrl(url),
      url,
      ...(typeof item.price === "number" && Number.isFinite(item.price) && item.price >= 0 ? { price: Math.round(item.price * 10000) / 10000 } : {}),
      ...(typeof item.pack === "number" && Number.isInteger(item.pack) && item.pack >= 1 ? { pack: item.pack } : {}),
      ...(item.title?.trim() ? { title: item.title.trim() } : {}),
      ...(item.note?.trim() ? { note: item.note.trim() } : {}),
      ...(item.verdict ? { verdict: item.verdict } : {}),
      ...(item.specs && Object.keys(item.specs).length ? { specs: item.specs } : {}),
    });
  }
  return out.length ? out : undefined;
}

/** The bought parts as the build report counts them: "bought: 4× M3 screw; 2× magnet (https://…) · have: 1× washer". */
function tally(bought: Bought[]): string {
  const list = (had: boolean) =>
    bought
      .filter((b) => !!b.have === had)
      .map((b) => `${b.count}× ${b.name}${b.url ? ` (${b.url})` : ""}`)
      .join("; ");
  return [["bought", list(false)], ["have", list(true)]].filter(([, l]) => l).map(([k, l]) => `${k}: ${l}`).join(" · ");
}

/** What one echo line declares: a part, what keeps it from being one, or nothing when it does not try. */
function declaration({ text, args }: EchoLine): { name: string; have: boolean; url?: string; price?: number; pack?: number } | { why: string } | null {
  if (!args) return /^\s*bom = "/.test(text) ? { why: "its name does not end on the line: a line break in the name cuts the echo there" } : null;
  if (args[0] && !args[0].name && /^"bom"$/i.test(args[0].raw)) return { why: '"bom" is an unnamed word here, not the argument bom' };
  const bom = args.find((a) => a.name === "bom");
  if (!bom) return null;
  const name = echoValue(bom.raw);
  if (typeof name !== "string") return { why: `bom is ${bom.raw}, not the part's name as a string` };
  if (!name.trim()) return { why: "bom names no part" };
  const others = args.filter((a) => a !== bom && a.name !== "have" && a.name !== "url" && a.name !== "price" && a.name !== "pack");
  if (others.length) return { why: `it gives ${others.map((a) => a.name ?? a.raw).join(", ")} besides bom, have, url, price and pack: a declaration is one part, made once where each one is placed, so a loop of four declares four` };
  const have = args.find((a) => a.name === "have");
  const part: { name: string; have: boolean; url?: string; price?: number; pack?: number } = { name: name.trim(), have: !!have && echoTruthy(have.raw) };
  const priceArg = args.find((a) => a.name === "price");
  if (priceArg && priceArg.raw !== "undef") {
    const val = echoValue(priceArg.raw);
    if (typeof val !== "number" || !Number.isFinite(val) || val < 0) return { why: `price is ${priceArg.raw}, not a non-negative number in USD` };
    part.price = Math.round(val * 10000) / 10000;
  }
  const packArg = args.find((a) => a.name === "pack");
  if (packArg && packArg.raw !== "undef") {
    const val = echoValue(packArg.raw);
    if (typeof val !== "number" || !Number.isInteger(val) || val < 1) return { why: `pack is ${packArg.raw}, not a positive integer pack size` };
    part.pack = val;
  }
  const url = args.find((a) => a.name === "url");
  // undef is no link: a link is for the size it was found at, so a part whose name follows a slider gives it as `d == 4 ? "https://…" : undef`.
  if (!url || url.raw === "undef") return part;
  const page = echoValue(url.raw);
  if (typeof page !== "string") return { why: `url is ${url.raw}, not the address of the part's page as a string` };
  const link = webPage(page);
  if (!link) return { why: `url "${page}" is not a web page's address, one that begins https:// or http://` };
  return { ...part, url: link };
}

/** An http or https address as a browser opens it, or null for anything else: a bare domain, a javascript: or a file: link. */
function webPage(text: string): string | null {
  try {
    const url = new URL(text.trim());
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
  } catch {
    return null;
  }
}
