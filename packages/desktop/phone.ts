import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";

import type { Door } from "./app.ts";
import { lanAddress } from "./lan.ts";
import { handOn } from "./proxy.ts";

/**
 * The door a phone opens one page of the app by, over the home network, so
 * the person does there what is done with the phone in hand. The app's
 * address is this computer's alone (127.0.0.1, held by front.ts, which
 * answers the page's `path` by `phoneRoute`), and nothing listens on the
 * home network until the person asks, on the app's own page: a listener on
 * a home network's address is what makes Windows ask whether to let the
 * program in, and it should ask then, for that, never as the app starts.
 *
 * It opens for one id of the app's, at a port of its own, with a key good
 * once in its link (the QR code): the browser that follows it is given a
 * cookie of the door's own in its place, and the link opens nothing again.
 * With that cookie the door hands on, to the app's address and with the
 * app's key, the page and what the page asks (the app's `letIn`). Anything
 * else, and anything without the cookie, is refused at the door and never
 * reaches the server. It closes once the page's work is done (the app's
 * `closes`, from either side), when the person closes it, or after
 * `IDLE_MS` with no request through it.
 */

/** What of the app a phone opens through the door, the app's own: where its page asks after the door, the page a link opens and what it asks, when its work is done, and the door's words. */
export interface PhonePage {
  /** The front's path the app's own page asks the door at: how it stands (GET), open (POST) and closed (DELETE), `?id=` the id it is for. */
  readonly path: string;
  /** The page a link opens for `id`, by what else the app's own page asked with (`asked`); its link is at the page's path. */
  opens(id: string, asked: URLSearchParams): string;
  /**
   * Whether the door hands on a request, by the method it comes with: the
   * page of `id` and what that page asks. Paths are read as the URL parser
   * leaves them (`..` and its escapes resolved), and that is the path handed on.
   */
  letIn(method: string, url: URL, id: string): boolean;
  /** The id whose door a request that went through the app's address closes, and why: the page's work done. */
  closes(method: string | undefined, path: string): { id: string; why: string } | undefined;
  /** In plain words, for a browser the door turns away: the page's title, a link followed already, a browser without the door's cookie, and an address the page does not ask. */
  readonly words: { readonly title: string; readonly used: string; readonly stranger: string; readonly elsewhere: string };
}

/** The phone's door as the app's page that opened it sees it, at the page's `path`. */
export interface PhoneDoorShown {
  /** The address it listens at, as a person reads it. */
  readonly address: string;
  /** Its link with the key, until a browser follows it. */
  readonly link?: string;
  /** Whether a browser followed the link. */
  readonly used: boolean;
  /** When it closes, unless asked through before. */
  readonly until: number;
}

/** How long the door stays open with nothing asked through it. */
const IDLE_MS = 15 * 60_000;
/** An id of the app's, as the door takes one. */
const ID = /^[\w-]{1,100}$/;
/** The door's cookie, which the browser that followed the link holds in its place. */
const COOKIE = "phone-door";
/** What of a request is handed on: what the page's requests need, none of the phone's cookies or where it came from. */
const HANDED = ["accept", "accept-encoding", "content-type", "content-length", "transfer-encoding", "if-none-match", "if-modified-since", "range", "sec-fetch-mode"];

interface PhoneDoor {
  /** The door, where it is open for this id. */
  readonly shown: (id: string) => PhoneDoorShown | undefined;
  /** Open for an id's page, by what else the app's page asked with: a new key each time, any other id's door closed first. Throws where this computer is on no home network, or the port could not be held. */
  readonly open: (id: string, asked: URLSearchParams) => Promise<PhoneDoorShown>;
  /** A request that went through the app's address and was answered well: where it ends the page's work, its id's door closes. */
  readonly ended: (method: string | undefined, path: string) => void;
  readonly close: () => Promise<void>;
}

