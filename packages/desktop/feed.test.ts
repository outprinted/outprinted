import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { expect, it, onTestFinished } from "vitest";

import { downloadArtifact, feedOf, readManifest } from "./feed.ts";
import { type Artifact, type ReleaseManifest, signManifestBytes } from "./manifest.ts";

function signedFeed() {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "desktop-feed-"));
  onTestFinished(() => NodeFS.rmSync(dir, { recursive: true, force: true }));
  const { privateKey, publicKey } = NodeCrypto.generateKeyPairSync("ed25519");
  const privPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString();

  const blobs = NodePath.join(dir, "blobs");
  NodeFS.mkdirSync(blobs, { recursive: true });
  const makeBlob = (name: string, hash: string, content: string): Artifact => {
    const bytes = Buffer.from(content);
    const file = `blobs/${name}`;
    NodeFS.writeFileSync(NodePath.join(dir, file), bytes);
    return { file, hash, sha256: NodeCrypto.createHash("sha256").update(bytes).digest("hex"), size: bytes.length };
  };

  const app = makeBlob("app-111111111111.tar.gz", "111111111111", "app-bundle-0.5.4");
  const manifest: ReleaseManifest = {
    schema: 1,
    version: "0.5.4",
    publishedAt: "2026-12-02T00:00:00Z",
    app,
    systems: {
      "linux-x64": {
        shell: makeBlob("shell-linux-x64-222222222222.tar.gz", "222222222222", "shell"),
        node: makeBlob("node-linux-x64-333333333333.tar.gz", "333333333333", "node"),
        engine: makeBlob("engine-linux-x64-444444444444.tar.gz", "444444444444", "engine"),
        deps: makeBlob("deps-linux-x64-555555555555.tar.gz", "555555555555", "deps"),
      },
    },
  };
  const manifestPath = NodePath.join(dir, "manifest.json");
  NodeFS.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  const sign = (keyPem = privPem) => NodeFS.writeFileSync(`${manifestPath}.sig`, signManifestBytes(NodeFS.readFileSync(manifestPath), keyPem));
  sign();
  return { dir, manifestPath, manifest, app, sign, pubPem, at: feedOf(dir) };
}

it("accepts a validly signed manifest and rejects wrong keys or tampered bytes", async () => {
  const f = signedFeed();
  const got = await readManifest(f.at, f.pubPem);
  expect(got.manifest).toEqual(f.manifest);

  const otherPriv = NodeCrypto.generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  f.sign(otherPriv);
  await expect(readManifest(f.at, f.pubPem)).rejects.toThrow(/not signed by this app's releases/);

  f.sign();
  NodeFS.appendFileSync(f.manifestPath, " ");
  await expect(readManifest(f.at, f.pubPem)).rejects.toThrow(/not signed by this app's releases/);
});

it("verifies artifact SHA-256 and size on download and removes corrupted files", async () => {
  const f = signedFeed();
  const to = NodePath.join(f.dir, "got.tar.gz");
  await downloadArtifact(f.at, f.app, to);
  expect(NodeFS.readFileSync(to, "utf8")).toBe("app-bundle-0.5.4");

  NodeFS.writeFileSync(NodePath.join(f.dir, f.app.file), "tampered-payload");
  await expect(downloadArtifact(f.at, f.app, to)).rejects.toThrow(/SHA-256 or size/);
  expect(NodeFS.existsSync(to)).toBe(false);
});

it("aborts stalled manifest and artifact fetches and cuts off oversized streams mid-transfer without writing excess bytes", async () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "desktop-feed-http-"));
  onTestFinished(() => NodeFS.rmSync(dir, { recursive: true, force: true }));
  let chunksSent = 0;
  let streamClosed = false;
  const server = NodeHttp.createServer((request, response) => {
    if (request.url === "/stall/manifest.json") {
      // Never answer so the manifest timeout triggers.
      return;
    }
    if (request.url === "/stall/blobs/slow.tar.gz") {
      response.writeHead(200, { "content-type": "application/octet-stream" });
      response.write("partial");
      // Leave TCP connection open without ending so the idle timeout triggers.
      return;
    }
    if (request.url === "/flood/blobs/tiny.tar.gz") {
      // Chunked stream with no Content-Length that tries to send far more than manifest size.
      response.writeHead(200, { "content-type": "application/octet-stream" });
      const timer = setInterval(() => {
        if (response.destroyed || chunksSent >= 50) {
          clearInterval(timer);
          streamClosed = true;
          return;
        }
        chunksSent += 1;
        response.write(Buffer.alloc(1024, 0x41));
      }, 10);
      request.on("close", () => {
        clearInterval(timer);
        streamClosed = true;
      });
      return;
    }
    response.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => void (server.closeAllConnections(), server.close()));
  const { port } = server.address() as NodeNet.AddressInfo;

  await expect(readManifest(`http://127.0.0.1:${port}/stall/`, undefined, 150, { retryDelayMs: 10 })).rejects.toThrow(/could not fetch manifest\.json from .* \(timed out\)/);

  const slow: Artifact = { file: "blobs/slow.tar.gz", hash: "111111111111", sha256: "0".repeat(64), size: 100 };
  const slowOut = NodePath.join(dir, "slow.tar.gz");
  await expect(downloadArtifact(`http://127.0.0.1:${port}/stall/`, slow, slowOut, undefined, { idleTimeoutMs: 150, retryDelayMs: 20 })).rejects.toThrow(/stopped at/);
  expect(NodeFS.existsSync(slowOut)).toBe(false);

  const tiny: Artifact = { file: "blobs/tiny.tar.gz", hash: "222222222222", sha256: "0".repeat(64), size: 64 };
  const tinyOut = NodePath.join(dir, "tiny.tar.gz");
  await expect(downloadArtifact(`http://127.0.0.1:${port}/flood/`, tiny, tinyOut, undefined, { idleTimeoutMs: 1_000, retryDelayMs: 20 })).rejects.toThrow(/exceeded manifest size/);
  expect(NodeFS.existsSync(tinyOut)).toBe(false);
  await expect.poll(() => streamClosed).toBe(true);
  expect(chunksSent).toBeLessThan(10);
});

