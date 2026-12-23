/**
 * Browser-safe inventory stock types and amount/grouping helpers shared by
 * server and UI. An omitted `amount` means an unspecified quantity ("some").
 */

export interface Stock {
  id: string;
  /** The heading it is listed under: "Magnets", "Filament". */
  kind: string;
  /** As a shop lists it, and as a program's BOM declares it: "Disc magnet 5 × 3 mm". */
  name: string;
  amount?: Amount;
}

/** How many: exactly `n`. */
export interface Amount {
  n: number;
}

/** An amount in words: "10", "some". */
export const amountWords = (a: Amount | undefined): string => (a ? `${a.n}` : "some");

/** An amount as typed: "10"; nothing for some. Null for anything else. */
export function amountOf(text: string): Amount | undefined | null {
  const t = text.trim();
  if (!t) return undefined;
  return /^\d{1,6}$/.test(t) ? { n: Number(t) } : null;
}

/** An amount as the page shows it to edit: "10", empty for some. */
export const amountText = (a: Amount | undefined): string => (a ? `${a.n}` : "");

/** The lines by kind, kinds in the order first listed, a kind's spelling as first written. */
export function byKind(items: Stock[]): Array<[kind: string, items: Stock[]]> {
  const kinds = new Map<string, [string, Stock[]]>();
  for (const s of items) {
    const k = s.kind.toLowerCase();
    const at = kinds.get(k) ?? kinds.set(k, [s.kind, []]).get(k)!;
    at[1].push(s);
  }
  return [...kinds.values()];
}
