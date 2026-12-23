import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { type KitFiles, type KitListed, type KitSent } from "../shared/kits";
import { PUBLISHED_FILES, PUBLISHED_NEEDED, type PublishedPart, type PublishedProgram, readPublishedPart, readPublishedProgram } from "../shared/published";
import { type Reaches, reachesOf } from "../shared/reaches";

/**
 * A stand-in for the site, on loopback, answering what the app asks of it
 * (.cache/plan-parts-kits.md's API, the site's Worker the real one): the
 * device flow's sign-in, with a page of its own to Allow or Deny at, who is
 * signed in, parts published and read, kits listed, read and published,
 * and the counts of each opened and installed; as the site does, it hands a
 * shared part's program and a kit's files to an app signed in alone. The
 * unit tests start one each (src/commands/*.test.ts); the browser tests run
 * one as a server of its own (e2e/site.ts).
 */

/** A PNG of one pixel: what the stand-in serves as a part's and a kit's picture. */
const PIXEL = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");

interface Part {
  owner: string;
  files: Map<string, Uint8Array>;
  part: PublishedPart;
  created: string;
  opened: number;
}

interface Kit {
  owner: string;
  sent: KitSent;
  versions: Array<{ files: KitFiles["files"]; created: string }>;
  installs: number;
  /** The version the site's owner vetted. */
  vetted?: number;
  /** Override for what the site's listing claims the code reaches (to test a site whose listing disagrees with its files). */
  reaches?: Reaches;
}

interface Device {
  device: string;
  user: string;
  status: "pending" | "approved" | "denied";
}

