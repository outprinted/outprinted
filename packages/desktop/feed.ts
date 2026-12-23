import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeStream from "node:stream";
import * as NodeURL from "node:url";

import { downloads } from "./home.ts";
import { type Artifact, type ReleaseManifest, parseManifest, verifyManifestBytes } from "./manifest.ts";

/**
 * The app's release feed: served from `https://downloads.<domain>/app/`, or
 * the local directory / URL `<ID>_UPDATES` names (staged builds, tests).
 *
 * Every release publishes a single `manifest.json` alongside its Ed25519
 * signature `manifest.json.sig`, signed by the release key whose public half
 * is embedded below. The manifest is accepted only when its signature holds,
 * and every downloaded artifact is verified against the manifest's SHA-256
 * and byte size before use.
 */

/** The release's public key (PEM); its private half signs `manifest.json` and is never in a repository. */
export const FEED_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAvoxusdJ015/aZg4AWZtZEtpMoBqIeR6XGRQi7IjKLF4=
-----END PUBLIC KEY-----
`;

const MANIFEST_FILE = "manifest.json";
const MANIFEST_TIMEOUT_MS = 15_000;
const DOWNLOAD_IDLE_TIMEOUT_MS = 30_000;

class OversizedArtifactError extends Error {}

class FeedStatusError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** Whether the feed said it has no such file, as one with no release yet does, rather than nothing. */
export const notThere = (error: unknown): boolean =>
  error instanceof FeedStatusError ? error.status === 404 : error instanceof Error && (error.cause as NodeJS.ErrnoException | undefined)?.code === "ENOENT";

/** Unwrap Node/undici `TypeError("fetch failed")` and `AggregateError` into the concrete cause for logs and notifications. */
export function errorReason(error: unknown): string {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current instanceof Error; depth++) {
    if (current.name === "TimeoutError") return "timed out";
    if (current instanceof AggregateError && current.errors.length > 0) {
      current = current.errors[0];
      continue;
    }
    if (current.cause !== undefined && (current.message === "fetch failed" || !current.message)) {
      current = current.cause;
      continue;
    }
    break;
  }
  if (!(current instanceof Error)) return String(current);
  if (current.name === "TimeoutError") return "timed out";
  const code = typeof (current as NodeJS.ErrnoException).code === "string" ? (current as NodeJS.ErrnoException).code : undefined;
  const msg = current.message.trim();
  if (code && msg && !msg.includes(code)) return `${code}: ${msg}`;
  return msg || code || current.name;
}

/** Verified manifest together with its raw signed bytes. */
export interface SignedManifest {
  readonly bytes: Buffer;
  readonly manifest: ReleaseManifest;
}

/** Feed base URL (ending in `/`): the folder or URL `<ID>_UPDATES` names (`named`), else the downloads host of the brand's domain (home.ts `downloads`). */
export function feedOf(named: string | undefined, domain?: string): string {
  const at = !named ? `${downloads(domain)}/app` : /^[a-z][a-z0-9+.-]+:/i.test(named) ? named : NodeURL.pathToFileURL(named).href;
  return at.endsWith("/") ? at : `${at}/`;
}

const placeOf = (feed: string) => (feed.startsWith("file:") ? NodeURL.fileURLToPath(feed) : new URL(feed).host);

const encodePath = (rel: string) => rel.split("/").map(encodeURIComponent).join("/");

/** Fetch a relative file from the feed (HTTP/HTTPS or local `file:` folder). */
async function feedFile(feed: string, relPath: string, signal?: AbortSignal): Promise<Response> {
  const url = new URL(encodePath(relPath), feed).href;
  const isFile = url.startsWith("file:");
  let response: Response;
  try {
    if (isFile) {
      const path = NodeURL.fileURLToPath(url);
      const size = (await NodeFS.promises.stat(path)).size;
      const stream = NodeFS.createReadStream(path);
      if (signal) {
        if (signal.aborted) {
          stream.destroy(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
        } else {
          const onAbort = () => stream.destroy(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
          signal.addEventListener("abort", onAbort, { once: true });
          stream.once("close", () => signal.removeEventListener("abort", onAbort));
        }
      }
      response = new Response(NodeStream.Readable.toWeb(stream) as ReadableStream, { headers: { "content-length": String(size) } });
    } else response = await fetch(url, { cache: "no-store", ...(signal ? { signal } : {}) });
  } catch (error) {
    if (isFile && (error as NodeJS.ErrnoException)?.code === "ENOENT") {
      throw new Error(`no ${relPath} at ${placeOf(feed)}`, { cause: error });
    }
    const verb = isFile ? "read" : "fetch";
    const prep = isFile ? "at" : "from";
    throw new Error(`could not ${verb} ${relPath} ${prep} ${placeOf(feed)} (${errorReason(error)})`, { cause: error });
  }
  if (!response.ok) throw new FeedStatusError(response.status, `${placeOf(feed)} answered ${response.status} for ${relPath}`);
  return response;
}

async function readFeedBytes(feed: string, relPath: string, timeoutMs: number): Promise<Buffer> {
  const response = await feedFile(feed, relPath, AbortSignal.timeout(timeoutMs));
  try {
    return Buffer.from(await response.arrayBuffer());
  } catch (error) {
    throw new Error(`could not read ${relPath} from ${placeOf(feed)} (${errorReason(error)})`, { cause: error });
  }
}

/** Read and verify `manifest.json` against `manifest.json.sig` using `publicKeyPem`; retries transient HTTP failures up to 3 times. */
export async function readManifest(
  feed: string,
  publicKeyPem = FEED_PUBLIC_KEY,
  timeoutMs = MANIFEST_TIMEOUT_MS,
  options?: { readonly retryDelayMs?: number },
): Promise<SignedManifest> {
  const attempts = feed.startsWith("file:") ? 1 : 3;
  const retryDelayMs = options?.retryDelayMs ?? Math.min(500, timeoutMs);
  let bytes: Buffer | undefined;
  let signature = "";
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      bytes = await readFeedBytes(feed, MANIFEST_FILE, timeoutMs);
      signature = (await readFeedBytes(feed, `${MANIFEST_FILE}.sig`, timeoutMs)).toString("utf8").trim();
      lastError = undefined;
      break;
    } catch (error) {
      if (error instanceof FeedStatusError && error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429) {
        throw error;
      }
      lastError = error;
      if (attempt < attempts) await new Promise((resolve) => setTimeout(resolve, attempt * retryDelayMs));
    }
  }
  if (lastError !== undefined || !bytes) throw lastError;
  if (!verifyManifestBytes(bytes, signature, publicKeyPem)) {
    throw new Error(`the release manifest at ${placeOf(feed)} (${MANIFEST_FILE}) is not signed by this app's releases`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch (error) {
    throw new Error(`${MANIFEST_FILE} at ${placeOf(feed)} is not valid JSON`, { cause: error });
  }
  return { bytes, manifest: parseManifest(parsed) };
}

