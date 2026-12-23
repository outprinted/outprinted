import type { PartEntry } from "../../../cad/shared";
import { listOf, partKey, stockOf } from "../../../cad/print/bom/lists";
import type { Bought, Purchase, Stock } from "../../../cad/print/bom/types";
import { spoolFor, type Spool } from "../../../cad/print/spools";

/**
 * Pure build-readiness classification separating bought hardware (`have`,
 * `shipping`, `buy`) from printed pieces (`printed`, `to_print`) so unprinted
 * parts never read as items to buy, plus availability filter ghosting and
 * summary text for the viewport Readiness lens.
 */

export type ReadinessStatus = "have" | "shipping" | "buy" | "printed" | "to_print";
export type ReadinessFilter = "ready" | "ordered" | "all";

const READINESS_COLORS: Record<ReadinessStatus, string> = {
  have: "#4fc98a",
  printed: "#4fc98a",
  shipping: "#57b6f5",
  buy: "#ff6b6b",
  to_print: "#d4a44c",
};

/** Tick key stored in `Session.ticked` for a printed piece marked already printed. */
export const printedPieceKey = (name: string) => `piece:${name}`;

export interface ReadinessInput {
  parts: readonly PartEntry[];
  bought: readonly Bought[];
  purchases: Record<string, Purchase> | undefined;
  stock: readonly Stock[] | undefined;
  ticked: readonly string[] | undefined;
  billPrinted?: ReadonlyArray<{ name: string; colors: Array<string | null> }>;
  /** Filament material per color when sliced, or default material. */
  filamentMaterials?: ReadonlyMap<string, string>;
  spools?: readonly Spool[];
}

export interface ReadinessCounts {
  have: number;
  shipping: number;
  buy: number;
  printed: number;
  toPrint: number;
  /** Parts already in hand (`have`) or already printed (`printed`). */
  ready: number;
  total: number;
}

export interface ReadinessResult {
  statuses: Map<string, ReadinessStatus>;
  reasons: Map<string, string>;
  counts: ReadinessCounts;
}

/** Classify every part in the build into bought (`have`/`shipping`/`buy`) or printed (`printed`/`to_print`) status with a short reason. */
export function computeReadiness({ parts, bought, purchases, stock, ticked, billPrinted, filamentMaterials, spools }: ReadinessInput): ReadinessResult {
  const statuses = new Map<string, ReadinessStatus>();
  const reasons = new Map<string, string>();
  const tickedSet = new Set((ticked ?? []).map((t) => t.toLowerCase()));
  const boughtByKey = new Map(bought.map((b) => [partKey(b.name), b]));
  const printedByKey = new Map((billPrinted ?? []).map((p) => [partKey(p.name), p]));
  const printedCount = parts.filter((p) => p.kind === "printed").length;
  const soleBillPrinted = printedCount === 1 && billPrinted?.length === 1 ? billPrinted[0] : undefined;

  const stockList = stock ? [...stock] : undefined;
  const spoolList = spools ? [...spools] : undefined;
  let have = 0;
  let shipping = 0;
  let buy = 0;
  let printed = 0;
  let toPrint = 0;
  /** Purchases counted: a phone's body and its screen are one to buy. */
  const counted = new Set<string>();

  for (const part of parts) {
    let status: ReadinessStatus;
    let reason: string;
    const listed = part.purchase ?? part.name;

    if (part.kind === "bought") {
      const b = boughtByKey.get(partKey(listed));
      if (b) {
        const state = listOf(b, purchases, stockList);
        if (state === "have") {
          status = "have";
          reason = stockList && stockOf(b.name, stockList) ? "Have · in inventory" : "Have";
        } else if (state === "shipping") {
          status = "shipping";
          reason = "Shipping";
        } else {
          status = "buy";
          reason = b.url ? "To buy" : "To buy · no link";
        }
      } else {
        const direct = purchases?.[listed];
        if (direct === "shipping") {
          status = "shipping";
          reason = "Shipping";
        } else if (direct === "buy") {
          status = "buy";
          reason = "To buy";
        } else {
          status = "have";
          reason = "Have";
        }
      }
    } else {
      const row = printedByKey.get(partKey(part.name)) ?? soleBillPrinted;
      const done = tickedSet.has(printedPieceKey(part.name).toLowerCase()) || (!!row && tickedSet.has(printedPieceKey(row.name).toLowerCase()));
      if (done) {
        status = "printed";
        reason = "Printed";
      } else {
        status = "to_print";
        reason = "To print";
        if (spoolList && spoolList.length > 0) {
          const colors = (row?.colors ?? []).filter((c): c is string => !!c);
          if (colors.length > 0) {
            const allLoaded = colors.every((c) => !!spoolFor({ type: filamentMaterials?.get(c.toLowerCase()) ?? "PLA", color: c }, spoolList));
            if (!allLoaded) reason = "To print · filament not loaded";
          }
        }
      }
    }

    statuses.set(part.id, status);
    reasons.set(part.id, reason);
    const key = part.kind === "bought" ? partKey(listed) : part.id;
    if (counted.has(key)) continue;
    counted.add(key);
    if (status === "have") have++;
    else if (status === "shipping") shipping++;
    else if (status === "buy") buy++;
    else if (status === "printed") printed++;
    else toPrint++;
  }

  return {
    statuses,
    reasons,
    counts: { have, shipping, buy, printed, toPrint, ready: have + printed, total: counted.size },
  };
}

/** Part ids that should be ghosted in 3D under the active Readiness availability filter. */
export function ghostIdsFor(statuses: ReadonlyMap<string, ReadinessStatus>, filter: ReadinessFilter): Set<string> {
  const out = new Set<string>();
  if (filter === "all") return out;
  for (const [id, st] of statuses) {
    const isReady = st === "have" || st === "printed";
    if (filter === "ready" && !isReady) out.add(id);
    else if (filter === "ordered" && !isReady && st !== "shipping") out.add(id);
  }
  return out;
}

/** Map each part id to its Readiness lens hex color. */
export function readinessColorMap(statuses: ReadonlyMap<string, ReadinessStatus>): Map<string, string> {
  const out = new Map<string, string>();
  for (const [id, st] of statuses) out.set(id, READINESS_COLORS[st]);
  return out;
}

/** Compact summary separating remaining buying, shipping, and printing work. */
export function readinessSummaryText(counts: ReadinessCounts): string {
  const items = [
    counts.buy > 0 && `${counts.buy} to buy`,
    counts.shipping > 0 && `${counts.shipping} shipping`,
    counts.toPrint > 0 && `${counts.toPrint} to print`,
  ].filter(Boolean);
  return items.length > 0 ? items.join(" · ") : "All ready";
}