export interface StandIn {
  origin: string;
  /** The parts published to it, by id. */
  parts: Map<string, Part>;
  kits: Map<string, Kit>;
  /** Who each token it handed out signs in as. */
  tokens: Map<string, { id: string; name: string }>;
  devices: Device[];
  /** Every request it was asked, as `METHOD /path`. */
  asked: string[];
  /** Approve or deny the sign-in under way, as the person would on its page; the newest by default. */
  approve(user?: string): void;
  deny(user?: string): void;
  /** A part published by someone else, with its program, as the Open dialog meets one. */
  seedPart(p: { id: string; name: string; author: string; program: PublishedProgram; license?: PublishedPart["license"] }): void;
  /** A kit published by someone else. */
  seedKit(k: { slug: string; name: string; author: string; files: KitFiles["files"]; summary?: string; asks?: string[] }): void;
  close(): Promise<void>;
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const ID = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
const newId = () => [...randomBytes(10)].map((b) => ID[b % ID.length]).join("");

/** Start a stand-in site on loopback: on `port`, or any free one. */
export async function standInSite({ port = 0, name = "Ada" }: { port?: number; name?: string } = {}): Promise<StandIn> {
  const parts = new Map<string, Part>();
  const kits = new Map<string, Kit>();
  const tokens = new Map<string, { id: string; name: string }>();
  const devices: Device[] = [];
  const asked: string[] = [];
  let origin = "";

  const userOf = (request: Request) => tokens.get((request.headers.get("authorization") ?? "").replace(/^Bearer /, ""));
  const listed = (slug: string, k: Kit): KitListed => ({
    slug,
    name: k.sent.name,
    summary: k.sent.summary,
    asks: k.sent.asks,
    license: k.sent.license,
    author: [...tokens.values()].find((u) => u.id === k.owner)?.name ?? k.owner,
    version: k.versions.length,
    reaches: k.reaches ?? reachesOf(k.versions.at(-1)!.files, [slug]),
    installs: k.installs,
    updated: k.versions.at(-1)!.created,
    ...(k.vetted ? { vetted: k.vetted } : {}),
  });

  async function partFrom(form: FormData): Promise<{ files: Map<string, Uint8Array>; part: PublishedPart } | Response> {
    const files = new Map<string, Uint8Array>();
    for (const name of Object.keys(PUBLISHED_FILES)) {
      const f = form.get(name);
      if (f && typeof f === "object") files.set(name, new Uint8Array(await f.arrayBuffer()));
    }
    if (!PUBLISHED_NEEDED.every((n) => files.has(n))) return json({ ok: false, error: "a part's files are missing" }, 400);
    const part = readPublishedPart(new TextDecoder().decode(files.get("part.json")));
    if (!part) return json({ ok: false, error: "part.json is not a part" }, 400);
    if (files.has("program.json") && !readPublishedProgram(new TextDecoder().decode(files.get("program.json")))) return json({ ok: false, error: "program.json is not a program" }, 400);
    return { files, part };
  }

  async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;
    asked.push(`${method} ${path}`);
    const user = userOf(request);
    let m: RegExpExecArray | null;

    if (method === "POST" && path === "/api/auth/device/code") {
      const d: Device = { device: newId(), user: `${newId().slice(0, 4)}-${newId().slice(0, 4)}`.toUpperCase(), status: "pending" };
      devices.push(d);
      return json({ device_code: d.device, user_code: d.user, verification_uri: `${origin}/device`, verification_uri_complete: `${origin}/device?user_code=${d.user}`, expires_in: 600, interval: 0 });
    }
    if (method === "POST" && path === "/api/auth/device/token") {
      const body = (await request.json()) as { device_code?: string };
      const d = devices.find((x) => x.device === body.device_code);
      if (!d) return json({ error: "invalid_grant" }, 400);
      if (d.status === "pending") return json({ error: "authorization_pending" }, 400);
      if (d.status === "denied") return json({ error: "access_denied" }, 400);
      const token = newId() + newId();
      tokens.set(token, { id: "u1", name });
      devices.splice(devices.indexOf(d), 1);
      return json({ access_token: token, token_type: "Bearer", expires_in: 3600, scope: "" });
    }
    if (method === "GET" && path === "/device") {
      const code = url.searchParams.get("user_code") ?? "";
      const form = (action: string, label: string) => `<form method="post" action="/device"><input type="hidden" name="user_code" value="${code}"><input type="hidden" name="action" value="${action}"><button>${label}</button></form>`;
      return new Response(`<!doctype html><title>Sign in</title><p>The app on your computer wants to publish as ${name}. Code ${code}</p>${form("allow", "Allow")}${form("deny", "Deny")}`, { headers: { "content-type": "text/html" } });
    }
    if (method === "POST" && path === "/device") {
      const form = await request.formData();
      const d = devices.find((x) => x.user === form.get("user_code"));
      if (d) d.status = form.get("action") === "allow" ? "approved" : "denied";
      return new Response(`<!doctype html><p>Done — go back to the app.</p>`, { headers: { "content-type": "text/html" } });
    }
    if (method === "POST" && path === "/api/auth/sign-out") {
      tokens.delete((request.headers.get("authorization") ?? "").replace(/^Bearer /, ""));
      return json({ success: true });
    }
    if (method === "GET" && path === "/api/me") return user ? json({ ok: true, user: { ...user, image: null } }) : json({ ok: false, error: "Sign in first." }, 401);

    if (method === "POST" && path === "/api/parts") {
      if (!user) return json({ ok: false, error: "Sign in first." }, 401);
      const made = await partFrom(await request.formData());
      if (made instanceof Response) return made;
      const id = newId();
      parts.set(id, { owner: user.id, ...made, created: new Date().toISOString(), opened: 0 });
      return json({ ok: true, id, url: `${origin}/p/${id}` }, 201);
    }
    if ((m = /^\/api\/parts\/([A-Za-z0-9]{10})$/.exec(path))) {
      const p = parts.get(m[1]!);
      if (method === "GET") return p ? json({ ok: true, part: p.part, author: { name: [...tokens.values()].find((u) => u.id === p.owner)?.name ?? p.owner }, created: p.created, updated: p.created, opened: p.opened, program: p.files.has("program.json") }) : json({ ok: false, error: "No such part." }, 404);
      if (!user) return json({ ok: false, error: "Sign in first." }, 401);
      if (!p) return json({ ok: false, error: "No such part." }, 404);
      if (p.owner !== user.id) return json({ ok: false, error: "Not yours." }, 403);
      if (method === "DELETE") {
        parts.delete(m[1]!);
        return json({ ok: true });
      }
      if (method === "PUT") {
        const made = await partFrom(await request.formData());
        if (made instanceof Response) return made;
        Object.assign(p, made);
        return json({ ok: true, id: m[1], url: `${origin}/p/${m[1]}` });
      }
    }
    if (method === "GET" && (m = /^\/api\/parts\/([A-Za-z0-9]{10})\/program\.json$/.exec(path))) {
      const program = parts.get(m[1]!)?.files.get("program.json");
      if (!program) return json({ ok: false, error: "Not shared." }, 404);
      if (!user) return json({ ok: false, error: "Opening a part takes an account: sign in first, and if the app is signed in already, update it." }, 401);
      return new Response(Buffer.from(program), { headers: { "content-type": "application/json" } });
    }
    if (method === "POST" && (m = /^\/api\/parts\/([A-Za-z0-9]{10})\/opened$/.exec(path))) {
      const p = parts.get(m[1]!);
      if (!p || !p.files.has("program.json")) return json({ ok: false, error: "Not shared." }, 404);
      if (!user) return json({ ok: false, error: "Opening a part takes an account: sign in first, and if the app is signed in already, update it." }, 401);
      if (p.owner !== user.id) p.opened++;
      return json({ ok: true });
    }
    if (method === "GET" && (m = /^\/p\/([A-Za-z0-9]{10})\/part\.png$/.exec(path))) return parts.has(m[1]!) ? new Response(PIXEL, { headers: { "content-type": "image/png" } }) : new Response("", { status: 404 });

    if (method === "GET" && path === "/api/kits") return json({ ok: true, kits: [...kits].map(([slug, k]) => listed(slug, k)) });
    if (method === "POST" && path === "/api/kits") {
      if (!user) return json({ ok: false, error: "Sign in first." }, 401);
      const form = await request.formData();
      const sent = JSON.parse(await (form.get("kit.json") as File).text()) as KitSent;
      const { files } = JSON.parse(await (form.get("files.json") as File).text()) as { files: KitFiles["files"] };
      if (!form.get("example.png")) return json({ ok: false, error: "No picture." }, 400);
      const was = kits.get(sent.slug);
      if (was && was.owner !== user.id) return json({ ok: false, error: "Someone else's." }, 409);
      if (reachesOf(files, [sent.slug]).missing.length) return json({ ok: false, error: "It needs packages the app doesn't come with." }, 400);
      const version = { files, created: new Date().toISOString() };
      if (was) Object.assign(was, { sent, versions: [...was.versions, version] });
      else kits.set(sent.slug, { owner: user.id, sent, versions: [version], installs: 0 });
      return json({ ok: true, slug: sent.slug, version: kits.get(sent.slug)!.versions.length, url: `${origin}/kits/${sent.slug}` }, 201);
    }
    if ((m = /^\/api\/kits\/([a-z][a-z0-9_]+)(\/files|\/installed)?$/.exec(path))) {
      const k = kits.get(m[1]!);
      if (!k) return json({ ok: false, error: "No such kit." }, 404);
      if (method === "GET" && !m[2]) return json({ ok: true, kit: { ...listed(m[1]!, k), example: k.sent.example, versions: k.versions.map((v, i) => ({ version: i + 1, created: v.created })) } });
      if (method === "GET" && m[2] === "/files") {
        if (!user) return json({ ok: false, error: "Installing a kit takes an account: sign in first, and if the app is signed in already, update it." }, 401);
        const v = Number(url.searchParams.get("version") ?? k.versions.length);
        return json({ ok: true, slug: m[1], version: v, files: k.versions[v - 1]!.files });
      }
      if (method === "POST" && m[2] === "/installed") {
        if (!user) return json({ ok: false, error: "Sign in first." }, 401);
        k.installs++;
        return json({ ok: true });
      }
    }
    if (method === "GET" && /^\/kits\/[a-z][a-z0-9_]+\/example\.png$/.test(path)) return new Response(PIXEL, { headers: { "content-type": "image/png" } });
    if (method === "GET" && path === "/") return new Response("stand-in site", { headers: { "content-type": "text/plain" } });
    return json({ ok: false, error: "Not here." }, 404);
  }

