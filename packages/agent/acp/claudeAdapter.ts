import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream, existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { perProcess } from "@platform/shared/process.ts";

/**
 * On-demand installer for `@agentclientprotocol/claude-agent-acp`.
 *
 * Its dependency closure includes Anthropic's non-OSS
 * `@anthropic-ai/claude-agent-sdk`, so this repository neither bundles nor
 * redistributes it. Instead, the first time a user runs Claude Code in the
 * built-in chat, the exact SHA-512-pinned npm tarballs are downloaded directly
 * from `registry.npmjs.org` into the user's app scratch directory and verified
 * before extraction.
 */

interface PinnedPackage {
  readonly name: string;
  readonly url: string;
  readonly integrity: string;
}

const npm = (name: string, version: string, integrity: string): PinnedPackage => ({
  name,
  url: `https://registry.npmjs.org/${name}/-/${name.split("/").pop()}-${version}.tgz`,
  integrity,
});

/** Exact transitive pure-JS closure pinned to pnpm-lock.yaml SHA-512 digests. */
const PACKAGES: readonly PinnedPackage[] = [
  npm("@agentclientprotocol/claude-agent-acp", "0.89.1", "sha512-t1k8YPDvo/zUghL3x2pFs40tWfYTLhYmK8jt37CVBpY7eq1Ztj2hLZBAmy9ZX++tUyJaGfuuMrzvJGvU9tjBsg=="),
  npm("@agentclientprotocol/sdk", "1.8.0", "sha512-fbP7qHZsFyTJVT0/RPrcWJ8An26qLXHEuGCHHEKDyxD1xpXV+Ejyh2LAE6vBAFePkpVjZeeohnbgvuEhZ7wLMg=="),
  npm("@anthropic-ai/claude-agent-sdk", "0.3.293", "sha512-DVfn46SmpfB7xaKuUHsAC+qwY27hOLHNbvF7FoNOAXLZPRTeCr68SjhBjlFOtk+jz5Nf7pfUwnIUDFcdVih6Dg=="),
  npm("diff", "9.0.0", "sha512-svtcdpS8CgJyqAjEQIXdb3OjhFVVYjzGAPO8WGCmRbrml64SPw/jJD4GoE98aR7r25A0XcgrK3F02yw9R/vhQw=="),
  npm("zod", "4.6.7", "sha512-g8W2D2kU6a8untc053fX1uVBKzM7yqAxW/3zwk83+6RyF2+SKOuV+c0wBDhUwzV1PaGapmZH+rmcUzPf+3CGwg=="),
];

const STALLED_MS = 60_000;
const MAX_TARBALL_BYTES = 25 * 1024 * 1024;
const tar = process.platform === "win32" ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";
const inFlight = perProcess("claudeAdapterFetch", () => new Map<string, Promise<void>>());

function adapterPaths(home: string) {
  const tag = createHash("sha256")
    .update(PACKAGES.map((p) => `${p.name}@${p.integrity}`).join("\n"))
    .digest("hex")
    .slice(0, 12);
  const root = join(resolve(home), "adapters");
  const here = join(root, `claude-agent-acp-${tag}`);
  return {
    root,
    here,
    whole: join(here, ".whole"),
    entry: join(here, "node_modules", "@agentclientprotocol", "claude-agent-acp", "dist", "index.js"),
  };
}

/** Path to the on-demand SHA-512-pinned Claude Code ACP adapter entrypoint under `home`. */
export function claudeAdapterPath(home: string): string {
  return adapterPaths(home).entry;
}

async function downloadTarball(pkg: PinnedPackage, to: string): Promise<void> {
  const dash = pkg.integrity.indexOf("-");
  const hash = createHash(pkg.integrity.slice(0, dash));
  const partial = `${to}.partial`;
  const stall = new AbortController();
  const quiet = setTimeout(() => stall.abort(new Error(`${pkg.url} stopped sending`)), STALLED_MS);
  let received = 0;
  try {
    const answer = await fetch(pkg.url, { signal: stall.signal });
    if (!answer.ok || !answer.body) throw new Error(`${pkg.url} answered ${answer.status}`);
    await pipeline(
      answer.body,
      async function* (chunks: AsyncIterable<Uint8Array>) {
        for await (const chunk of chunks) {
          quiet.refresh();
          received += chunk.length;
          if (received > MAX_TARBALL_BYTES) {
            const err = new Error(`${pkg.url} exceeded maximum allowed tarball size`);
            stall.abort(err);
            throw err;
          }
          hash.update(chunk);
          yield chunk;
        }
      },
      createWriteStream(partial),
    );
  } catch (err) {
    rmSync(partial, { force: true });
    throw err;
  } finally {
    clearTimeout(quiet);
  }
  if (hash.digest("base64") !== pkg.integrity.slice(dash + 1)) {
    rmSync(partial, { force: true });
    throw new Error(`${pkg.url} did not match its pinned SHA-512 digest`);
  }
  renameSync(partial, to);
}

async function installPinned(home: string): Promise<void> {
  const { root, here, whole } = adapterPaths(home);
  if (existsSync(whole)) return;
  const stage = `${here}.partial-${process.pid}`;
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(stage, { recursive: true });
  try {
    for (const pkg of PACKAGES) {
      const archive = join(stage, `${pkg.name.replace("/", "+")}.tgz`);
      await downloadTarball(pkg, archive);
      const into = join(stage, "node_modules", ...pkg.name.split("/"));
      mkdirSync(into, { recursive: true });
      await promisify(execFile)(tar, ["-xzf", archive, "-C", into, "--strip-components=1"], { windowsHide: true });
      rmSync(archive, { force: true });
    }
    writeFileSync(join(stage, ".whole"), "");
    rmSync(here, { recursive: true, force: true });
    renameSync(stage, here);
  } catch (err) {
    rmSync(stage, { recursive: true, force: true });
    throw err;
  }
  for (const old of readdirSync(root)) {
    const full = join(root, old);
    if (full === here || !old.startsWith("claude-agent-acp-")) continue;
    try {
      rmSync(full, { recursive: true, force: true });
    } catch {
      // Held open by an earlier process; cleaned up on the next refresh.
    }
  }
}

/** Ensure the Claude Code ACP adapter is installed under `home`. */
export async function ensureClaudeAdapter(home: string): Promise<void> {
  const { here, whole } = adapterPaths(home);
  if (existsSync(whole)) return;
  const existing = inFlight.get(here);
  if (existing) return existing;
  const work = installPinned(home).finally(() => {
    if (inFlight.get(here) === work) inFlight.delete(here);
  });
  inFlight.set(here, work);
  return work;
}
