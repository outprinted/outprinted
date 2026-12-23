import { isDesktop } from "../../../account/desktop";
import { openExample } from "../../../document/examples";
import { listDocuments } from "../../../document/session";
import { brand } from "../../../shared/built";
import { appLinkId } from "../../../shared/desktop";
import { claim } from "../../../shared/limits";
import { lastOpened } from "../../../store/opened";
import { handled } from "../-guard";

/** The example a desktop app with no part of the person's yet opens on, made at its first start. */
const FIRST_EXAMPLE = "wall-bracket";

/**
 * The page a desktop window opens on where none is asked for (apps/product/desktop/shell.ts `home`): the part last
 * opened or changed (src/store/opened.ts), else the one changed last, else the first example, made now; under the Open
 * dialog of the part an app link names (`?link=`, src/shared/desktop.ts `appLink`). Elsewhere, the app's first page.
 */
async function home(request: Request): Promise<string> {
  const link = new URL(request.url).searchParams.get("link");
  const shared = link ? appLinkId(brand().id, link) : undefined;
  const page = (session: string | undefined) => {
    const query = new URLSearchParams([...(session ? [["session", session]] : []), ...(shared ? [["open", shared]] : [])]);
    return query.size ? `/?${query}` : "/";
  };
  if (!isDesktop()) return page(undefined);
  const parts = await listDocuments();
  const last = lastOpened();
  if (last && parts.some((p) => p.id === last)) return page(last);
  const newest = [...parts].sort((a, b) => b.updatedAt - a.updatedAt)[0];
  if (newest) return page(newest.id);
  // The example builds, and a build is a program's run.
  const slot = claim("render");
  if ("response" in slot) return page(undefined);
  try {
    const made = await openExample(FIRST_EXAMPLE);
    return page(made.ok ? made.session.id : undefined);
  } finally {
    slot.release();
  }
}

export const HANDLERS = handled({
  GET: async ({ request }) => new Response(null, { status: 302, headers: { location: await home(request).catch(() => "/"), "cache-control": "no-store" } }),
});
