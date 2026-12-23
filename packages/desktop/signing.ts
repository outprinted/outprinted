import { createHash, generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { allArtifacts, parseManifest, signManifestBytes, verifyManifestBytes } from "./manifest.ts";

/**
 * A release's signature: the Ed25519 key a release's `manifest.json` is
 * signed with, kept outside any checkout, and the signing and checking of a
 * feed folder by it, as every installed app checks the updates it is given
 * (manifest.ts `verifyManifestBytes`).
 */

/** The signing key, outside any checkout: the private half readable by its owner alone. */
export const KEYS = join(homedir(), ".config", "runtime-signing");
export const PRIVATE_KEY = join(KEYS, "manifest.key");
export const PUBLIC_KEY = join(KEYS, "manifest.pub");

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** Sign `manifest.json` in `dir` with the Ed25519 private key (PEM), writing `manifest.json.sig`. */
export function signManifestDir(dir: string, privateKey: string): string {
  const file = join(dir, "manifest.json");
  if (!existsSync(file)) throw new Error(`${dir} has no manifest.json`);
  writeFileSync(`${file}.sig`, signManifestBytes(readFileSync(file), privateKey));
  return "manifest.json";
}

/**
 * Verify `manifest.json` + `manifest.json.sig` in `dir` with `publicKey` (PEM),
 * and check the size and SHA-256 of any referenced blobs present locally under `dir`.
 * Pass `requireAll: true` when every blob must exist beside the manifest.
 */
export function checkManifestDir(dir: string, publicKey: string, requireAll = false): string[] {
  const file = join(dir, "manifest.json");
  if (!existsSync(file)) return [`${dir} has no manifest.json`];
  const wrong: string[] = [];
  const bytes = readFileSync(file);
  const sig = `${file}.sig`;
  if (!existsSync(sig)) wrong.push("manifest.json: not signed (no manifest.json.sig)");
  else if (!verifyManifestBytes(bytes, readFileSync(sig, "utf8"), publicKey)) wrong.push("manifest.json: its signature is not the key's");
  let manifest;
  try {
    manifest = parseManifest(JSON.parse(bytes.toString("utf8")));
  } catch (error) {
    wrong.push(`manifest.json: ${error instanceof Error ? error.message : String(error)}`);
    return wrong;
  }
  for (const artifact of allArtifacts(manifest)) {
    const path = join(dir, artifact.file);
    if (!existsSync(path)) {
      if (requireAll) wrong.push(`${artifact.file}: missing, which manifest.json names`);
    } else if (statSync(path).size !== artifact.size || sha256(readFileSync(path)) !== artifact.sha256) {
      wrong.push(`${artifact.file}: not the artifact manifest.json names (its size or SHA-256 differs)`);
    } else {
      console.log(`signing: ${artifact.file}: ok`);
    }
  }
  return wrong;
}

/** The signing key, made once: never made again over one that is there, which every installed app checks its updates with. Returns what it made, said. */
export function makeSigningKey(): string {
  if (existsSync(PRIVATE_KEY)) throw new Error(`${PRIVATE_KEY} is there already: a key made again would sign what no installed app accepts`);
  mkdirSync(KEYS, { recursive: true, mode: 0o700 });
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  writeFileSync(PRIVATE_KEY, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  writeFileSync(PUBLIC_KEY, publicKey.export({ type: "spki", format: "pem" }), { mode: 0o644 });
  return `made ${PRIVATE_KEY} (its owner's alone) and ${PUBLIC_KEY}, which the desktop app carries:\n${readFileSync(PUBLIC_KEY, "utf8")}`;
}
