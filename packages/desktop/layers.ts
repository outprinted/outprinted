import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { type Artifact, sha256File, type System } from "./manifest.ts";

/**
 * A release's layers as they are packed: each a `.tar.gz` blob
 * (`blobs/<layer>-<hash>-<bytes>.tar.gz`) named by the hash of what it is
 * made of and by its own bytes, and a descriptor beside it saying which
 * layer of which system it is, which publish.ts gathers into the manifest.
 */

/** A packed layer: which one it is, for which system, and its blob. */
export interface Descriptor {
  readonly kind: "app" | "shell" | "node" | "engine" | "deps" | "fea";
  readonly system?: System;
  readonly artifact: Artifact;
}

function hasCommand(cmd: string): boolean {
  return spawnSync("sh", ["-c", `command -v ${cmd} >/dev/null 2>&1`]).status === 0;
}

/**
 * Pack `srcDir` as the blob of `layer` in `outDir`, in place of one packed there before (using `pigz` when installed).
 * Its name holds the start of its SHA-256, as the same parts packed twice are two archives, by their files' times, often
 * of one size: a release made again after it failed would find its file uploaded, and sign what was never.
 */
export function packTarGz(srcDir: string, outDir: string, layer: string, hash: string): Artifact {
  const blobs = join(outDir, "blobs");
  mkdirSync(blobs, { recursive: true });
  for (const name of readdirSync(blobs)) if (name.startsWith(`${layer}-`)) rmSync(join(blobs, name));
  const packing = join(outDir, `${layer}.packing`);
  const usePigz = process.platform !== "win32" && hasCommand("pigz");
  const env = { ...process.env, COPYFILE_DISABLE: "1" };
  const args = usePigz ? ["-I", "pigz", "-cf", packing, "-C", srcDir, "."] : ["-czf", packing, "-C", srcDir, "."];
  execFileSync("tar", args, { env, stdio: "inherit" });
  const size = statSync(packing).size;
  const sha256 = sha256File(packing);
  const file = `blobs/${layer}-${hash}-${sha256.slice(0, 12)}.tar.gz`;
  renameSync(packing, join(outDir, file));
  return { file, hash, sha256, size };
}

/** Write `desc` into `<outDir>/descriptors/`, one file per layer and system; returns its path. */
export function writeDescriptor(outDir: string, desc: Descriptor): string {
  const dir = join(outDir, "descriptors");
  mkdirSync(dir, { recursive: true });
  const name = desc.system ? `${desc.kind}-${desc.system}.json` : `${desc.kind}.json`;
  const path = join(dir, name);
  writeFileSync(path, `${JSON.stringify(desc, null, 2)}\n`, "utf8");
  return path;
}
