import { createHash } from "node:crypto";
import { perProcess } from "@platform/shared/process.ts";
import type { Shown } from "./protocol";

/**
 * Stores pictures and video attached to or returned during a conversation in
 * the document's blob store, addressed by SHA-256 hash so the page loads them
 * from `/api/session/<id>/media/<hash>?type=...`.
 */
const DATA = /^data:([^;,]+);base64,/;

/** Where the bytes go: the app's blob store, keyed by path. */
export interface Blobs {
  get(key: string): Promise<Uint8Array | null>;
  put(key: string, body: Uint8Array): Promise<void>;
}

function pictureOf(dataUrl: string): { picture: Shown["pictures"][number]; bytes: Uint8Array } | null {
  const type = DATA.exec(dataUrl);
  if (!type) return null;
  const bytes = Buffer.from(dataUrl.slice(type[0].length), "base64");
  return { picture: { hash: createHash("sha256").update(bytes).digest("hex"), mediaType: type[1] }, bytes };
}

/** The key of the blob `hash` names in a thread's media, or null for anything that is not a hash. */
export function mediaKey(threadId: string, hash: string): string | null {
  return /^[0-9a-f]{64}$/.test(hash) ? `media/${threadId}/${hash}` : null;
}

/** The puts `keepMediaNow` started that have not landed, by key. */
const landing = perProcess("mediaLanding", () => new Map<string, Promise<void>>());

/** Keep a picture asynchronously while returning its hash immediately (for ACP streaming tool results). */
export function keepMediaNow(blobs: Blobs, threadId: string, dataUrl: string): Shown["pictures"][number] | null {
  const got = pictureOf(dataUrl);
  if (!got) return null;
  const key = mediaKey(threadId, got.picture.hash)!;
  const put: Promise<void> = blobs
    .put(key, got.bytes)
    .catch((e) => console.error(`[agent] a picture of conversation ${threadId} was not kept: ${e instanceof Error ? e.message : e}`))
    .finally(() => landing.get(key) === put && landing.delete(key));
  landing.set(key, put);
  return got.picture;
}

/** Wait until a pending `keepMediaNow` write for `key` has landed. */
export const landed = (key: string): Promise<void> => landing.get(key) ?? Promise.resolve();
