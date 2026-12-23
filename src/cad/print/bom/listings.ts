import type { BomChoices, Bought, BoughtListing, ListingVerdict, PartSpecs, SpecValue } from "./types";

/**
 * Browser-safe pack pricing, multi-store listing selection, and structured CAD
 * spec-diff helpers shared by the Print tab BOM, cost estimates, and shopping rollup.
 */

export interface SpecDiff {
  key: string;
  required: SpecValue;
  actual?: SpecValue;
  status: "match" | "missing" | "mismatch";
}

/** ISO metric coarse pitch (mm) keyed by base thread size, used when one side omits pitch. */
const ISO_COARSE_PITCH: Record<string, number> = {
  "1.6": 0.35,
  "2": 0.4,
  "2.5": 0.45,
  "3": 0.5,
  "3.5": 0.6,
  "4": 0.7,
  "5": 0.8,
  "6": 1.0,
  "8": 1.25,
  "10": 1.5,
  "12": 1.75,
};

/** Equivalent fastener standard aliases (normalized lowercase alphanumerics). */
const STANDARD_GROUPS: readonly (readonly string[])[] = [
  ["iso4762", "din912"],
  ["iso73801", "iso7380"],
  ["iso10642", "din7991"],
  ["iso4014", "din931", "iso4017", "din933"],
  ["iso4032", "din934"],
  ["iso7089", "din125", "din125a"],
  ["iso4026", "din913"],
];

/** Non-fit-critical metadata keys shown for reference without blocking cost totals on phrasing differences. */
const ADVISORY_SPEC_KEYS = new Set(["kind", "standard"]);

/** Composite key storing a user's verdict override for one part's listing. */
export const verdictKey = (partName: string, listingId: string): string => `${partName}\0${listingId}`;

/** How many packs must be ordered to cover `count` needed units (or `count` itself when `pack` is unset or <= 1). */
export function packsNeeded(count: number, pack?: number): number {
  if (!pack || !Number.isFinite(pack) || pack <= 1) return Math.max(0, count);
  return Math.max(1, Math.ceil(Math.max(0, count) / Math.floor(pack)));
}

/** Total units received into inventory when ordering enough packs to cover `count`. */
export function receivedQuantity(count: number, pack?: number): number {
  if (!pack || !Number.isFinite(pack) || pack <= 1) return Math.max(1, Math.round(count));
  const p = Math.floor(pack);
  return packsNeeded(count, p) * p;
}

/** Total USD spent to buy `count` units: full pack cost when `pack > 1`, else unit price times count. */
export function lineCostUsd(count: number, price: number, pack?: number): number {
  if (!pack || !Number.isFinite(pack) || pack <= 1) return count * price;
  return packsNeeded(count, pack) * price;
}

/** Derive a concise store display label from a shop URL when no explicit market name was provided. */
export function marketFromUrl(url: string): string {
  try {
    const host = new URL(url).hostname.replace(/^www\./i, "").toLowerCase();
    if (host.includes("amazon.")) return "Amazon";
    if (host.includes("aliexpress.")) return "AliExpress";
    if (host.includes("mcmaster.")) return "McMaster-Carr";
    if (host.includes("digikey.")) return "DigiKey";
    if (host.includes("mouser.")) return "Mouser";
    if (host.includes("bambulab.")) return "Bambu Lab";
    return host.split(".")[0] ? host.split(".")[0]!.replace(/^./, (c) => c.toUpperCase()) : host;
  } catch {
    return "Shop";
  }
}

function standardsMatch(a: string, b: string): boolean {
  const na = a.replace(/[^a-z0-9]/g, "");
  const nb = b.replace(/[^a-z0-9]/g, "");
  if (na === nb) return true;
  return STANDARD_GROUPS.some((g) => g.includes(na) && g.includes(nb));
}

function threadsMatch(a: string, b: string): boolean {
  const ma = /^m(\d+(?:\.\d+)?)(?:-([\d.]+))?$/.exec(a);
  const mb = /^m(\d+(?:\.\d+)?)(?:-([\d.]+))?$/.exec(b);
  if (!ma || !mb || ma[1] !== mb[1]) return false;
  const pa = ma[2] !== undefined ? Number(ma[2]) : undefined;
  const pb = mb[2] !== undefined ? Number(mb[2]) : undefined;
  if (pa !== undefined && pb !== undefined) return Math.abs(pa - pb) <= 1e-3;
  // When only one side states a pitch, accept it only if it matches the ISO coarse pitch for that size.
  const coarse = ISO_COARSE_PITCH[ma[1]!];
  if (coarse === undefined) return pa === undefined && pb === undefined;
  return Math.abs((pa ?? coarse) - (pb ?? coarse)) <= 1e-3;
}

