import { documentStore } from "../../../store/store";
import { getSession, loadedSession, type Session, setBomChoices, setPurchases } from "../../../document/session";
import { readBuild } from "../../../engine/build/outputs";
import { putStock, readInventory } from "../inventory/store";
import { activeOffer, allListings, lineCostUsd, verdictKey } from "./listings";
import { listOf, partKey, stockOf } from "./lists";
import { type BomChoices, type Bought, type ListingVerdict, type OnHand, type Purchase, readBomChoices, readPurchases, type ShoppingItem, type ShoppingSummary, type Stock } from "./types";

/**
 * Cross-project shopping list rollup: scans stored documents' latest cached
 * builds (without running Python) to aggregate every `buy` and `shipping`
 * bought part across projects against global on-hand inventory.
 */

interface DocBomInput {
  id: string;
  title: string;
  bought: readonly Bought[];
  purchases?: Record<string, Purchase>;
  bomChoices?: BomChoices;
}

/** Pure aggregator for cross-project `buy` and `shipping` hardware needs. */
function aggregateShopping(docs: readonly DocBomInput[], stock: readonly Stock[]): ShoppingSummary {
  const byKey = new Map<string, ShoppingItem>();
  const projectIds = new Set<string>();
  const stockList = [...stock];

  for (const doc of docs) {
    for (const b of doc.bought) {
      const state = listOf(b, doc.purchases, stockList);
      if (state === "have") continue;
      projectIds.add(doc.id);
      const offer = activeOffer(b, doc.bomChoices);
      const url = offer.url ?? b.url;
      const price = offer.excludedFromTotal ? undefined : offer.price;
      const pack = price !== undefined ? offer.pack : undefined;
      const k = partKey(b.name);
      const existing = byKey.get(k);
      if (!existing) {
        const inv = stockOf(b.name, stockList);
        byKey.set(k, {
          name: b.name,
          totalCount: b.count,
          status: state,
          ...(url ? { url } : {}),
          ...(price !== undefined ? { price } : {}),
          ...(pack !== undefined ? { pack } : {}),
          ...(inv ? { onHand: inv.amount } : {}),
          projects: [{ id: doc.id, title: doc.title, count: b.count, status: state }],
        });
      } else {
        existing.totalCount += b.count;
        if (state === "buy") existing.status = "buy";
        if (!existing.url && url) existing.url = url;
        if (existing.price === undefined && price !== undefined) {
          existing.price = price;
          if (pack !== undefined) existing.pack = pack;
          else delete existing.pack;
        }
        const proj = existing.projects.find((p) => p.id === doc.id);
        if (proj) {
          proj.count += b.count;
          if (state === "buy") proj.status = "buy";
        } else {
          existing.projects.push({ id: doc.id, title: doc.title, count: b.count, status: state });
        }
      }
    }
  }

  const items = [...byKey.values()].sort((a, b) => (a.status === b.status ? a.name.localeCompare(b.name) : a.status === "buy" ? -1 : 1));
  let toSpendUsd = 0;
  let unpricedToBuyCount = 0;
  for (const item of items) {
    const buyQty = item.projects.filter((p) => p.status === "buy").reduce((n, p) => n + p.count, 0);
    if (buyQty <= 0) continue;
    if (item.price !== undefined && Number.isFinite(item.price) && item.price >= 0) {
      toSpendUsd += lineCostUsd(buyQty, item.price, item.pack);
    } else {
      unpricedToBuyCount++;
    }
  }
  return {
    items,
    projectCount: projectIds.size,
    toBuyCount: items.filter((i) => i.status === "buy").length,
    shippingCount: items.filter((i) => i.status === "shipping").length,
    toSpendUsd,
    unpricedToBuyCount,
  };
}

/** Load and aggregate pending bought parts across all stored documents. */
export async function shoppingSummary(): Promise<ShoppingSummary> {
  const summaries = documentStore.list();
  const stock = await readInventory();
  const docs = (
    await Promise.all(
      summaries.map(async (sum): Promise<DocBomInput | null> => {
        const live = loadedSession(sum.id);
        if (live) {
          const bought = (live.shown?.read.bought as Bought[] | undefined) ?? [];
          if (!bought.length) return null;
          return { id: live.id, title: live.title?.trim() || "Untitled part", bought, purchases: live.purchases, bomChoices: live.bomChoices };
        }
        const raw = documentStore.load(sum.id);
        if (!raw || typeof raw.built !== "string") return null;
        const built = await readBuild(raw.built);
        const bought = (built?.read.bought as Bought[] | undefined) ?? [];
        if (!bought.length) return null;
        return {
          id: sum.id,
          title: (typeof raw.title === "string" && raw.title.trim()) || "Untitled part",
          bought,
          purchases: readPurchases(raw.purchases),
          bomChoices: readBomChoices(raw.bomChoices),
        };
      }),
    )
  ).filter((d): d is DocBomInput => d !== null);

  return aggregateShopping(docs, stock);
}

/** Mark all `buy` projects for a part on the cross-project shopping list as `shipping`. */
export async function orderShoppingItem(part: string, docIds: readonly string[]): Promise<ShoppingSummary> {
  const targetKey = partKey(part);
  const stock = await readInventory();
  const ids =
    docIds.length > 0
      ? docIds
      : (await shoppingSummary()).items.find((i) => partKey(i.name) === targetKey)?.projects.filter((p) => p.status === "buy").map((p) => p.id) ?? [];
  for (const id of ids) {
    const s = await getSession(id).catch(() => null);
    if (!s) continue;
    const bought = (s.shown?.read.bought as Bought[] | undefined) ?? [];
    const match = bought.find((b) => partKey(b.name) === targetKey);
    const current = match ? listOf(match, s.purchases, stock) : (s.purchases?.[part] ?? "buy");
    if (current !== "buy") continue;
    const name = match?.name ?? part;
    await setPurchases(s, { ...s.purchases, [name]: "shipping" });
  }
  return shoppingSummary();
}

