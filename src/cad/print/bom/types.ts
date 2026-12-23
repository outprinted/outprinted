import type { PrintChoices } from "../choices";

/**
 * Shared BOM types read by server and browser UI.
 */

/** Scalar engineering requirement or listing value compared during BOM spec checks. */
export type SpecValue = string | number | boolean;

/** Engineering requirements declared by the CAD program or recorded on a store listing. */
export type PartSpecs = Record<string, SpecValue>;

/** Review verdict on a store listing when its specs differ from or omit CAD requirements. */
export type ListingVerdict = "approved" | "rejected" | "unverified";

export const LISTING_VERDICTS: readonly ListingVerdict[] = ["approved", "rejected", "unverified"];

/** One shop listing for a bought part, optionally sold in packs and carrying observed specs. */
export interface BoughtListing {
  /** Stable identifier within the part (e.g., "amazon", "aliexpress", or an index key). */
  id: string;
  /** Human-readable store name (e.g., "Amazon", "AliExpress", "McMaster-Carr"). */
  market: string;
  /** Shop page URL (`http://` or `https://`). */
  url: string;
  /** Price in USD: pack price when `pack > 1`, or per-unit price when `pack` is omitted or `1`. */
  price?: number;
  /** Units included in one purchased pack (positive integer). */
  pack?: number;
  /** Optional short listing title shown in the comparison panel. */
  title?: string;
  /** Specs observed on the listing page, compared against `Bought.specs`. */
  specs?: PartSpecs;
  /** Default verdict declared in the program; overridden per document in `BomChoices.verdicts`. */
  verdict?: ListingVerdict;
  /** Optional brief note (e.g., shipping lead time or substitute caveat). */
  note?: string;
}

/** Per-document listing selections and spec-check verdicts stored beside `purchases`. */
export interface BomChoices {
  /** Chosen listing id per bought part name. */
  picked?: Record<string, string>;
  /** User verdict overrides keyed by `${partName}\0${listingId}`. */
  verdicts?: Record<string, ListingVerdict>;
}

/** Raw bought-part metadata emitted per placement by the CAD build (`Made.marked`). */
export interface MarkedBought {
  name: string;
  url?: string;
  have?: true;
  price?: number;
  pack?: number;
  specs?: PartSpecs;
  listings?: BoughtListing[];
}

/** A bought part, as the program names it, and how many times the build declared it (declared.ts). */
export interface Bought extends MarkedBought {
  count: number;
}

/** A line of what the person has on hand, as the BOM reads it from the inventory (/api/on-hand, the inventory's offer): its name, and how many where that is said; none said is some. */
export interface Stock {
  name: string;
  amount?: { n: number };
}

/** What the person has on hand, as /api/on-hand answers it: the lines, and the page they keep them on, where the inventory is. */
export interface OnHand {
  items: Stock[];
  page?: string;
}

/** Where a bought part stands for the person: still to buy, ordered and on its way, or in hand. */
export type Purchase = "buy" | "shipping" | "have";

export const PURCHASES: readonly Purchase[] = ["buy", "shipping", "have"];

/** Reads persisted purchase statuses from document JSON. */
export function readPurchases(written: unknown): Record<string, Purchase> | undefined {
  return written && typeof written === "object" ? Object.fromEntries(Object.entries(written).filter((e): e is [string, Purchase] => PURCHASES.includes(e[1] as Purchase))) : undefined;
}

/** Reads persisted per-document listing selections and spec-review verdicts from document JSON. */
export function readBomChoices(written: unknown): BomChoices | undefined {
  if (!written || typeof written !== "object" || Array.isArray(written)) return undefined;
  const raw = written as { picked?: unknown; verdicts?: unknown };
  const picked =
    raw.picked && typeof raw.picked === "object" && !Array.isArray(raw.picked)
      ? Object.fromEntries(Object.entries(raw.picked).filter((e): e is [string, string] => typeof e[1] === "string" && e[1].length > 0))
      : undefined;
  const verdicts =
    raw.verdicts && typeof raw.verdicts === "object" && !Array.isArray(raw.verdicts)
      ? Object.fromEntries(Object.entries(raw.verdicts).filter((e): e is [string, ListingVerdict] => LISTING_VERDICTS.includes(e[1] as ListingVerdict)))
      : undefined;
  const hasPicked = picked && Object.keys(picked).length > 0;
  const hasVerdicts = verdicts && Object.keys(verdicts).length > 0;
  if (!hasPicked && !hasVerdicts) return undefined;
  return { ...(hasPicked ? { picked } : {}), ...(hasVerdicts ? { verdicts } : {}) };
}

/** What the document's view says of them, after the values the program echoes. */
export interface BomView {
  /** Where the person has put each bought part in the Print tab's BOM, by its name; one not named is where the program's declaration puts it (purchases.ts). */
  purchases?: Record<string, Purchase>;
  /** User-chosen store listings and spec-check verdicts for bought parts. */
  bomChoices?: BomChoices;
  /** What the person set of its print. */
  printChoices?: PrintChoices;
  /**
   * The bought parts the build on screen declares, kept with the build
   * under `bought` (declared.ts BOUGHT), which the Print tab's BOM lists:
   * in the view, not in print's bill, so they change with the build instead
   * of waiting behind its slice.
   */
  bought?: Bought[];
}

/** One document's demand for a part in the cross-project shopping rollup. */
interface ShoppingProject {
  id: string;
  title: string;
  count: number;
  status: "buy" | "shipping";
}

/** Aggregated `buy` / `shipping` hardware need across stored documents. */
export interface ShoppingItem {
  name: string;
  totalCount: number;
  status: "buy" | "shipping";
  url?: string;
  price?: number;
  pack?: number;
  onHand?: Stock["amount"];
  projects: ShoppingProject[];
}

/** Response shape of `GET /api/shopping`. */
export interface ShoppingSummary {
  items: ShoppingItem[];
  projectCount: number;
  toBuyCount: number;
  shippingCount: number;
  /** Estimated USD still to spend across priced `buy` project entries. */
  toSpendUsd: number;
  /** Distinct items with `buy` demand that have no unit price yet. */
  unpricedToBuyCount: number;
}
