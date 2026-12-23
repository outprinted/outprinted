import { readdressTools } from "@platform/agent/connect.ts";
import { endsWithItsStarter } from "@platform/desktop/starter.ts";
import { json } from "@platform/shared/response.ts";
import { createReadStream, existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, extname, join, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { fromOutside } from "./account/account";
import { counted, tellCounts } from "./account/counts";
import { isDesktop } from "./account/desktop";
import { wireAgent } from "./agent/server";
import { takeDownLeft } from "./commands/publish";
import { rebuildAtStart } from "./document/session";
import { boxReady } from "./engine/build/box";
import { handleApi } from "./routes/api/router";
import { connections } from "./store/setup";

/**
 * Node HTTP server shared by Vite dev (`scripts/vite.ts`) and the production
 * bundle (`apps/product/.output/server/index.mjs`): enforces local admission
 * (`fromOutside`), dispatches `/api/*` HTTP and SSE requests, serves built
 * client assets and the SPA shell in production, and drains cleanly on
 * `SIGTERM` / `SIGINT` or launcher exit.
 */

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json",
  ".wasm": "application/wasm",
  ".txt": "text/plain; charset=utf-8",
  ".map": "application/json; charset=utf-8",
};

let prepared = false;
function prepare() {
  if (prepared) return;
  prepared = true;
  wireAgent();
  boxReady();
  void rebuildAtStart().catch(() => undefined);
}

/** Build a Web `Request` from a Node `IncomingMessage`; returns `undefined` on a malformed URL. */
function toWebRequest(req: IncomingMessage, signal?: AbortSignal): Request | undefined {
  const host = req.headers.host || "127.0.0.1";
  const raw = req.url || "/";
  let url: URL;
  try {
    url = /^https?:\/\//i.test(raw) ? new URL(raw) : new URL(`http://${host}${raw.startsWith("/") ? raw : `/${raw}`}`);
  } catch {
    return undefined;
  }
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item);
    } else {
      headers.set(key, value);
    }
  }
  const method = (req.method || "GET").toUpperCase();
  const hasBody = method !== "GET" && method !== "HEAD";
  return new Request(url, {
    method,
    headers,
    ...(signal ? { signal } : {}),
    ...(hasBody ? { body: Readable.toWeb(req) as unknown as BodyInit, duplex: "half" } : {}),
  } as RequestInit);
}

function applyFrameGuards(res: ServerResponse): void {
  if (!res.hasHeader("x-frame-options")) res.setHeader("x-frame-options", "DENY");
  const existingCsp = res.getHeader("content-security-policy");
  if (existingCsp === undefined) {
    res.setHeader("content-security-policy", "frame-ancestors 'none'");
  } else if (typeof existingCsp === "string" && !/\bframe-ancestors\b/i.test(existingCsp)) {
    res.setHeader("content-security-policy", `${existingCsp}; frame-ancestors 'none'`);
  }
}

/** Stream a Web `Response` onto a Node `ServerResponse`, absorbing client disconnects cleanly. */
async function writeWebResponse(req: IncomingMessage, res: ServerResponse, response: Response): Promise<void> {
  if (res.destroyed || res.writableEnded) {
    await response.body?.cancel().catch(() => undefined);
    return;
  }
  res.statusCode = response.status;
  response.headers.forEach((value, key) => {
    if (key.toLowerCase() !== "set-cookie") res.setHeader(key, value);
  });
  applyFrameGuards(res);
  for (const cookie of response.headers.getSetCookie?.() ?? []) res.appendHeader("set-cookie", cookie);

  if (!response.body || req.method === "HEAD") {
    await response.body?.cancel().catch(() => undefined);
    res.end();
    return;
  }

  const reader = response.body.getReader();
  const onClose = () => {
    if (!res.writableEnded) void reader.cancel().catch(() => undefined);
  };
  res.once("close", onClose);
  try {
    // Flush headers ahead of the first chunk so SSE streams open immediately.
    res.flushHeaders();
    while (true) {
      const { done, value } = await reader.read();
      if (done || res.destroyed || res.writableEnded) break;
      if (!res.write(value)) {
        await new Promise<void>((resolveDrain) => {
          const doneWait = () => {
            res.off("drain", doneWait);
            res.off("close", doneWait);
            resolveDrain();
          };
          res.once("drain", doneWait);
          res.once("close", doneWait);
        });
      }
    }
    if (!res.destroyed && !res.writableEnded) res.end();
  } catch {
    // Client closed mid-response (e.g. tab reload or aborted fetch).
    if (!res.destroyed && !res.writableEnded) res.destroy();
  } finally {
    res.off("close", onClose);
    await reader.cancel().catch(() => undefined);
  }
}

