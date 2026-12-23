import type { LookupFunction } from "node:net";
import { isIP } from "node:net";
import { lookup as dnsLookup } from "node:dns/promises";
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import { Readable } from "node:stream";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";

/**
 * Helpers for fetching external URLs on the user's machine: guarded
 * fetch that blocks loopback and link-local targets across DNS and redirects
 * while allowing LAN and tailnet hosts, bounded response reading, error
 * formatting, and a site's bot check told apart from a plain refusal.
 */

const MAX_REDIRECTS = 10;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

type Lookup = (host: string) => Promise<ReadonlyArray<{ address: string }>>;

const defaultLookup: Lookup = (host) => dnsLookup(host, { all: true });

function parseIpv4(ip: string): [number, number, number, number] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => (/^\d+$/.test(p) ? Number(p) : -1));
  if (nums.some((n) => n < 0 || n > 255)) return null;
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

function isBlockedIpv4(a: number, b: number): boolean {
  // 127.0.0.0/8 loopback, 0.0.0.0/8 unspecified, 169.254.0.0/16 link-local / cloud metadata.
  return a === 127 || a === 0 || (a === 169 && b === 254);
}

function parseIpv6(ip: string): number[] | null {
  let normalized = ip;
  if (normalized.includes(".")) {
    const lastColon = normalized.lastIndexOf(":");
    if (lastColon < 0) return null;
    const v4 = parseIpv4(normalized.slice(lastColon + 1));
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    normalized = `${normalized.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = normalized.split("::");
  if (halves.length > 2) return null;
  let parts: string[];
  if (halves.length === 2) {
    const left = halves[0] ? halves[0].split(":") : [];
    const right = halves[1] ? halves[1].split(":") : [];
    const missing = 8 - left.length - right.length;
    if (missing < 0) return null;
    parts = [...left, ...Array<string>(missing).fill("0"), ...right];
  } else {
    parts = normalized.split(":");
    if (parts.length !== 8) return null;
  }
  const groups: number[] = [];
  for (const part of parts) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
    groups.push(parseInt(part, 16));
  }
  return groups;
}

function isBlockedIpv6(g: number[]): boolean {
  // :: unspecified and ::1 loopback.
  const firstSixZero = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0;
  if (firstSixZero && g[6] === 0 && (g[7] === 0 || g[7] === 1)) return true;
  // fe80::/10 link-local.
  if ((g[0]! & 0xffc0) === 0xfe80) return true;
  // fd00:ec2::254 AWS EC2 IPv6 instance metadata service.
  if (g[0] === 0xfd00 && g[1] === 0x0ec2 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0 && g[6] === 0 && g[7] === 0x0254) return true;
  // ::ffff:0:0/96 IPv4-mapped, ::0:0/96 IPv4-compatible, and 64:ff9b::/96 NAT64.
  const embeddedV4 =
    (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && (g[5] === 0xffff || g[5] === 0)) ||
    (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0);
  if (embeddedV4) return isBlockedIpv4(g[6]! >> 8, g[6]! & 0xff);
  return false;
}

export function isBlockedIp(ip: string): boolean {
  const bare = ip.replace(/^\[|\]$/g, "").split("%")[0]!.toLowerCase();
  const family = isIP(bare);
  if (family === 4) {
    const v4 = parseIpv4(bare);
    return !v4 || isBlockedIpv4(v4[0], v4[1]);
  }
  if (family === 6) {
    const v6 = parseIpv6(bare);
    return !v6 || isBlockedIpv6(v6);
  }
  return true;
}

interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

async function assertAllowedUrl(url: URL, lookup: Lookup): Promise<ResolvedAddress[]> {
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`refused protocol ${url.protocol} (only http and https are allowed)`);
  }
  const bare = url.hostname.replace(/^\[|\]$/g, "").split("%")[0]!.toLowerCase();
  const host = bare.replace(/\.+$/, "");
  if (!host) throw new Error("refused address with no host");
  if (host === "localhost" || host.endsWith(".localhost")) {
    throw new Error(`refused loopback host ${host}`);
  }
  const literalFamily = isIP(bare);
  if (literalFamily !== 0) {
    if (isBlockedIp(bare)) throw new Error(`refused loopback or link-local address ${bare}`);
    return [{ address: bare, family: literalFamily as 4 | 6 }];
  }
  const addresses = await lookup(host);
  if (addresses.length === 0) throw new Error(`could not resolve host ${host}`);
  const pinned: ResolvedAddress[] = [];
  for (const { address } of addresses) {
    if (isBlockedIp(address)) throw new Error(`refused ${host}: resolved to blocked address ${address}`);
    const family = isIP(address.replace(/^\[|\]$/g, "").split("%")[0]!);
    if (family === 4 || family === 6) pinned.push({ address, family });
  }
  if (pinned.length === 0) throw new Error(`could not resolve host ${host}`);
  return pinned;
}

const NULL_BODY_STATUSES = new Set([204, 205, 304]);

/** Issue one HTTP(S) request directly to the already-validated IP addresses so DNS cannot rebind between check and connect. */
async function pinnedRequest(url: URL, init: RequestInit, pinned: readonly ResolvedAddress[]): Promise<Response> {
  if (init.signal?.aborted) throw init.signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
  const isHttps = url.protocol === "https:";
  const method = (init.method ?? "GET").toUpperCase();
  const headers: Record<string, string | string[]> = {};
  if (init.headers) {
    const h = new Headers(init.headers);
    h.forEach((value, key) => {
      headers[key] = value;
    });
  }
  const pinnedLookup: LookupFunction = (_hostname, options, cb) => {
    const opts = typeof options === "number" ? { family: options, all: false } : options;
    const matches = opts.family ? pinned.filter((a) => a.family === opts.family) : [...pinned];
    const chosen = matches.length ? matches : [...pinned];
    if (opts.all) {
      cb(null, chosen);
    } else {
      cb(null, chosen[0]!.address, chosen[0]!.family);
    }
  };
  let bodyBuf: Buffer | undefined;
  if (init.body !== undefined && init.body !== null) {
    if (typeof init.body === "string") bodyBuf = Buffer.from(init.body, "utf8");
    else if (init.body instanceof Uint8Array) bodyBuf = Buffer.from(init.body);
    else if (init.body instanceof ArrayBuffer) bodyBuf = Buffer.from(init.body);
    else if (init.body instanceof URLSearchParams) {
      bodyBuf = Buffer.from(init.body.toString(), "utf8");
      if (!("content-type" in headers)) headers["content-type"] = "application/x-www-form-urlencoded;charset=UTF-8";
    } else {
      const encoded = new Response(init.body);
      const contentType = encoded.headers.get("content-type");
      if (contentType && !("content-type" in headers)) headers["content-type"] = contentType;
      bodyBuf = Buffer.from(await encoded.arrayBuffer());
    }
    if (!("content-length" in headers) && !("transfer-encoding" in headers)) {
      headers["content-length"] = String(bodyBuf.byteLength);
    }
  }
  const bareHost = url.hostname.replace(/^\[|\]$/g, "");
  return new Promise<Response>((resolve, reject) => {
    const transport = isHttps ? NodeHttps : NodeHttp;
    const req = transport.request(
      url,
      {
        agent: false,
        method,
        headers,
        lookup: pinnedLookup,
        // RFC 6066 forbids IP literals in TLS SNI (`servername`), and Node throws ERR_INVALID_ARG_VALUE if set.
        ...(isHttps && isIP(bareHost) === 0 ? { servername: bareHost } : {}),
        ...(init.signal ? { signal: init.signal } : {}),
      },
      (res) => {
        try {
          const status = res.statusCode ?? 0;
          if (!Number.isInteger(status) || status < 200 || status > 599) {
            res.destroy();
            reject(new Error(`invalid HTTP response status ${status}`));
            return;
          }
          const resHeaders = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            if (v === undefined) continue;
            if (Array.isArray(v)) {
              for (const item of v) resHeaders.append(k, item);
            } else {
              resHeaders.set(k, v);
            }
          }
          let body: ReadableStream<Uint8Array> | null;
          if (method === "HEAD" || NULL_BODY_STATUSES.has(status)) {
            res.resume();
            body = null;
          } else {
            const encoding = (resHeaders.get("content-encoding") ?? "").trim().toLowerCase();
            let stream: NodeJS.ReadableStream = res;
            if (encoding === "gzip" || encoding === "x-gzip") {
              const decompressor = createGunzip();
              res.on("error", (err) => decompressor.destroy(err));
              stream = res.pipe(decompressor);
              resHeaders.delete("content-encoding");
              resHeaders.delete("content-length");
            } else if (encoding === "deflate") {
              const decompressor = createInflate();
              res.on("error", (err) => decompressor.destroy(err));
              stream = res.pipe(decompressor);
              resHeaders.delete("content-encoding");
              resHeaders.delete("content-length");
            } else if (encoding === "br") {
              const decompressor = createBrotliDecompress();
              res.on("error", (err) => decompressor.destroy(err));
              stream = res.pipe(decompressor);
              resHeaders.delete("content-encoding");
              resHeaders.delete("content-length");
            }
            body = Readable.toWeb(stream as Readable) as ReadableStream<Uint8Array>;
          }
          const statusText = (res.statusMessage ?? "").replace(/[^\t\x20-\x7e\x80-\xff]/g, "");
          resolve(new Response(body, { status, statusText, headers: resHeaders }));
        } catch (err) {
          res.destroy();
          reject(err);
        }
      },
    );
    req.once("error", reject);
    if (bodyBuf) req.end(bodyBuf);
    else req.end();
  });
}

/**
 * Fetch an external http(s) URL while blocking loopback, unspecified, and
 * link-local / cloud-metadata destinations across DNS lookups and redirects,
 * pinning the validated IP on the outgoing socket to prevent DNS rebinding.
 * Private LAN and tailnet addresses stay reachable.
 */
export async function guardedFetch(
  input: Parameters<typeof fetch>[0],
  init?: Parameters<typeof fetch>[1],
  ops?: {
    fetch?: typeof fetch;
    lookup?: Lookup;
  },
): Promise<Response> {
  const customFetch = ops?.fetch;
  const lookup = ops?.lookup ?? defaultLookup;
  const redirectMode = init?.redirect ?? "follow";

  let current = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  let requestInit: RequestInit =
    input instanceof Request
      ? {
          method: input.method,
          headers: new Headers(input.headers),
          ...(input.body !== null ? { body: input.body } : {}),
          signal: input.signal,
          ...init,
        }
      : { ...init };

  for (let hops = 0; ; hops++) {
    const pinned = await assertAllowedUrl(current, lookup);
    const res = customFetch ? await customFetch(current.href, { ...requestInit, redirect: "manual" }) : await pinnedRequest(current, requestInit, pinned);
    if (!REDIRECT_STATUSES.has(res.status)) return res;
    const location = res.headers.get("location");
    if (!location || redirectMode === "manual") return res;
    void res.body?.cancel();
    if (redirectMode === "error") throw new Error(`redirect refused for ${current.href}`);
    if (hops >= MAX_REDIRECTS) throw new Error(`too many redirects (more than ${MAX_REDIRECTS})`);

    const next = new URL(location, current);
    const headers = new Headers(requestInit.headers);
    if (next.origin !== current.origin) {
      headers.delete("authorization");
      headers.delete("cookie");
    }
    const method = (requestInit.method ?? "GET").toUpperCase();
    if ((res.status === 303 && method !== "GET" && method !== "HEAD") || ((res.status === 301 || res.status === 302) && method === "POST")) {
      headers.delete("content-length");
      headers.delete("content-type");
      requestInit = { ...requestInit, method: "GET", body: undefined, headers };
    } else {
      requestInit = { ...requestInit, headers };
    }
    current = next;
  }
}

/**
 * A response's body, read until `max` bytes and no further: an answer that
 * says no length, or lies about it, cannot make the server hold more. Null
 * where the body is larger, the rest of it cancelled — or, with `truncate`,
 * the first `max` bytes alone.
 */
export async function readBytes(res: Response, max: number, truncate = false): Promise<Uint8Array | null> {
  if (!res.body) return new Uint8Array(0);
  const reader = res.body.getReader();
  const pieces: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (size + value.byteLength > max) {
      await reader.cancel().catch(() => undefined);
      if (!truncate) return null;
      pieces.push(value.subarray(0, max - size));
      size = max;
      break;
    }
    size += value.byteLength;
    pieces.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const piece of pieces) {
    out.set(piece, at);
    at += piece.byteLength;
  }
  return out;
}

/**
 * Why an address was not fetched, in words: the platform's fetch says only
 * "fetch failed", and why, a name not found, a connection refused or
 * redirects that went round, in the error's cause, which is said after it.
 */
export function whyNotFetched(error: unknown): string {
  const words: string[] = [];
  for (let e = error; e != null && words.length < 4; e = (e as { cause?: unknown }).cause) words.push(e instanceof Error ? e.message : String(e));
  return words.join(": ");
}

/**
 * The words of a site's bot check, the page it answers a program it takes
 * for a bot with: a browser passes it by running it, a plain fetch never
 * does ("Just a moment...", DataDome's, PerimeterX's and Imperva's).
 */
const BOT_CHECK = /Just a moment\.\.\.|Attention Required!|challenge-platform|cf[-_]chl|Enable JavaScript and cookies to continue|verify (?:that )?you are (?:a )?human|captcha-delivery\.com|px-captcha|Pardon Our Interruption/i;

/** The statuses a bot check answers with. */
const CHECKED = new Set([403, 429, 503]);

/**
 * Whether an answer is a site's bot check: one of its statuses with its
 * words, or, where the answer's words were not read (`words` undefined),
 * the status alone; words of one with no status said.
 */
export function botCheck(status: number | undefined, words: string | undefined): boolean {
  if (status !== undefined && !CHECKED.has(status)) return false;
  return words === undefined ? status !== undefined : BOT_CHECK.test(words);
}

/**
 * The words of a site turning a visitor away outright, which a real browser
 * meets too and no bot check's script lets past: CloudFront's "Request
 * blocked", Akamai's "Access Denied", and the "you have been blocked" and
 * country ban pages of the CDN most sites sit behind.
 */
const TURNED_AWAY = /The request could not be satisfied[\s\S]{0,400}Request blocked|Access Denied[\s\S]{0,400}You don't have permission to access|Sorry, you have been blocked|has banned the country or region/i;

/** Whether a page's words are a site turning its visitor away (`TURNED_AWAY`). */
export const turnedAway = (words: string) => TURNED_AWAY.test(words);