it("retries transient HTTP manifest failures, does not retry 404, and reports the network cause instead of claiming no manifest", async () => {
  const f = signedFeed();
  const manifestBytes = NodeFS.readFileSync(f.manifestPath);
  const sigBytes = NodeFS.readFileSync(`${f.manifestPath}.sig`);
  let flakyHits = 0;
  let missingHits = 0;
  const server = NodeHttp.createServer((request, response) => {
    if (request.url === "/flaky/manifest.json") {
      flakyHits += 1;
      if (flakyHits === 1) {
        // Drop the TCP socket before headers to simulate a stale keep-alive or mid-flight reset.
        request.socket.destroy();
        return;
      }
      if (flakyHits === 2) {
        response.writeHead(503).end("temporarily unavailable");
        return;
      }
      response.writeHead(200, { "content-type": "application/json" }).end(manifestBytes);
      return;
    }
    if (request.url === "/flaky/manifest.json.sig") {
      response.writeHead(200, { "content-type": "text/plain" }).end(sigBytes);
      return;
    }
    if (request.url === "/missing/manifest.json") {
      missingHits += 1;
      response.writeHead(404).end("not found");
      return;
    }
    response.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => void (server.closeAllConnections(), server.close()));
  const { port } = server.address() as NodeNet.AddressInfo;

  const got = await readManifest(`http://127.0.0.1:${port}/flaky/`, f.pubPem, 2_000, { retryDelayMs: 10 });
  expect(got.manifest).toEqual(f.manifest);
  expect(flakyHits).toBe(3);

  await expect(readManifest(`http://127.0.0.1:${port}/missing/`, f.pubPem, 2_000, { retryDelayMs: 10 })).rejects.toThrow(/answered 404 for manifest\.json/);
  expect(missingHits).toBe(1);

  // An unreachable port reports the real socket error rather than "no manifest.json".
  const dead = NodeNet.createServer();
  await new Promise<void>((resolve) => dead.listen(0, "127.0.0.1", resolve));
  const deadPort = (dead.address() as NodeNet.AddressInfo).port;
  await new Promise<void>((resolve) => dead.close(() => resolve()));
  await expect(readManifest(`http://127.0.0.1:${deadPort}/`, f.pubPem, 1_000, { retryDelayMs: 10 })).rejects.toThrow(/could not fetch manifest\.json from .* \(.*ECONNREFUSED.*\)/i);

  // Missing local file feed still reports "no manifest.json at <dir>".
  const emptyDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "desktop-feed-empty-"));
  onTestFinished(() => NodeFS.rmSync(emptyDir, { recursive: true, force: true }));
  await expect(readManifest(feedOf(emptyDir), f.pubPem)).rejects.toThrow(/no manifest\.json at /);
});