interface PhoneInput {
  readonly page: PhonePage;
  /** The app's address (front.ts), which the door hands what it lets in to. */
  readonly to: string;
  /** This computer's address on the home network: none where it is on none. */
  readonly host: () => string | undefined;
  readonly log: (line: string) => void;
  /** A test's shorter wait. */
  readonly idleMs?: number;
}

const random = (bytes: number) => NodeCrypto.randomBytes(bytes).toString("base64url");
const same = (a: string | undefined, b: string | undefined) => {
  if (a === undefined || b === undefined) return false;
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && NodeCrypto.timingSafeEqual(ab, bb);
};
const cookieOf = (request: NodeHttp.IncomingMessage) => new RegExp(`(?:^|;\\s*)${COOKIE}=([\\w-]+)`).exec(request.headers.cookie ?? "")?.[1];

/** A page of the door's own, in plain words, for a browser it does not let in, under the page's title. */
function refused(response: NodeHttp.ServerResponse, status: number, words: string, title: string) {
  response.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-frame-options": "DENY", "content-security-policy": "frame-ancestors 'none'" });
  response.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<style>:root{color-scheme:dark}body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0b0c0e;color:#eceae4;font:16px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}p{max-width:26rem;padding:2rem}</style></head>
<body><p>${words}</p></body></html>`);
}

/** The door, closed until the app's page asks for it. */
function phoneDoor(input: PhoneInput): PhoneDoor {
  const { page, idleMs = IDLE_MS } = input;
  const say = (response: NodeHttp.ServerResponse, status: number, words: string) => refused(response, status, words, page.words.title);
  const app = new URL(input.to);
  let door:
    | {
        id: string;
        server: NodeHttp.Server;
        origin: string;
        /** The link's key, until a browser follows it, and the page it opens. */
        key?: string;
        opens: string;
        /** The cookies of the browsers that followed a link of this door. */
        holders: Set<string>;
        until: number;
        timer?: ReturnType<typeof setTimeout>;
      }
    | undefined;

  /** Where its link is: at the page's path, without what the page asks. */
  const linked = (at: NonNullable<typeof door>) => new URL(at.opens, at.origin).pathname;

  const shown = (): PhoneDoorShown | undefined =>
    door && { address: new URL(door.origin).hostname, ...(door.key ? { link: `${door.origin}${linked(door)}?key=${door.key}` } : {}), used: door.holders.size > 0, until: door.until };

  const stay = () => {
    if (!door) return;
    clearTimeout(door.timer);
    door.until = Date.now() + idleMs;
    door.timer = setTimeout(() => void shut("unused"), idleMs);
    door.timer.unref?.();
  };

  /** Closed: its cookies and key forgotten at once, a request on its way let finish. */
  const shut = async (why: string) => {
    const was = door;
    if (!was) return;
    door = undefined;
    clearTimeout(was.timer);
    input.log(`the phone's door closed: ${why}`);
    const closed = new Promise<void>((resolve) => was.server.close(() => resolve()));
    was.server.closeIdleConnections();
    setTimeout(() => was.server.closeAllConnections(), 5_000).unref?.();
    await closed;
  };

  const answer = (request: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse) => {
    const at = door;
    if (!at) return void response.writeHead(503).end();
    let url: URL;
    try {
      url = new URL(request.url ?? "/", at.origin);
    } catch {
      return say(response, 400, "Malformed request address.");
    }
    const method = request.method ?? "GET";
    const holder = cookieOf(request);
    const holds = holder !== undefined && [...at.holders].some((h) => same(h, holder));
    const key = url.searchParams.get("key");
    if (key !== null && url.pathname === linked(at) && method === "GET") {
      // The code scanned again by the browser it let in: the page, as before.
      if (holds) return void response.writeHead(303, { location: at.opens, "cache-control": "no-store" }).end();
      if (!same(key, at.key)) return say(response, 403, page.words.used);
      at.key = undefined;
      const made = random(24);
      at.holders.add(made);
      stay();
      input.log("the phone's door was opened by its link");
      return void response.writeHead(303, { location: at.opens, "set-cookie": `${COOKIE}=${made}; Path=/; HttpOnly; SameSite=Lax`, "cache-control": "no-store" }).end();
    }
    if (!holds) return say(response, 403, page.words.stranger);
    // A page of another site, sending the door's cookie along, changes nothing.
    if (method !== "GET" && method !== "HEAD" && request.headers.origin !== at.origin) return say(response, 403, "A page of another site cannot change anything here.");
    if (!page.letIn(method, url, at.id)) return say(response, 404, page.words.elsewhere);
    stay();
    const headers: NodeHttp.OutgoingHttpHeaders = { host: app.host };
    for (const name of HANDED) if (request.headers[name] !== undefined) headers[name] = request.headers[name];
    handOn(
      request,
      response,
      { host: app.hostname, port: Number(app.port), method, path: `${url.pathname}${url.search}`, headers },
      (status, { "set-cookie": _, ...headers }) => void response.writeHead(status, headers),
      () => say(response, 502, "Your computer's app is not answering. Try again in a moment."),
    );
  };

  return {
    shown: (id) => (door?.id === id ? shown() : undefined),
    open: async (id, asked) => {
      if (!ID.test(id)) throw new Error("not an id the door takes");
      const opens = page.opens(id, asked);
      if (door && door.id !== id) await shut("another page asked for it");
      if (!door) {
        const host = input.host();
        if (!host) throw new Error("This computer is on no network a phone can reach: connect it to the Wi-Fi your phone is on.");
        const server = NodeHttp.createServer(answer);
        // Sockets, a tool's or the dev server's, are no part of the page.
        server.on("upgrade", (_request, socket: NodeNet.Socket) => socket.destroy());
        await new Promise<void>((resolve, reject) => {
          server.once("error", (error) => reject(new Error(`The door for your phone could not open at ${host}: ${error.message}`)));
          server.listen(0, host, () => resolve());
        });
        const { port } = server.address() as NodeNet.AddressInfo;
        door = { id, server, origin: `http://${host.includes(":") ? `[${host}]` : host}:${port}`, opens, holders: new Set(), until: 0 };
        input.log(`the phone's door is open at ${door.origin}`);
      }
      door.key = random(18);
      door.opens = opens;
      stay();
      return shown()!;
    },
    ended: (method, path) => {
      const closed = page.closes(method, path);
      if (closed && door?.id === closed.id) void shut(closed.why);
    },
    close: () => shut("closed"),
  };
}

