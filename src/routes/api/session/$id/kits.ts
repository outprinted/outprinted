import { onDocument } from "../../-guard";
import { writable } from "./files/index";
import { installKit, kitOffer, kitsIn, publishKit, readShown, removeKit } from "../../../../commands/kits";
import { standing } from "../../../../commands/draft";
import { documentExists } from "../../../../document/session";
import { claim } from "../../../../shared/limits";
import { json } from "@platform/shared/response.ts";
import { LICENSES, type License } from "../../../../shared/published";

/**
 * The kits of a part (commands/kits.ts): GET lists those installed, by
 * name and version, and what Publish a kit offers — the part's package
 * folders and the request of its example; POST `{ slug, version, digest }`
 * installs or updates one from the read Kits made of it and showed
 * (/api/kits/$slug), those very files, as a version of the part, the
 * person's trust in them, which the agent may install into other parts by
 * itself; DELETE `?slug=` takes one out. PUT publishes a
 * package folder of the part as a kit, `{ folder, name, summary, asks,
 * license, request }`, signed in to the site. Each change is refused while
 * a turn is changing the document.
 */
export const HANDLERS = onDocument({
  GET: async ({ params, open }) => {
    if (!(await documentExists(params.id))) return json({ ok: true, installed: [], folders: [], request: "" });
    const s = await open();
    return json({ ok: true, installed: kitsIn((await standing(s)).files), ...(await kitOffer(s)) });
  },

  POST: async ({ request, open }) => {
    const body = (await request.json().catch(() => null)) as { slug?: unknown; version?: unknown; digest?: unknown } | null;
    if (typeof body?.slug !== "string" || typeof body.version !== "number" || typeof body.digest !== "string") return json({ ok: false, error: "the body is { slug, version, digest }: the kit, as it was read" }, 400);
    const read = readShown(body.slug, body.version, body.digest);
    if ("refused" in read) return json({ ok: false, error: `Not installed: ${read.refused}.` }, 409);
    const s = await writable(open);
    if (s instanceof Response) return s;
    // A part with a version is built again with the kit in it.
    const slot = claim("render");
    if ("response" in slot) return slot.response;
    try {
      const made = await installKit(s, read, { trusted: true });
      return "refused" in made ? json({ ok: false, error: `Not installed: ${made.refused}.` }, 409) : json({ ok: true, ...made });
    } finally {
      slot.release();
    }
  },

  DELETE: async ({ request, open }) => {
    const slug = new URL(request.url).searchParams.get("slug") ?? "";
    const s = await writable(open);
    if (s instanceof Response) return s;
    const made = await removeKit(s, slug);
    return "refused" in made ? json({ ok: false, error: `Not removed: ${made.refused}.` }, 409) : json({ ok: true, ...made });
  },

  PUT: async ({ request, open }) => {
    const b = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const text = (k: string) => (typeof b?.[k] === "string" ? (b[k] as string) : "");
    const asks = Array.isArray(b?.asks) ? b.asks.filter((x): x is string => typeof x === "string") : [];
    const license = text("license");
    if (!Object.hasOwn(LICENSES, license)) return json({ ok: false, error: "license is one of the site's licenses" }, 400);
    // Its picture is a render of the part.
    const slot = claim("render");
    if ("response" in slot) return slot.response;
    try {
      const made = await publishKit(await open(), { folder: text("folder"), name: text("name"), summary: text("summary"), asks, license: license as License, request: text("request") });
      return "refused" in made ? json({ ok: false, error: `Not published: ${made.refused}.`, ...(made.signIn ? { signIn: true } : {}) }, made.signIn ? 401 : 409) : json({ ok: true, ...made });
    } finally {
      slot.release();
    }
  },
});
