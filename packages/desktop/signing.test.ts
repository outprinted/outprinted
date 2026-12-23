import { createHash, createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { checkManifestDir, signManifestDir } from "./signing.ts";

/**
 * A release's lists of layers (signing.ts) are signed over the bytes the
 * desktop app verifies, and a list or a layer changed since fails.
 */

const dir = mkdtempSync(join(tmpdir(), "app-signing-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("a release manifest", () => {
  it("signs manifest.json over its exact bytes and rejects tampered manifests, missing signatures, or corrupted local blobs", () => {
    const feed = join(dir, "feed");
    mkdirSync(join(feed, "blobs"), { recursive: true });
    const artifact = (file: string, hash: string, bytes: string) => ({
      file,
      hash,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      size: bytes.length,
    });
    const app = artifact("blobs/app-111111111111.tar.gz", "111111111111", "app-bytes");
    writeFileSync(join(feed, app.file), "app-bytes");
    const manifest = `${JSON.stringify({
      schema: 1,
      version: "1.1.0",
      publishedAt: "2026-12-02T00:00:00Z",
      app,
      systems: {
        "win32-x64": {
          shell: artifact("blobs/shell-win32-x64-222222222222.tar.gz", "222222222222", "shell"),
          node: artifact("blobs/node-win32-x64-333333333333.tar.gz", "333333333333", "node"),
          engine: artifact("blobs/engine-win32-x64-444444444444.tar.gz", "444444444444", "engine"),
          deps: artifact("blobs/deps-win32-x64-555555555555.tar.gz", "555555555555", "deps"),
        },
      },
    }, null, 2)}\n`;
    writeFileSync(join(feed, "manifest.json"), manifest);
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const pem = { private: privateKey.export({ type: "pkcs8", format: "pem" }).toString(), public: publicKey.export({ type: "spki", format: "pem" }).toString() };

    expect(signManifestDir(feed, pem.private)).toBe("manifest.json");
    expect(verify(null, Buffer.from(manifest), createPublicKey(pem.public), Buffer.from(readFileSync(join(feed, "manifest.json.sig"), "utf8"), "base64"))).toBe(true);
    expect(checkManifestDir(feed, pem.public)).toEqual([]);

    writeFileSync(join(feed, app.file), "app-byteS");
    writeFileSync(join(feed, "manifest.json"), JSON.stringify(JSON.parse(manifest)));
    expect(checkManifestDir(feed, pem.public)).toEqual([
      "manifest.json: its signature is not the key's",
      "blobs/app-111111111111.tar.gz: not the artifact manifest.json names (its size or SHA-256 differs)",
    ]);
    unlinkSync(join(feed, app.file));
    unlinkSync(join(feed, "manifest.json.sig"));
    expect(checkManifestDir(feed, pem.public, true)).toContain("manifest.json: not signed (no manifest.json.sig)");
    expect(checkManifestDir(feed, pem.public, true)).toContain("blobs/app-111111111111.tar.gz: missing, which manifest.json names");
  });
});