/** Normalize a scalar spec for comparison (case-insensitive strings, float tolerance, thread pitch, ISO/DIN aliases). */
function specsMatch(key: string, required: SpecValue, actual: SpecValue): boolean {
  if (typeof required === "number" && typeof actual === "number") return Math.abs(required - actual) <= 1e-3;
  if (typeof required === "boolean" && typeof actual === "boolean") return required === actual;
  const r = String(required).trim().toLowerCase();
  const a = String(actual).trim().toLowerCase();
  if (r === a) return true;
  const rn = Number(r);
  const an = Number(a);
  if (r !== "" && a !== "" && Number.isFinite(rn) && Number.isFinite(an)) return Math.abs(rn - an) <= 1e-3;
  if (key === "standard" && standardsMatch(r, a)) return true;
  if (threadsMatch(r, a)) return true;
  return false;
}

/** Compare CAD-required specs against a listing's recorded specs; skips listings without recorded specs. */
export function specDiffs(required: PartSpecs | undefined, actual: PartSpecs | undefined): SpecDiff[] {
  if (!required || !actual || !Object.keys(actual).length) return [];
  const entries = Object.entries(required);
  if (!entries.length) return [];
  return entries.map(([key, req]) => {
    const has = Object.prototype.hasOwnProperty.call(actual, key) && actual[key] !== undefined && actual[key] !== "";
    if (!has) return { key, required: req, status: "missing" };
    const val = actual[key]!;
    return { key, required: req, actual: val, status: specsMatch(key, req, val) ? "match" : "mismatch" };
  });
}

/** Effective review verdict for a listing (document override takes precedence over program default). */
export function effectiveVerdict(partName: string, listing: BoughtListing, choices?: BomChoices): ListingVerdict {
  return choices?.verdicts?.[verdictKey(partName, listing.id)] ?? listing.verdict ?? "unverified";
}

/** Whether a listing has unapproved fit-critical spec mismatches or missing required specs. */
export function listingNeedsReview(part: Bought, listing: BoughtListing, choices?: BomChoices): boolean {
  const verdict = effectiveVerdict(part.name, listing, choices);
  if (verdict === "approved" || verdict === "rejected") return false;
  const diffs = specDiffs(part.specs, listing.specs);
  return diffs.some((d) => !ADVISORY_SPEC_KEYS.has(d.key) && d.status !== "match");
}

/** Whether a listing is eligible to contribute to cost totals (not rejected, and no unapproved fit-critical mismatch). */
function listingCounted(part: Bought, listing: BoughtListing, choices?: BomChoices): boolean {
  const verdict = effectiveVerdict(part.name, listing, choices);
  if (verdict === "rejected") return false;
  if (verdict === "approved") return true;
  const diffs = specDiffs(part.specs, listing.specs);
  return !diffs.some((d) => !ADVISORY_SPEC_KEYS.has(d.key) && d.status === "mismatch");
}

/** All store listings available for a bought part, synthesizing a single primary listing when only `url`/`price` are declared. */
export function allListings(part: Bought): BoughtListing[] {
  if (part.listings?.length) return part.listings;
  if (!part.url && part.price === undefined) return [];
  return [
    {
      id: "primary",
      market: part.url ? marketFromUrl(part.url) : "Shop",
      url: part.url ?? "",
      ...(part.price !== undefined ? { price: part.price } : {}),
      ...(part.pack !== undefined ? { pack: part.pack } : {}),
    },
  ];
}

export interface ActiveOffer {
  listing?: BoughtListing;
  url?: string;
  price?: number;
  pack?: number;
  needsReview: boolean;
  excludedFromTotal: boolean;
}

/** Select the active store offer for a bought part given user listing picks and review verdicts. */
export function activeOffer(part: Bought, choices?: BomChoices): ActiveOffer {
  const list = allListings(part);
  if (!list.length) return { needsReview: false, excludedFromTotal: false };
  const pickedId = choices?.picked?.[part.name];
  const picked = pickedId ? list.find((l) => l.id === pickedId) : undefined;
  const chosen =
    (picked && effectiveVerdict(part.name, picked, choices) !== "rejected" ? picked : undefined) ??
    list.find((l) => listingCounted(part, l, choices)) ??
    list.find((l) => effectiveVerdict(part.name, l, choices) !== "rejected") ??
    list[0]!;
  const counted = listingCounted(part, chosen, choices);
  const needsReview = listingNeedsReview(part, chosen, choices);
  return {
    listing: chosen,
    ...(chosen.url ? { url: chosen.url } : {}),
    ...(chosen.price !== undefined ? { price: chosen.price } : {}),
    ...(chosen.pack !== undefined ? { pack: chosen.pack } : {}),
    needsReview,
    excludedFromTotal: !counted,
  };
}