/** Download an artifact to `to` and verify both its size and SHA-256; retries transient HTTP drops up to 3 times and removes partial/bad files on failure. */
export async function downloadArtifact(
  feed: string,
  artifact: Artifact,
  to: string,
  progress?: (received: number, total: number) => void,
  options?: { readonly idleTimeoutMs?: number; readonly retryDelayMs?: number },
): Promise<void> {
  const attempts = feed.startsWith("file:") ? 1 : 3;
  const idleTimeoutMs = options?.idleTimeoutMs ?? DOWNLOAD_IDLE_TIMEOUT_MS;
  const retryDelayMs = options?.retryDelayMs ?? 1_500;
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      await downloadArtifactOnce(feed, artifact, to, idleTimeoutMs, progress);
      return;
    } catch (error) {
      if (error instanceof OversizedArtifactError) throw error;
      lastError = error;
      if (attempt < attempts) await new Promise((resolve) => setTimeout(resolve, attempt * retryDelayMs));
    }
  }
  throw lastError;
}

async function downloadArtifactOnce(
  feed: string,
  artifact: Artifact,
  to: string,
  idleTimeoutMs: number,
  progress?: (received: number, total: number) => void,
): Promise<void> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const resetTimer = () => {
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(new Error(`download of ${artifact.file} stalled for ${idleTimeoutMs} ms`)), idleTimeoutMs);
  };
  resetTimer();
  let response: Response;
  try {
    response = await feedFile(feed, artifact.file, controller.signal);
  } catch (error) {
    clearTimeout(timer);
    throw error;
  }

  const announced = Number(response.headers.get("content-length"));
  if (Number.isInteger(announced) && announced > artifact.size) {
    clearTimeout(timer);
    controller.abort();
    await response.body?.cancel().catch(() => undefined);
    throw new OversizedArtifactError(`the SHA-256 or size of ${artifact.file} exceeded manifest size (${announced} B > ${artifact.size} B)`);
  }
  if (!response.body) {
    clearTimeout(timer);
    throw new Error(`the download of ${artifact.file} had no response body`);
  }

  const hash = NodeCrypto.createHash("sha256");
  const out = await NodeFS.promises.open(to, "w");
  let closed = false;
  const closeOut = async () => {
    if (closed) return;
    closed = true;
    await out.close();
  };
  let received = 0;
  let excess = false;
  try {
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      resetTimer();
      // Abort before writing excess bytes so a malicious or broken stream cannot fill disk.
      if (received + chunk.byteLength > artifact.size) {
        excess = true;
        received += chunk.byteLength;
        controller.abort();
        break;
      }
      hash.update(chunk);
      await out.write(chunk);
      received += chunk.byteLength;
      progress?.(received, artifact.size);
    }
  } catch (error) {
    if (!excess) {
      await closeOut().catch(() => undefined);
      await NodeFS.promises.rm(to, { force: true });
      throw new Error(`the download of ${artifact.file} stopped at ${Math.round(received / 1e6)} of ${Math.round(artifact.size / 1e6)} MB`, { cause: error });
    }
  } finally {
    clearTimeout(timer);
    await closeOut().catch(() => undefined);
  }
  if (excess) {
    await NodeFS.promises.rm(to, { force: true });
    throw new OversizedArtifactError(`the SHA-256 or size of ${artifact.file} exceeded manifest size (${artifact.size} B)`);
  }
  const got = hash.digest("hex");
  if (received !== artifact.size || got !== artifact.sha256) {
    await NodeFS.promises.rm(to, { force: true });
    throw new Error(`the SHA-256 or size of ${artifact.file} is ${got} (${received} B), manifest says ${artifact.sha256} (${artifact.size} B)`);
  }
}
