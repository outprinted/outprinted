import { describe, expect, it } from "vitest";
import { type Blobs, keepMediaNow, landed, mediaKey } from "./media";

const bytes = Buffer.alloc(9000, 7);
const photo = `data:image/png;base64,${bytes.toString("base64")}`;

const kept = new Map<string, Uint8Array>();
const blobs: Blobs = {
  get: async (key) => kept.get(key) ?? null,
  put: async (key, body) => void kept.set(key, body),
};

describe("conversation media blobs", () => {
  it("stores data URLs by SHA-256 hash under the thread's media, validates keys, and waits for in-flight puts", async () => {
    const docId = `media-doc-${Date.now()}`;
    kept.clear();
    const pic = keepMediaNow(blobs, docId, photo);
    expect(pic).toMatchObject({ mediaType: "image/png", hash: expect.stringMatching(/^[0-9a-f]{64}$/) });
    const key = mediaKey(docId, pic!.hash)!;
    expect(key).toBe(`media/${docId}/${pic!.hash}`);
    expect(mediaKey(docId, "../etc/passwd")).toBeNull();
    expect(keepMediaNow(blobs, docId, "not-a-data-url")).toBeNull();

    await landed(key);
    expect(Buffer.from((await blobs.get(key))!).equals(bytes)).toBe(true);
    expect([...kept.keys()]).toEqual([key]);
  });
});