  const server = createServer((req, res) => {
    const request = new Request(`${origin}${req.url}`, {
      method: req.method,
      headers: req.headers as Record<string, string>,
      ...(req.method === "GET" || req.method === "HEAD" ? {} : { body: Readable.toWeb(req) as ReadableStream, duplex: "half" }),
    } as RequestInit);
    void handle(request)
      .catch((e: unknown) => json({ ok: false, error: String(e) }, 500))
      .then(async (answer) => {
        res.writeHead(answer.status, Object.fromEntries(answer.headers));
        res.end(Buffer.from(await answer.arrayBuffer()));
      });
  });
  await new Promise<void>((done) => server.listen(port, "127.0.0.1", done));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const pick = (user?: string) => (user ? devices.find((d) => d.user === user) : devices.at(-1));
  return {
    origin,
    parts,
    kits,
    tokens,
    devices,
    asked,
    approve: (user) => void (pick(user) && (pick(user)!.status = "approved")),
    deny: (user) => void (pick(user) && (pick(user)!.status = "denied")),
    seedPart({ id, name: partName, author, program, license = "cc-by-4.0" }) {
      const owner = `seed-${author}`;
      tokens.set(`seed-token-${author}`, { id: owner, name: author });
      const part: PublishedPart = { format: 2, name: partName, size: [20, 20, 20], pieces: 1, filaments: ["#2f3640"], listed: true, license, sliders: [], app: "0.2.0" };
      const files = new Map<string, Uint8Array>([["part.json", new TextEncoder().encode(JSON.stringify(part))], ["program.json", new TextEncoder().encode(JSON.stringify(program))]]);
      parts.set(id, { owner, files, part, created: new Date().toISOString(), opened: 0 });
    },
    seedKit({ slug, name: kitName, author, files, summary = `${kitName}, made to measure.`, asks = [`a ${kitName.toLowerCase()} part`] }) {
      const owner = `seed-${author}`;
      tokens.set(`seed-token-${author}`, { id: owner, name: author });
      kits.set(slug, { owner, sent: { format: 1, slug, name: kitName, summary, asks, license: "cc-by-4.0", example: { request: asks[0]!, program: "" } }, versions: [{ files, created: new Date().toISOString() }], installs: 0 });
    },
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
}
