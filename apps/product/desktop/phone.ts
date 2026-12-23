import type { PhonePage } from "@platform/desktop/phone.ts";
import { PHONE } from "../../../src/shared/desktop.ts";

/**
 * A measuring sheet, as a phone opens it through its door over the home
 * network (@platform/desktop/phone.ts `phoneRoute`), so the person types the
 * readings and takes the photo with the calipers in hand: opened for one
 * document by Open on my phone on a sheet's card
 * (src/ui/cad/measure/OnMyPhone.tsx), and closed once a sheet of it is done
 * or dismissed, from either side.
 */
export const SHEET: PhonePage = {
  path: PHONE,
  opens: (id, asked) => {
    const sheet = Number(asked.get("sheet") ?? "");
    return `/measure/${id}?${Number.isInteger(sheet) && sheet > 0 ? `sheet=${sheet}&` : ""}phone=true`;
  },
  // The sheet's page of its document and what the page asks: the sheets, their answers, their pictures and photos, Done, and the page's built files.
  letIn: (method, url, id) => {
    const read = method === "GET" || method === "HEAD";
    const path = url.pathname;
    const api = `/api/session/${id}`;
    if (read && (/^\/(assets|fonts)\/[\w.-]+$/.test(path) || path === "/favicon.svg" || path === `/measure/${id}`)) return true;
    if (path === `${api}/sheet`) return read || method === "POST" || method === "DELETE";
    if (path === `${api}/sheet/done`) return method === "POST";
    if (path === `${api}/sheet/photo` || path === `${api}/sheet/picture`) return read;
    // A done sheet's photos, from the project (src/cad/measure/sheet.ts `photoPath`), and no other file of it.
    if (path === `${api}/file`) return read && [...url.searchParams.keys()].join() === "path" && /^measurements\/\d+-[a-z0-9][a-z0-9-]*\.jpg$/.test(url.searchParams.get("path")!);
    return false;
  },
  closes: (method, path) => {
    const done = /^\/api\/session\/([\w-]+)\/sheet\/done$/.exec(path);
    const dismissed = /^\/api\/session\/([\w-]+)\/sheet$/.exec(path);
    if (method === "POST" && done) return { id: done[1]!, why: "the sheet is done" };
    if (method === "DELETE" && dismissed) return { id: dismissed[1]!, why: "the sheet was dismissed" };
    return undefined;
  },
  words: {
    title: "Measuring sheet",
    used: "This link was used already, or the door it opened is closed. On your computer, press Open on my phone on the measuring sheet's card for a new code.",
    stranger: "This opens a measuring sheet from your computer alone, by the code on its card. Scan that code again, or press Open on my phone there for a new one.",
    elsewhere: "Not here: this address opens one measuring sheet alone.",
  },
};
