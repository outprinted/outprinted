import { brand } from "../shared/built";
import { answeredHosts, hostAnswered } from "@platform/shared/hosts.ts";
import { json } from "@platform/shared/response.ts";
import { setup } from "../store/setup";
import { isDesktop } from "./desktop";

/**
 * Local request admission: protects loopback from foreign sites (`fromOutside`)
 * via `Host` (DNS rebinding) and `Sec-Fetch-Site` / `Origin` (cross-site
 * mutations, WebSocket upgrades, and non-navigation API reads).
 */

/** Whether external coding agents may reach `/api/mcp` right now. */
export const outsideToolsReach = (): boolean => !isDesktop() || setup().tools;

/**
 * Rejects requests from outside before routes run (src/server.ts):
 * - Disallowed Host header (421, prevents DNS rebinding).
 * - Cross-site mutations, WebSocket upgrades, and non-navigation API reads (403).
 */
export function fromOutside(request: Request): Response | undefined {
  const url = new URL(request.url);
  const host = request.headers.get("host") ?? url.host;
  if (!hostAnswered(host, answeredHosts(process.env.APP_HOSTS))) {
    const where = isDesktop() ? `~/.${brand().id}/.env` : ".env";
    return json({ error: `This server does not answer ${host.replace(/:\d+$/, "")}. Add it to APP_HOSTS in ${where}.` }, 421);
  }
  const site = request.headers.get("sec-fetch-site")?.toLowerCase() ?? null;
  const origin = request.headers.get("origin");
  const foreignSite = site !== null && site !== "same-origin" && site !== "none";
  const foreignOrigin = origin !== null && originHost(origin) !== host.toLowerCase();
  const foreign = foreignSite || foreignOrigin;
  if (!foreign) return undefined;
  const dest = request.headers.get("sec-fetch-dest")?.toLowerCase();
  if (dest === "iframe" || dest === "frame" || dest === "object" || dest === "embed") {
    return json({ error: "A page of another site cannot embed this app." }, 403);
  }
  const changes = !["GET", "HEAD", "OPTIONS"].includes(request.method) || request.headers.get("upgrade")?.toLowerCase() === "websocket";
  if (changes) return json({ error: "A page of another site cannot change anything here." }, 403);
  if (url.pathname.startsWith("/api/") && request.headers.get("sec-fetch-mode") !== "navigate") return json({ error: "A page of another site cannot ask this server's API." }, 403);
  return undefined;
}

/** The host of an Origin header, as a Host header writes it; "null" and anything unreadable is no host. */
function originHost(origin: string): string | undefined {
  try {
    return origin === "null" ? undefined : new URL(origin).host.toLowerCase();
  } catch {
    return undefined;
  }
}
