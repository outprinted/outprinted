import { publishedIdOf } from "../../shared/published";
import { store, useStore } from "@platform/ui/store.ts";

/**
 * Which of the dialogs that reach the site is open, if one is: Publish,
 * Kits (on a kit's install where `slug` names one), Publish a kit, and Open
 * a shared part (on its read where `id` names one, else on a box to paste
 * its link in). One for the page, as Settings is (settingsOpen.ts): the
 * part's menu, the message box's /publish and /kits, the Files tab's kit
 * update and the site's "Open in outprinted" link all open them the same
 * way. That link is the app's (src/shared/desktop.ts `appLink`), which the
 * desktop app turns into the page's address, `?open=<id>`, read once as the
 * page loads and taken out of it at once, so a reload or Back does not bring
 * the dialog up again; it only shows the dialog, and whatever opens the part
 * is the person's click in it.
 */
export type SiteDialog = { kind: "publish" } | { kind: "kits"; slug?: string } | { kind: "publish-kit" } | { kind: "open"; id?: string };

const PARAM = "open";

function fromAddress(): SiteDialog | null {
  if (typeof window === "undefined") return null;
  const asked = new URLSearchParams(window.location.search).get(PARAM);
  if (asked === null) return null;
  const url = new URL(window.location.href);
  url.searchParams.delete(PARAM);
  window.history.replaceState(window.history.state, "", url);
  const id = publishedIdOf(asked);
  return id ? { kind: "open", id } : { kind: "open" };
}

const open = store<SiteDialog | null>(fromAddress(), null);

export const openSiteDialog = (d: SiteDialog | null) => open.set(d);

export const useSiteDialog = () => useStore(open);
