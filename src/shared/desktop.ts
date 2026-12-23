import { PUBLISHED_ID } from "./published.ts";

/**
 * What the desktop app and its pages say to each other beside what every
 * app's do (@platform/desktop/protocol.ts): the link a part opens the app by,
 * and the phone's door (apps/product/desktop/phone.ts), which the launcher
 * answers at the app's address ahead of any server. Written once for both
 * sides, so a page never listens at a path or takes a shape the launcher no
 * longer has.
 */

/**
 * The link a part's page on the site opens it in the app by,
 * `<scheme>://p/<id>`, its scheme the brand's id, which the desktop app
 * registers with the system (@platform/desktop/electron.ts): unlike the app's
 * address, it reaches the app while it is closed, and starts it. The
 * launcher hands the link as it came to the desktop's home
 * (src/routes/api/desktop/home.ts), which takes the id alone to the page's
 * Open dialog (`?open=<id>`), which checks it, shows the part and asks
 * before anything runs.
 * @public the site writes it on a part's page.
 */
export const appLink = (scheme: string, id: string) => `${scheme}://p/${id}`;

/** The published part's id an app link of `scheme` names, as the system hands the link over; undefined where it is none. */
export function appLinkId(scheme: string, link: string): string | undefined {
  const at = `${scheme.toLowerCase()}://p/`;
  if (link.slice(0, at.length).toLowerCase() !== at) return undefined;
  const id = /^([^/]*)\/?$/.exec(link.slice(at.length))?.[1];
  return id && PUBLISHED_ID.test(id) ? id : undefined;
}

/** Where a sheet's card opens the phone's door (POST), closes it (DELETE) and asks after it (GET), `?id=<document>&sheet=<n>`. */
export const PHONE = "/api/desktop/phone";
