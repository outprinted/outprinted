import { resolve } from "node:path";
import { blobStore } from "@platform/shared/blobs.ts";
import { DOCS } from "./store";

/**
 * Local filesystem blob store under `<DOCS>/blobs/` for conversation media,
 * document attachments, and cached build outputs (@platform/shared/blobs.ts).
 */
const store = blobStore(resolve(DOCS, "blobs"));

/** Where the blob of a key is on disk, for a run that reads it in place (src/engine/build/linked.ts). */
export const blobFile = store.file;

/** Store the bytes under the key, whole or not at all. */
export const putBlob = store.put;

/** The bytes, or null when there is no such blob. */
export const getBlob = store.get;

/** The bytes as a stream, or null when there is no such blob. */
export const streamBlob = store.stream;

/** Delete everything under a prefix. */
export const deleteBlobs = store.remove;

/** Delete the blobs directly under a prefix last written before `before` (epoch ms), except those whose name `keep` holds on to. */
export const sweepBlobs = store.sweep;

/**
 * Blob prefixes kept with a document under `<kind>/<document's id>/`.
 */
export const DOCUMENT_BLOBS = ["media", "sheets"] as const;

/** Where a document's blobs of a kind are kept. */
export const documentBlobs = (kind: (typeof DOCUMENT_BLOBS)[number], doc: string): string => `${kind}/${doc}`;

/** Delete every blob kept with a document, of every kind (`routes/api/-remove.ts`). */
export async function forgetDocumentBlobs(doc: string): Promise<void> {
  for (const kind of DOCUMENT_BLOBS) await deleteBlobs(documentBlobs(kind, doc));
}
