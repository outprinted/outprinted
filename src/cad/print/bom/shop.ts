import type { Worded } from "../../../commands/requests";
import type { Session } from "../../../document/session";
import { LISTING, PAGE_PER_SIZE } from "../../guide";
import { partsToShop } from "./lists";
import { onHand } from "./shopping";
import type { Bought } from "./types";

export const NOTHING_TO_SHOP = "Nothing under To buy in the BOM is without a link.";

async function toShop(s: Session): Promise<Bought[]> {
  const { items } = await onHand();
  return partsToShop((s.shown?.read.bought as Bought[] | undefined) ?? [], s.purchases, items);
}

export function shopRequest(parts: Bought[], shop: string): string {
  const at = shop.trim();
  return [
    `Find a shop's listing for each part under To buy in the BOM that has no link yet${at ? `, at ${at}` : ""}:\n${parts.map((b) => `- ${b.count}× ${b.name}`).join("\n")}`,
    at ? `Search only ${at}.` : "No shop was named: look wherever such parts are sold, and take the cheapest listing that passes, from one shop for several parts where it has them.",
    `Before you search, read where each part is declared in the program and what it does there — the seat it fits, what holds it, what it carries — so you know every requirement it has. ${LISTING} Read each listing's own page, not a search result's line about it.`,
    `Add each passing listing's address and USD price to its part's declaration, url = "https://…", price = 0.45 (or when sold in a pack, price = 6.99, pack = 25 for the pack price and count; or listings = [...] on hardware()/fastener() to compare multiple stores with observed specs), without tracking parameters, and change nothing else; the BOM links it and estimates total cost once the project is built. ${PAGE_PER_SIZE}`,
    "Then reply part by part, as text the person reads — they never see your thinking: the link; the listing's words, quoted, that show each requirement; the variant to choose, enough for the count, and its price. For a part no listing passes, say so plainly and link nothing: name the closest miss and the requirement its page leaves out, and where a change to the design would let a common, cheaper listing pass — a seat for the next standard size — suggest it without making it. This turn the reply is that list, as long as it needs, not the short handover.",
  ].join("\n\n");
}

export const SHOP: Worded = {
  name: "shop",
  prompt: { description: "Find a shop's listing for each part a document's BOM has to buy without a link, each one shown to fit by its page's own words, and link it from the part's declaration.", text: { name: "shop", describe: "the shop to search; any shop when left out" } },
  async words(s, shop) {
    const parts = await toShop(s);
    return parts.length ? { text: shopRequest(parts, shop) } : { refused: NOTHING_TO_SHOP };
  },
};