/** Handle an `/api/*` HTTP request (shared by Vite dev middleware and production). */
export async function handleApiRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
  prepare();
  // In Node 22 `req` emits "close" as soon as the request body finishes reading,
  // so only an unfinished `res` closing signals a client disconnect.
  const ac = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) ac.abort();
  };
  res.once("close", onClose);
  try {
    const request = toWebRequest(req, ac.signal);
    if (!request) {
      await writeWebResponse(req, res, json({ ok: false, error: "malformed request URL" }, 400));
      return;
    }
    const refusal = fromOutside(request);
    if (refusal) {
      await writeWebResponse(req, res, refusal);
      return;
    }
    const answer = await handleApi(request);
    await writeWebResponse(req, res, answer);
  } catch (err) {
    if (!res.destroyed && !res.writableEnded) {
      console.error(err);
      await writeWebResponse(req, res, json({ ok: false, error: "internal server error" }, 500));
    }
  } finally {
    res.off("close", onClose);
  }
}

/**
 * On the desktop app, rewrite saved MCP tool configs when the server moves to a
 * new port (`APP_ADDRESS`, or `HOST` and `PORT`) so external coding agents work
 * before any page opens.
 */
function readdressAtStart() {
  const port = process.env.PORT;
  if (!isDesktop() || !port) return;
  const address = process.env.APP_ADDRESS?.trim() || `http://${process.env.HOST || "127.0.0.1"}:${port}`;
  const moved = readdressTools(`${address}/api/mcp`, connections);
  if (moved.length) console.log(`the MCP address moved to ${address}: written into ${moved.join(", ")}`);
}

/** Serve built static assets and the SPA shell in production. */
function makeStaticHandler(publicDir: string) {
  let cachedShell: Buffer | null = null;
  const readShell = (): Buffer | null => {
    if (cachedShell) return cachedShell;
    try {
      return (cachedShell = readFileSync(join(publicDir, "index.html")));
    } catch {
      return null;
    }
  };

  return async (req: IncomingMessage, res: ServerResponse) => {
    const rawPath = (req.url || "/").split("?")[0]!;
    if (rawPath === "/api" || rawPath.startsWith("/api/")) {
      await handleApiRequest(req, res);
      return;
    }
    prepare();
    const request = toWebRequest(req);
    if (!request) {
      await writeWebResponse(req, res, json({ ok: false, error: "malformed request URL" }, 400));
      return;
    }
    const refusal = fromOutside(request);
    if (refusal) {
      await writeWebResponse(req, res, refusal);
      return;
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.statusCode = 405;
      res.setHeader("allow", "GET, HEAD");
      res.end();
      return;
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(rawPath);
    } catch {
      await writeWebResponse(req, res, json({ ok: false, error: "malformed percent-encoding in path" }, 400));
      return;
    }
    const rel = decoded.replace(/^\/+/, "");
    const target = resolve(publicDir, rel);
    const inside = target === publicDir || target.startsWith(publicDir + sep);
    if (inside && rel && rel !== "index.html" && existsSync(target) && statSync(target).isFile()) {
      const stat = statSync(target);
      res.statusCode = 200;
      applyFrameGuards(res);
      res.setHeader("content-type", MIME[extname(target).toLowerCase()] ?? "application/octet-stream");
      res.setHeader("content-length", String(stat.size));
      res.setHeader("cache-control", rel.startsWith("assets/") ? "public, max-age=31536000, immutable" : "no-cache");
      if (req.method === "HEAD") {
        res.end();
        return;
      }
      const stream = createReadStream(target);
      stream.on("error", () => {
        if (!res.destroyed && !res.writableEnded) res.destroy();
      });
      stream.pipe(res);
      return;
    }
    const shell = readShell();
    if (!shell) {
      res.statusCode = 404;
      res.end("Not Found");
      return;
    }
    if (req.method === "GET") counted("page");
    res.statusCode = 200;
    applyFrameGuards(res);
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.setHeader("content-length", String(shell.length));
    // Revalidate on each load so a release immediately serves the new shell.
    res.setHeader("cache-control", "no-cache");
    res.end(req.method === "HEAD" ? undefined : shell);
  };
}

function startProductionServer() {
  const publicDir = resolve(dirname(fileURLToPath(import.meta.url)), "..", "public");
  const handle = makeStaticHandler(publicDir);
  const server = createServer((req, res) => void handle(req, res));
  if (process.env.APP_E2E) server.keepAliveTimeout = 0;

  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    const timeoutMs = (Number.parseInt(process.env.SERVER_SHUTDOWN_TIMEOUT ?? "") || 5) * 1000;
    setTimeout(() => process.exit(0), timeoutMs).unref();
    const told = tellCounts();
    server.close(() => void told.finally(() => process.exit(0)));
    server.closeIdleConnections();
  };
  // Register SIGTERM before endsWithItsStarter() so it waits for drain rather than exiting immediately.
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);

  endsWithItsStarter();
  readdressAtStart();
  void takeDownLeft().catch((e: unknown) => console.log(`the pages of deleted parts were not taken down: ${(e as Error).message}`));

  const port = Number.parseInt(process.env.PORT ?? "", 10) || 3000;
  const host = process.env.HOST || "127.0.0.1";
  server.listen(port, host, () => {
    const addr = server.address() as AddressInfo | null;
    console.log(`Listening on http://${host}:${addr?.port ?? port}`);
  });
}

function isMain(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) startProductionServer();
