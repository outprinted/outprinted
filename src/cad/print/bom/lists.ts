import type { Bought, Purchase, Stock } from "./types";

/** Browser-safe BOM list classification (`buy` / `shipping` / `have`) shared by the Print tab and `/shop`. */

/** Whether what is on hand covers `count`: some does, n covers up to n. */
const covers = (a: Stock["amount"], count: number): boolean => !a || a.n >= count;

/** A part's name as it is matched, in the stock, the shopping list and the build: without case, spaces or a size's × ("Disc magnet 5x3mm" is "disc magnet 5 × 3 mm"). */
export const partKey = (name: string) => name.toLowerCase().replace(/×/g, "x").replace(/\s+/g, "");

/** The line of the stock a bought part is, by its name. */
export const stockOf = <S extends Stock>(name: string, items: readonly S[]): S | undefined => items.find((s) => partKey(s.name) === partKey(name));

/** Where the person put it, else Have when it is declared had or the stock lists enough of it, else To buy; with the stock not read yet, by the rest. */
export function listOf(b: Bought, put: Record<string, Purchase> | undefined, stock: Stock[] | undefined): Purchase {
  const s = stock && stockOf(b.name, stock);
  return put?.[b.name] ?? (b.have || (s && covers(s.amount, b.count)) ? "have" : "buy");
}

/** The parts /shop searches for: under To buy, with no link yet. The page offers /shop by it and the server asks it by it (shop.ts), each with what is on hand, so what is offered is never then refused. */
export const partsToShop = (bought: readonly Bought[], put: Record<string, Purchase> | undefined, stock: Stock[] | undefined): Bought[] => bought.filter((b) => !b.url && listOf(b, put, stock) === "buy");