/** Receive a part from the cross-project shopping list into inventory and mark matching project entries `have`. */
export async function receiveShoppingItem(part: string, count: number, docIds: readonly string[]): Promise<ShoppingSummary> {
  await stockReceived(part, count);
  const targetKey = partKey(part);
  for (const id of docIds) {
    const s = await getSession(id).catch(() => null);
    if (!s) continue;
    const bought = (s.shown?.read.bought as Bought[] | undefined) ?? [];
    const match = bought.find((b) => partKey(b.name) === targetKey);
    const name = match?.name ?? part;
    await setPurchases(s, { ...s.purchases, [name]: "have" });
  }
  return shoppingSummary();
}

/** Infer an inventory category heading from a bought part's name. */
function guessKind(name: string): string {
  const n = name.toLowerCase();
  if (/\bmagnet/.test(n)) return "Magnets";
  if (/\bheat[- ]?set|threaded insert|\binsert/.test(n)) return "Heat-set inserts";
  if (/\bbearing|\b608\b|\b625\b|\b680\d\b|\bmr\d/.test(n)) return "Bearings";
  if (/\bspring/.test(n)) return "Springs";
  if (/\bnut\b|\bnuts\b|\blocknut/.test(n)) return "Nuts";
  if (/\bscrew|\bbolt|\bshcs|\bbhcs|\bfhcs|\biso\s*4762|\bdin\s*912/.test(n)) return "Screws";
  if (/\bfilament|\bpla\b|\bpetg\b|\btpu\b|\babs\b|\basa\b/.test(n)) return "Filament";
  return "Hardware";
}

/** Persist a bought part's purchase state and broadcast the revision bump. */
export async function setPurchase(s: Session, part: string, where: Purchase): Promise<void> {
  await setPurchases(s, { ...s.purchases, [part]: where });
}

/** Validate that `(part, listingId)` exists on the session's current build, and prune stale choice entries. */
function pruneChoices(s: Session, next: BomChoices): BomChoices | undefined {
  const bought = (s.shown?.read.bought as Bought[] | undefined) ?? [];
  if (!bought.length) return next;
  const validListings = new Map<string, Set<string>>();
  for (const b of bought) validListings.set(b.name, new Set(allListings(b).map((l) => l.id)));
  const picked = next.picked
    ? Object.fromEntries(Object.entries(next.picked).filter(([p, id]) => validListings.get(p)?.has(id)))
    : undefined;
  const verdicts = next.verdicts
    ? Object.fromEntries(
        Object.entries(next.verdicts).filter(([k]) => {
          const sep = k.indexOf("\0");
          return sep > 0 && validListings.get(k.slice(0, sep))?.has(k.slice(sep + 1));
        }),
      )
    : undefined;
  const hasPicked = picked && Object.keys(picked).length > 0;
  const hasVerdicts = verdicts && Object.keys(verdicts).length > 0;
  return hasPicked || hasVerdicts ? { ...(hasPicked ? { picked } : {}), ...(hasVerdicts ? { verdicts } : {}) } : undefined;
}

/** Check whether `part` and `listingId` exist in the current build's BOM (when built). */
export function hasListing(s: Session, part: string, listingId: string): boolean {
  const bought = (s.shown?.read.bought as Bought[] | undefined) ?? [];
  if (!bought.length) return false;
  const match = bought.find((b) => b.name === part);
  return !!match && allListings(match).some((l) => l.id === listingId);
}

/** Persist the user's chosen store listing id for a bought part. */
export async function pickListing(s: Session, part: string, listingId: string): Promise<void> {
  const prev = s.bomChoices;
  await setBomChoices(s, pruneChoices(s, { ...prev, picked: { ...prev?.picked, [part]: listingId } }));
}

/** Persist a user's spec-review verdict (`approved` / `rejected` / `unverified`) for one listing. */
export async function setListingVerdict(s: Session, part: string, listingId: string, verdict: ListingVerdict): Promise<void> {
  const prev = s.bomChoices;
  const key = verdictKey(part, listingId);
  await setBomChoices(s, pruneChoices(s, { ...prev, verdicts: { ...prev?.verdicts, [key]: verdict } }));
}

/** Mark a bought part received (`have`) and add or increment its line in global inventory. */
export async function receivePurchase(s: Session, part: string, count: number): Promise<void> {
  await setPurchase(s, part, "have");
  await stockReceived(part, count);
}

/** Add `count` of a received part to its inventory line or create a new line. */
async function stockReceived(part: string, count: number): Promise<void> {
  const add = Number.isInteger(count) && count > 0 ? count : 1;
  const existing = stockOf(part, await readInventory());
  if (!existing) await putStock({ kind: guessKind(part), name: part.trim(), amount: { n: add } });
  else if (existing.amount) await putStock({ id: existing.id, kind: existing.kind, name: existing.name, amount: { n: existing.amount.n + add } });
}

/** Inventory items on hand and the page where they are edited. */
export const onHand = async (): Promise<OnHand> => ({ items: await readInventory(), page: "/inventory" });
