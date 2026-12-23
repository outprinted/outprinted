import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { type Artifact, type ReleaseManifest, signManifestBytes } from "./manifest.ts";

/**
 * Stand-in WSL executable and signed manifest feed for testing `wsl.ts` and
 * `launcher.ts` on Linux/macOS without requiring real Windows WSL.
 */

function packLayer(feedDir: string, relFile: string, hash: string, populate: (stage: string) => void): Artifact {
  const stage = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "wsl-layer-"));
  try {
    populate(stage);
    const out = NodePath.join(feedDir, relFile);
    NodeFS.mkdirSync(NodePath.dirname(out), { recursive: true });
    const res = NodeChildProcess.spawnSync("tar", ["-czf", out, "-C", stage, "."], { encoding: "utf8" });
    if (res.status !== 0) throw new Error(`tar failed: ${res.stderr}`);
    const bytes = NodeFS.readFileSync(out);
    return { file: relFile, hash, sha256: NodeCrypto.createHash("sha256").update(bytes).digest("hex"), size: bytes.length };
  } finally {
    NodeFS.rmSync(stage, { recursive: true, force: true });
  }
}

export interface LinuxFeedInput {
  readonly launcher: string;
  readonly version: string;
  readonly node?: string;
  readonly appHash?: string;
  readonly shellHash?: string;
  readonly nodeHash?: string;
  readonly engineHash?: string;
  readonly depsHash?: string;
  readonly tray?: { readonly name: string; readonly content: string };
}

/** Build a signed single-manifest feed in `dir` containing real `.tar.gz` layers for `linux-x64`. */
export async function linuxFeed(dir: string, privateKey: NodeCrypto.KeyObject, input: LinuxFeedInput): Promise<{ dir: string; manifest: ReleaseManifest }> {
  NodeFS.mkdirSync(dir, { recursive: true });
  const appHash = input.appHash ?? "111111111111";
  const shellHash = input.shellHash ?? "222222222222";
  const nodeHash = input.nodeHash ?? "333333333333";
  const engineHash = input.engineHash ?? "444444444444";
  const depsHash = input.depsHash ?? "555555555555";

  const shell = packLayer(dir, `blobs/shell-linux-x64-${shellHash}.tar.gz`, shellHash, (s) => {
    NodeFS.mkdirSync(NodePath.join(s, "resources"), { recursive: true });
    NodeFS.copyFileSync(input.launcher, NodePath.join(s, "resources", "launcher.cjs"));
    if (input.tray) NodeFS.writeFileSync(NodePath.join(s, input.tray.name), input.tray.content, { mode: 0o755 });
  });
  const node = packLayer(dir, `blobs/node-linux-x64-${nodeHash}.tar.gz`, nodeHash, (s) => {
    NodeFS.mkdirSync(NodePath.join(s, "node", "bin"), { recursive: true });
    NodeFS.symlinkSync(input.node ?? process.execPath, NodePath.join(s, "node", "bin", "node"));
  });
  const app = packLayer(dir, `blobs/app-${appHash}.tar.gz`, appHash, (s) => {
    NodeFS.mkdirSync(NodePath.join(s, "app", "server"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(s, "app", "server", "index.mjs"), `// ${input.version}\n`);
  });
  const engine = packLayer(dir, `blobs/engine-linux-x64-${engineHash}.tar.gz`, engineHash, (s) => {
    NodeFS.mkdirSync(NodePath.join(s, ".cache", "engine"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(s, ".cache", "engine", "marker"), engineHash);
  });
  const deps = packLayer(dir, `blobs/deps-linux-x64-${depsHash}.tar.gz`, depsHash, (s) => {
    NodeFS.mkdirSync(NodePath.join(s, ".cache", "tools"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(s, ".cache", "tools", "marker"), depsHash);
  });

  const manifest: ReleaseManifest = {
    schema: 1,
    version: input.version,
    publishedAt: "2026-12-02T00:00:00Z",
    app,
    systems: { "linux-x64": { shell, node, engine, deps } },
  };
  const file = NodePath.join(dir, "manifest.json");
  NodeFS.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
  const privPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  NodeFS.writeFileSync(`${file}.sig`, signManifestBytes(NodeFS.readFileSync(file), privPem));
  return { dir, manifest };
}

/** A held unpack into WSL: `reached` once one waits, until `release`. */
interface Held {
  readonly reached: () => boolean;
  readonly release: () => void;
}

export function standInWsl(dir: string, input: { distros: string[]; wsl1?: string[]; home: string; env: Record<string, string>; failing?: { word: string; times: number } }): { program: string; asked: () => string[]; backend: () => number; hold: () => Held } {
  const program = NodePath.join(dir, "wsl");
  const asked = NodePath.join(dir, "wsl-asked.txt");
  const backend = NodePath.join(dir, "wsl-backend.pid");
  const listed = NodePath.join(dir, "wsl-list.txt");
  const hold = NodePath.join(dir, "wsl-hold");
  const held = NodePath.join(dir, "wsl-held");
  const rows = [...input.distros.map((d, i) => [d, i === 0, 2] as const), ...(input.wsl1 ?? []).map((d) => [d, false, 1] as const)];
  NodeFS.writeFileSync(listed, Buffer.from(["  NAME      STATE           VERSION", ...rows.map(([d, first, version]) => `${first ? "*" : " "} ${d.padEnd(9)} Stopped         ${version}`)].map((l) => `${l}\r\n`).join(""), "utf16le"));
  const env = Object.entries({ HOME: input.home, PATH: process.env.PATH ?? "", ...input.env })
    .map(([k, v]) => `${k}='${v.replaceAll("'", `'\\''`)}'`)
    .join(" ");
  NodeFS.mkdirSync(input.home, { recursive: true });
  NodeFS.writeFileSync(
    program,
    [
      "#!/bin/sh",
      `if [ "$1" = "-l" ]; then ${rows.length ? `cat '${listed}'; exit 0` : "echo 'no distributions'; exit 1"}; fi`,
      `printf '%s\\n' "$2" >> '${asked}'`,
      ...(input.failing
        ? [`case "$*" in *${input.failing.word}*) n=$(cat '${dir}/wsl-failed' 2>/dev/null || echo 0); if [ "$n" -lt ${input.failing.times} ]; then echo $((n + 1)) > '${dir}/wsl-failed'; exit 255; fi;; esac`]
        : []),
      `case "$*" in *"tar -xzf"*) if [ -e '${hold}' ]; then : > '${held}'; while [ -e '${hold}' ]; do sleep 0.05; done; fi;; esac`,
      "shift 2",
      `if [ "$1" = "--cd" ]; then shift 2; fi`,
      "shift",
      `case "$*" in *--backend*) echo $$ > '${backend}';; esac`,
      `cd '${input.home}' && exec env -i ${env} "$@"`,
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  return {
    program,
    asked: () => (NodeFS.existsSync(asked) ? NodeFS.readFileSync(asked, "utf8").split("\n").filter(Boolean) : []),
    backend: () => Number(NodeFS.readFileSync(backend, "utf8").trim()),
    // Every unpack into WSL from now waits at its start, before it reads a byte, until released.
    hold: () => {
      NodeFS.rmSync(held, { force: true });
      NodeFS.writeFileSync(hold, "");
      return { reached: () => NodeFS.existsSync(held), release: () => NodeFS.rmSync(hold, { force: true }) };
    },
  };
}
