import { activeOffer, lineCostUsd, packsNeeded } from "./bom/listings";
import { listOf } from "./bom/lists";
import type { BomChoices, Bought, Purchase, Stock } from "./bom/types";

/**
 * Browser-safe build cost estimation combining sliced filament weights (using
 * typical per-material $/kg rates) with declared or `/shop`-sourced hardware
 * prices (including pack-size rounding and listing selection), split into
 * total BOM value and remaining "to spend" cost.
 */

const PER_KG_USD: ReadonlyArray<[pattern: RegExp, usd: number]> = [
  [/\b(?:pa|nylon)\b/i, 55],
  [/\b(?:cf|carbon|gf)\b/i, 50],
  [/\bpc\b|polycarbonate/i, 45],
  [/\btpu\b|flex/i, 35],
  [/\basa\b/i, 28],
  [/\babs\b/i, 24],
  [/\bpetg\b/i, 22],
  [/\bpla\b/i, 20],
];

const DEFAULT_PER_KG_USD = 22;

/** Typical USD/kg rate for a filament material label. */
function filamentRateUsd(material: string): number {
  return PER_KG_USD.find(([re]) => re.test(material))?.[1] ?? DEFAULT_PER_KG_USD;
}

export interface BuildCost {
  filamentUsd: number;
  hardwareUsd: number;
  hardwareToBuyUsd: number;
  /** Sliced filament plus bought parts still in `buy`. */
  toSpendUsd: number;
  /** Sliced filament plus all priced bought parts (`have`, `shipping`, and `buy`). */
  totalUsd: number;
  unpricedCount: number;
  unpricedToBuyCount: number;
  hasFilament: boolean;
  hasHardware: boolean;
  hasToBuyHardware: boolean;
}

/** Estimate total and remaining build cost from sliced filament entries, declared bought parts, purchases, listing choices, and on-hand stock. */
export function estimateBuildCost({
  filament,
  bought,
  purchases,
  bomChoices,
  stock,
}: {
  filament?: ReadonlyArray<{ material: string; grams: number }>;
  bought?: readonly Bought[];
  purchases?: Record<string, Purchase>;
  bomChoices?: BomChoices;
  stock?: readonly Stock[];
}): BuildCost {
  let filamentUsd = 0;
  let hasFilament = false;
  for (const f of filament ?? []) {
    if (f.grams > 0) {
      hasFilament = true;
      filamentUsd += (f.grams / 1000) * filamentRateUsd(f.material);
    }
  }

  const stockList = stock ? [...stock] : undefined;
  let hardwareUsd = 0;
  let hardwareToBuyUsd = 0;
  let hasHardware = false;
  let hasToBuyHardware = false;
  let unpricedCount = 0;
  let unpricedToBuyCount = 0;
  for (const b of bought ?? []) {
    const toBuy = listOf(b, purchases, stockList) === "buy";
    const offer = activeOffer(b, bomChoices);
    if (!offer.excludedFromTotal && offer.price !== undefined && Number.isFinite(offer.price) && offer.price >= 0) {
      hasHardware = true;
      const line = lineCostUsd(b.count, offer.price, offer.pack);
      hardwareUsd += line;
      if (toBuy) {
        hasToBuyHardware = true;
        hardwareToBuyUsd += line;
      }
    } else {
      unpricedCount++;
      if (toBuy) unpricedToBuyCount++;
    }
  }

  return {
    filamentUsd,
    hardwareUsd,
    hardwareToBuyUsd,
    toSpendUsd: filamentUsd + hardwareToBuyUsd,
    totalUsd: filamentUsd + hardwareUsd,
    unpricedCount,
    unpricedToBuyCount,
    hasFilament,
    hasHardware,
    hasToBuyHardware,
  };
}

/** Format a USD cost compactly (`$0.45`, `$11.80`). */
export function formatUsd(usd: number): string {
  return `$${usd.toFixed(2)}`;
}

/** Format a line item price unambiguously, accounting for pack sizes (`$6.99 (1× 20pk)`) or unit prices (`6 × $0.45 = $2.70`). */
export function formatLinePrice(count: number, priceUsd: number, pack?: number): string {
  const total = lineCostUsd(count, priceUsd, pack);
  if (pack && Number.isFinite(pack) && pack > 1) {
    const p = Math.floor(pack);
    return `${formatUsd(total)} (${packsNeeded(count, p)}× ${p}pk)`;
  }
  return count > 1 ? `${count} × ${formatUsd(priceUsd)} = ${formatUsd(total)}` : formatUsd(priceUsd);
}