/**
 * The phone's door for the app's `page`, at its `path` on the app's
 * address, as the desktop's front answers it ahead of any server: asked
 * after from the app's own host, opened and closed by the app's own page
 * alone, and closed as a request that ends the page's work goes through.
 * `host` is this computer's address on the home network and `idleMs` how
 * long the door waits unused, a test's own; none, `lanAddress` and `IDLE_MS`.
 */
export const phoneRoute = (page: PhonePage, host: () => string | undefined = lanAddress, idleMs?: number): Door => ({
  path: page.path,
  open: ({ origin, log }) => {
    const door = phoneDoor({ page, to: origin, host, log, idleMs });
    return {
      answer: async (request, url, { sameOrigin, reply }) => {
        const id = url.searchParams.get("id") ?? "";
        if (request.method === "GET") {
          if (!sameOrigin && request.headers?.origin !== undefined) return reply(403, { error: "A page of another site cannot read this." });
          return reply(200, { open: door.shown(id) ?? null });
        }
        if (!sameOrigin) return reply(403, { error: "A page of another site cannot open this." });
        if (request.method === "DELETE") return void (door.shown(id) && (await door.close()), reply(200, { open: null }));
        if (request.method !== "POST") return reply(405, { error: `${request.method} is not answered here` });
        try {
          return reply(200, { open: await door.open(id, url.searchParams) });
        } catch (error) {
          return reply(409, { error: (error as Error).message });
        }
      },
      passed: door.ended,
      close: door.close,
    };
  },
});
