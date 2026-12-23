import { createHash, randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Engine, startEngine } from "../../src/engine/build/engine";
import { ROOT } from "../../src/shared/env";

/**
 * The engine's SHA-256 (core/sha256.hpp), through the compiled-in
 * `standin.sha256` test job (`--testing`): FIPS 180-4's own examples, and
 * every length across the blocks its padding ends in, given in pieces cut
 * anywhere, the digest node's.
 */

let engine: Engine;
beforeAll(async () => {
  engine = await startEngine(ROOT, { testing: true });
});
afterAll(() => engine?.end());

const sha256 = async (...pieces: Uint8Array[]) => (await engine.compute("standin.sha256", [pieces])).result;
const utf8 = (s: string) => new TextEncoder().encode(s);

describe("the engine's SHA-256", () => {
  it.each([
    ["nothing", "", "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"],
    ["one block", "abc", "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"],
    ["a block whose length takes one more", "abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq", "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"],
    ["two blocks", "abcdefghbcdefghicdefghijdefghijkefghijklfghijklmghijklmnhijklmnoijklmnopjklmnopqklmnopqrlmnopqrsmnopqrstnopqrstu", "cf5b16a778af8380036ce59e7b0492370b249b11e8f07a51afac45037afee9d1"],
    ["a million a's", "a".repeat(1_000_000), "cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0"],
  ])("is FIPS 180-4's digest of %s", async (_, text, digest) => {
    expect(await sha256(utf8(text))).toBe(digest);
  });

  it("is node's digest of each length to past three blocks, its bytes given in pieces cut anywhere", async () => {
    const lengths = Array.from({ length: 200 }, (_, n) => n);
    const said = await Promise.all(
      lengths.map((n) => {
        const bytes = new Uint8Array(randomBytes(n));
        const cuts = [0, ...Array.from({ length: n % 4 }, () => Math.floor(Math.random() * (n + 1))).sort((a, b) => a - b), n];
        return Promise.all([sha256(...cuts.slice(1).map((end, k) => bytes.subarray(cuts[k], end))), createHash("sha256").update(bytes).digest("hex")]);
      }),
    );
    expect(said.filter(([engine, node]) => engine !== node)).toEqual([]);
  });
});
