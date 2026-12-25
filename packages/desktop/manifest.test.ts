import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { allArtifacts, parseManifest, signManifestBytes, unsupported, verifyManifestBytes } from "./manifest.ts";

/** Desktop release manifest compatibility, optional signed FEA layer parsing, and supported platform checks. */

const SHA = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

function artifact(name: string, size = 1024) {
  return {
    file: `blobs/${name}-deadbeef1234-0123456789ab.tar.gz`,
    hash: "deadbeef1234",
    sha256: SHA,
    size,
  };
}

function baseManifest(fea?: unknown) {
  const linux: Record<string, unknown> = {
    shell: artifact("shell-linux-x64", 4096),
    node: artifact("node-linux-x64", 2048),
    engine: artifact("engine-linux-x64", 3072),
    deps: artifact("deps-linux-x64", 8192),
  };
  if (fea !== undefined) linux.fea = fea;
  return {
    schema: 1,
    version: "1.2.3",
    publishedAt: "2026-01-01T00:00:00.000Z",
    app: artifact("app", 512),
    systems: { "linux-x64": linux },
  };
}

it("says why the app does not run on a computer, and nothing of one it runs on", () => {
  const on = (platform: string, arch: string, glibc?: string) => unsupported(platform, arch, () => glibc);
  expect([on("linux", "x64", "2.38"), on("linux", "x64", "2.41"), on("win32", "x64"), on("darwin", "arm64")]).toEqual([undefined, undefined, undefined, undefined]);
  expect(on("linux", "x64", "2.35")).toMatch(/needs glibc 2\.38 or newer .*has glibc 2\.35$/);
  expect(on("linux", "x64")).toMatch(/has another C library$/);
  expect(on("linux", "arm64", "2.41")).toMatch(/this computer is linux-arm64$/);
  expect(on("darwin", "x64")).toMatch(/Macs with Apple silicon, and this computer is darwin-x64$/);
});

describe("release manifest optional fea layer", () => {
  it("parses existing manifests without fea identically and omits fea from allArtifacts", () => {
    const parsed = parseManifest(baseManifest());
    expect(parsed.systems["linux-x64"]?.fea).toBeUndefined();
    expect("fea" in parsed.systems["linux-x64"]!).toBe(false);
    expect(allArtifacts(parsed)).toHaveLength(5);
  });

  it("parses and verifies a signed manifest carrying an optional fea layer", () => {
    const fea = artifact("fea-linux-x64", 65_536);
    const raw = Buffer.from(JSON.stringify(baseManifest(fea)), "utf8");
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const sig = signManifestBytes(raw, privateKey.export({ type: "pkcs8", format: "pem" }) as string);
    expect(verifyManifestBytes(raw, sig, publicKey.export({ type: "spki", format: "pem" }) as string)).toBe(true);

    const parsed = parseManifest(JSON.parse(raw.toString("utf8")));
    expect(parsed.systems["linux-x64"]?.fea).toEqual(fea);
    expect(allArtifacts(parsed).map((a) => a.file)).toContain(fea.file);
    expect(allArtifacts(parsed)).toHaveLength(6);
  });

  it("rejects malformed optional fea artifacts", () => {
    expect(() => parseManifest(baseManifest(null))).toThrow(/systems\.linux-x64\.fea must be an object/);
    expect(() => parseManifest(baseManifest({ ...artifact("fea-linux-x64"), file: "../escape.tar.gz" }))).toThrow(/systems\.linux-x64\.fea\.file is invalid/);
    expect(() => parseManifest(baseManifest({ ...artifact("fea-linux-x64"), hash: "short" }))).toThrow(/systems\.linux-x64\.fea\.hash is invalid/);
    expect(() => parseManifest(baseManifest({ ...artifact("fea-linux-x64"), sha256: "not-hex" }))).toThrow(/systems\.linux-x64\.fea\.sha256 is invalid/);
    expect(() => parseManifest(baseManifest({ ...artifact("fea-linux-x64"), size: 0 }))).toThrow(/systems\.linux-x64\.fea\.size must be a positive integer/);
  });
});
