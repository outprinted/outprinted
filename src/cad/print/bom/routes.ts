import { json } from "@platform/shared/response.ts";
import type { Session } from "../../../document/session";
import { documentExists } from "../../../document/session";
import { hasListing, onHand, orderShoppingItem, pickListing, receivePurchase, receiveShoppingItem, setListingVerdict, setPurchase, shoppingSummary } from "./shopping";
import { LISTING_VERDICTS, type ListingVerdict, PURCHASES, type Purchase } from "./types";

/** Per-document route handler context (`/api/session/$id/*`). */
type Call = { request: Request; params: { id: string }; open(): Promise<Session> };

/** `POST /api/session/$id/bom` — move a bought part between `buy`, `shipping`, and `have`, pick a store listing, or record a spec-check verdict. */
export const BOM = {
  POST: async ({ params, request, open }: Call) => {
    if (!(await documentExists(params.id))) return json({ error: "no such document" }, 404);
    const body = (await request.json().catch(() => null)) as {
      action?: unknown;
      part?: unknown;
      where?: unknown;
      receive?: unknown;
      count?: unknown;
      listingId?: unknown;
      verdict?: unknown;
    } | null;
    if (typeof body?.part !== "string" || !body.part.trim() || body.part.length > 300) return json({ error: "part is a bought part's name" }, 400);
    const s = await open();
    if (body.action === "pick") {
      if (typeof body.listingId !== "string" || !body.listingId.trim() || body.listingId.length > 200) return json({ error: "listingId is a listing's id" }, 400);
      if (!hasListing(s, body.part, body.listingId.trim())) return json({ error: "no such part or listing on the current build" }, 404);
      await pickListing(s, body.part, body.listingId.trim());
      return json({ ok: true, rev: s.rev });
    }
    if (body.action === "verdict") {
      if (typeof body.listingId !== "string" || !body.listingId.trim() || body.listingId.length > 200) return json({ error: "listingId is a listing's id" }, 400);
      if (!LISTING_VERDICTS.includes(body.verdict as ListingVerdict)) return json({ error: `verdict is one of ${LISTING_VERDICTS.join(", ")}` }, 400);
      if (!hasListing(s, body.part, body.listingId.trim())) return json({ error: "no such part or listing on the current build" }, 404);
      await setListingVerdict(s, body.part, body.listingId.trim(), body.verdict as ListingVerdict);
      return json({ ok: true, rev: s.rev });
    }
    if (!PURCHASES.includes(body.where as Purchase)) return json({ error: `where is one of ${PURCHASES.join(", ")}` }, 400);
    if (body.receive === true && body.where === "have") {
      const count = typeof body.count === "number" && Number.isInteger(body.count) && body.count > 0 ? body.count : 1;
      await receivePurchase(s, body.part, count);
    } else {
      await setPurchase(s, body.part, body.where as Purchase);
    }
    return json({ ok: true, rev: s.rev });
  },
};

/** `GET /api/on-hand` — return on-hand inventory items and the inventory page path. */
export const ON_HAND = {
  GET: async () => json({ ok: true, ...(await onHand()) }),
};

/** `GET /api/shopping` returns cross-project hardware needs; `POST` marks items ordered (`order`) or receives them into inventory (`receive`, default). */
export const SHOPPING = {
  GET: async () => json({ ok: true, ...(await shoppingSummary()) }),
  POST: async ({ request }: { request: Request }) => {
    const body = (await request.json().catch(() => null)) as { action?: unknown; part?: unknown; count?: unknown; projects?: unknown } | null;
    if (typeof body?.part !== "string" || !body.part.trim() || body.part.length > 300) return json({ ok: false, error: "part is a bought part's name" }, 400);
    const action = body.action === undefined ? "receive" : body.action;
    if (action !== "order" && action !== "receive") return json({ ok: false, error: "action is order or receive" }, 400);
    const projects = Array.isArray(body.projects) ? body.projects.filter((id): id is string => typeof id === "string" && id.length > 0) : [];
    if (action === "order") {
      const summary = await orderShoppingItem(body.part, projects);
      return json({ ok: true, ...summary });
    }
    const count = typeof body.count === "number" && Number.isInteger(body.count) && body.count > 0 ? body.count : 1;
    const summary = await receiveShoppingItem(body.part, count, projects);
    return json({ ok: true, ...summary });
  },
};
