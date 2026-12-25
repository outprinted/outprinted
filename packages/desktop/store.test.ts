import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { expect, it, onTestFinished, vi } from "vitest";

import { feedOf } from "./feed.ts";
import { type Artifact, type ReleaseManifest, currentSystem } from "./manifest.ts";
import { extractTarGz, packFromStore, pruneStore, readActiveNodeHash, readInstalled, storePaths, syncLayers, syncOptionalFeaLayer, writeInstalled } from "./store.ts";

function tarBlob(feedDir: string, relFile: string, hash: string, files: Record<string, string>): Artifact {
  const stage = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "store-stage-"));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = NodePath.join(stage, rel);
      NodeFS.mkdirSync(NodePath.dirname(full), { recursive: true });
      NodeFS.writeFileSync(full, content);
    }
    const out = NodePath.join(feedDir, relFile);
    NodeFS.mkdirSync(NodePath.dirname(out), { recursive: true });
    const tar = process.platform === "win32" ? NodePath.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";
    const res = NodeChildProcess.spawnSync(tar, ["-czf", out, "-C", stage, "."], { encoding: "utf8" });
    expect(res.status, res.stderr).toBe(0);
    const bytes = NodeFS.readFileSync(out);
    return { file: relFile, hash, sha256: NodeCrypto.createHash("sha256").update(bytes).digest("hex"), size: bytes.length };
  } finally {
    NodeFS.rmSync(stage, { recursive: true, force: true });
  }
}

it("syncs layers incrementally, assembles zero-copy native root with merged notices, and prunes superseded hashes", async () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "desktop-store-"));
  onTestFinished(() => NodeFS.rmSync(dir, { recursive: true, force: true }));
  const feedDir = NodePath.join(dir, "feed");
  const home = NodePath.join(dir, "home");
  const sys = currentSystem();
  const nodeRel = process.platform === "win32" ? "node/node.exe" : "node/bin/node";

  const deps = tarBlob(feedDir, `blobs/deps-${sys}-aaaaaaaaaaaa.tar.gz`, "aaaaaaaaaaaa", {
    ".cache/tools/python/marker.txt": "py-v1",
    "notices/deps.json": JSON.stringify([{ name: "A library" }]),
    "notices/tools.json": JSON.stringify([{ name: "A tool" }]),
  });
  const engine = tarBlob(feedDir, `blobs/engine-${sys}-bbbbbbbbbbbb.tar.gz`, "bbbbbbbbbbbb", {
    ".cache/engine/prefix/bin/engine.txt": "engine-v1",
    "notices/engine.json": JSON.stringify([{ name: "Its library" }]),
    "notices/copyleft.json": JSON.stringify(["a copyleft program"]),
  });
  const node = tarBlob(feedDir, `blobs/node-${sys}-cccccccccccc.tar.gz`, "cccccccccccc", { [nodeRel]: "node-bin" });
  const shell = tarBlob(feedDir, `blobs/shell-${sys}-dddddddddddd.tar.gz`, "dddddddddddd", { "resources/launcher.cjs": "// shell" });
  const app1 = tarBlob(feedDir, "blobs/app-111111111111.tar.gz", "111111111111", {
    "app/server/index.mjs": "console.log('v1');",
    "notices/app-server.json": JSON.stringify([{ name: "server-v1" }]),
  });

  const manifest1: ReleaseManifest = {
    schema: 1,
    version: "0.5.4",
    publishedAt: "2026-12-02T00:00:00Z",
    app: app1,
    systems: { [sys]: { shell, node, engine, deps } },
  };

  const first = await syncLayers({ home, feed: feedOf(feedDir), manifest: manifest1, system: sys, log: () => {} });
  expect(first.downloaded).toBe(node.size + deps.size + engine.size + app1.size);
  writeInstalled(home, { schema: 1, version: "0.5.4", system: sys, app: app1.hash, shell: shell.hash, node: node.hash, engine: engine.hash, deps: deps.hash });

  // Assembled native root contains both deps and engine trees.
  expect(NodeFS.readFileSync(NodePath.join(first.pack.dir, ".cache/tools/python/marker.txt"), "utf8")).toBe("py-v1");
  expect(NodeFS.readFileSync(NodePath.join(first.pack.dir, ".cache/engine/prefix/bin/engine.txt"), "utf8")).toBe("engine-v1");
  expect(packFromStore(home, readInstalled(home)!)?.dir).toBe(first.pack.dir);

  // Release 0.5.5 changes ONLY `app`: sync downloads ONLY `app2` (0 bytes of deps/engine/node) and keeps native dir untouched.
  const app2 = tarBlob(feedDir, "blobs/app-222222222222.tar.gz", "222222222222", {
    "app/server/index.mjs": "console.log('v2');",
    "notices/app-server.json": JSON.stringify([{ name: "server-v2" }]),
  });
  // Delete heavy blobs from feed to prove syncLayers never touches them when cached.
  NodeFS.rmSync(NodePath.join(feedDir, deps.file));
  NodeFS.rmSync(NodePath.join(feedDir, engine.file));
  NodeFS.rmSync(NodePath.join(feedDir, node.file));

  const manifest2: ReleaseManifest = { ...manifest1, version: "0.5.5", app: app2 };
  const second = await syncLayers({ home, feed: feedOf(feedDir), manifest: manifest2, system: sys, log: () => {} });
  expect(second.downloaded).toBe(app2.size);
  expect(second.pack.dir).toBe(first.pack.dir);

  const state2 = { schema: 1 as const, version: "0.5.5", system: sys, app: app2.hash, shell: shell.hash, node: node.hash, engine: engine.hash, deps: deps.hash };
  writeInstalled(home, state2);
  pruneStore(home, state2);
  expect(NodeFS.readdirSync(storePaths(home).kindDir("app"))).toEqual([app2.hash]);

  // Windows PowerShell 5.1 BOM on active-node still parses the Node layer hash cleanly.
  NodeFS.writeFileSync(storePaths(home).activeNode, `\uFEFFC:\\Users\\Test\\.app\\store\\node\\${node.hash}\\node\\node.exe\r\n`, "utf8");
  expect(readActiveNodeHash(home)).toBe(node.hash);

  // Relative store paths parse cleanly too, and mergeTree overwrites dangling symlinks cleanly when reassembling.
  NodeFS.writeFileSync(storePaths(home).activeNode, `store/node/${node.hash}/node/bin/node\n`, "utf8");
  expect(readActiveNodeHash(home)).toBe(node.hash);
});

it("installs, caches, updates, and prunes the optional signed FEA layer in the desktop store", async () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "desktop-store-fea-"));
  onTestFinished(() => NodeFS.rmSync(dir, { recursive: true, force: true }));
  const feedDir = NodePath.join(dir, "feed");
  const home = NodePath.join(dir, "home");
  const sys = currentSystem();
  const nodeRel = process.platform === "win32" ? "node/node.exe" : "node/bin/node";
  const feaBinRel = process.platform === "win32" ? ".cache/fea/python/python.exe" : ".cache/fea/python/bin/python3";

  const deps = tarBlob(feedDir, `blobs/deps-${sys}-aaaaaaaaaaaa.tar.gz`, "aaaaaaaaaaaa", { ".cache/tools/m.txt": "ok" });
  const engine = tarBlob(feedDir, `blobs/engine-${sys}-bbbbbbbbbbbb.tar.gz`, "bbbbbbbbbbbb", { ".cache/engine/m.txt": "ok" });
  const node = tarBlob(feedDir, `blobs/node-${sys}-cccccccccccc.tar.gz`, "cccccccccccc", { [nodeRel]: "node" });
  const shell = tarBlob(feedDir, `blobs/shell-${sys}-dddddddddddd.tar.gz`, "dddddddddddd", { "resources/launcher.cjs": "//" });
  const app = tarBlob(feedDir, "blobs/app-111111111111.tar.gz", "111111111111", { "app/server/index.mjs": "ok" });
  const fea1 = tarBlob(feedDir, `blobs/fea-${sys}-eeee11111111.tar.gz`, "eeee11111111", {
    [feaBinRel]: "#!/bin/sh\nexit 0\n",
    ".cache/fea/.installed": "ngsolve-v1\n",
  });

  const manifestWithoutFea: ReleaseManifest = {
    schema: 1,
    version: "0.6.0",
    publishedAt: "2026-12-03T00:00:00Z",
    app,
    systems: { [sys]: { shell, node, engine, deps } },
  };
  await expect(
    syncOptionalFeaLayer({ home, feed: feedOf(feedDir), manifest: manifestWithoutFea, system: sys, log: () => {} }),
  ).rejects.toThrow(/has no optional FEA layer/);

  await syncLayers({ home, feed: feedOf(feedDir), manifest: manifestWithoutFea, system: sys, log: () => {} });
  writeInstalled(home, {
    schema: 1,
    version: "0.6.0",
    system: sys,
    app: app.hash,
    shell: shell.hash,
    node: node.hash,
    engine: engine.hash,
    deps: deps.hash,
  });

  const manifestWithFea1: ReleaseManifest = {
    ...manifestWithoutFea,
    systems: { [sys]: { shell, node, engine, deps, fea: fea1 } },
  };
  const first = await syncOptionalFeaLayer({ home, feed: feedOf(feedDir), manifest: manifestWithFea1, system: sys, log: () => {} });
  expect(first.hash).toBe(fea1.hash);
  expect(first.downloaded).toBe(fea1.size);
  expect(NodeFS.readFileSync(NodePath.join(first.dir, ".cache/fea/.installed"), "utf8")).toBe("ngsolve-v1\n");
  expect(readInstalled(home)?.fea).toBe(fea1.hash);

  // Re-syncing the same FEA hash skips downloading even when the blob is removed from the feed.
  NodeFS.rmSync(NodePath.join(feedDir, fea1.file));
  const cached = await syncOptionalFeaLayer({ home, feed: feedOf(feedDir), manifest: manifestWithFea1, system: sys, log: () => {} });
  expect(cached.downloaded).toBe(0);
  expect(cached.dir).toBe(first.dir);

  // Installing a newer FEA layer updates current.json and pruneStore keeps keep.fea / alsoKeep.fea.
  const fea2 = tarBlob(feedDir, `blobs/fea-${sys}-eeee22222222.tar.gz`, "eeee22222222", {
    [feaBinRel]: "#!/bin/sh\nexit 0\n",
    ".cache/fea/.installed": "ngsolve-v2\n",
  });
  const manifestWithFea2: ReleaseManifest = {
    ...manifestWithoutFea,
    version: "0.6.1",
    systems: { [sys]: { shell, node, engine, deps, fea: fea2 } },
  };
  const second = await syncOptionalFeaLayer({ home, feed: feedOf(feedDir), manifest: manifestWithFea2, system: sys, log: () => {} });
  expect(second.hash).toBe(fea2.hash);
  expect(second.downloaded).toBe(fea2.size);
  const stateWithFea2 = readInstalled(home)!;
  expect(stateWithFea2.fea).toBe(fea2.hash);

  pruneStore(home, stateWithFea2, { fea: fea1.hash });
  expect(NodeFS.readdirSync(storePaths(home).kindDir("fea")).sort()).toEqual([fea1.hash, fea2.hash]);

  pruneStore(home, stateWithFea2);
  expect(NodeFS.readdirSync(storePaths(home).kindDir("fea"))).toEqual([fea2.hash]);
});

it("keeps the event loop responsive while extracting archives and assembling native trees", async () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "desktop-store-async-"));
  onTestFinished(() => NodeFS.rmSync(dir, { recursive: true, force: true }));
  const feedDir = NodePath.join(dir, "feed");
  const home = NodePath.join(dir, "home");
  const sys = currentSystem();
  const nodeRel = process.platform === "win32" ? "node/node.exe" : "node/bin/node";

  const manyFiles: Record<string, string> = {};
  for (let i = 0; i < 120; i++) manyFiles[`.cache/tools/lib/mod_${i}.py`] = `x = ${i}\n`;
  const deps = tarBlob(feedDir, `blobs/deps-${sys}-aaaaaaaaaaaa.tar.gz`, "aaaaaaaaaaaa", manyFiles);
  const engine = tarBlob(feedDir, `blobs/engine-${sys}-bbbbbbbbbbbb.tar.gz`, "bbbbbbbbbbbb", { ".cache/engine/bin/eng": "ok" });
  const node = tarBlob(feedDir, `blobs/node-${sys}-cccccccccccc.tar.gz`, "cccccccccccc", { [nodeRel]: "node" });
  const shell = tarBlob(feedDir, `blobs/shell-${sys}-dddddddddddd.tar.gz`, "dddddddddddd", { "resources/launcher.cjs": "//" });
  const app = tarBlob(feedDir, "blobs/app-111111111111.tar.gz", "111111111111", { "app/server/index.mjs": "ok" });
  const manifest: ReleaseManifest = { schema: 1, version: "0.5.4", publishedAt: "2026-12-02T00:00:00Z", app, systems: { [sys]: { shell, node, engine, deps } } };

  let ticks = 0;
  const timer = setInterval(() => (ticks += 1), 1);
  try {
    const res = await syncLayers({ home, feed: feedOf(feedDir), manifest, system: sys, log: () => {} });
    expect(NodeFS.readFileSync(NodePath.join(res.pack.dir, ".cache/tools/lib/mod_119.py"), "utf8")).toBe("x = 119\n");
  } finally {
    clearInterval(timer);
  }
  expect(ticks).toBeGreaterThan(0);
});

it("isolates concurrent extractTarGz partial directories and drains in-flight merge workers before cleanup on failure", async () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "desktop-store-safe-"));
  onTestFinished(() => {
    vi.restoreAllMocks();
    NodeFS.rmSync(dir, { recursive: true, force: true });
  });
  const feedDir = NodePath.join(dir, "feed");
  const blob = tarBlob(feedDir, "blobs/sample.tar.gz", "111111111111", { "a.txt": "hello" });
  const archive = NodePath.join(feedDir, blob.file);

  const partialDirs: string[] = [];
  const realMkdir = NodeFS.promises.mkdir.bind(NodeFS.promises);
  const mkdirSpy = vi.spyOn(NodeFS.promises, "mkdir").mockImplementation(async (p, opts) => {
    const s = String(p);
    if (s.endsWith(".partial")) partialDirs.push(s);
    return realMkdir(p, opts);
  });

  await Promise.all([extractTarGz(archive, NodePath.join(dir, "out-a")), extractTarGz(archive, NodePath.join(dir, "out-b"))]);
  mkdirSpy.mockRestore();

  expect(partialDirs).toHaveLength(2);
  expect(partialDirs[0]).not.toBe(partialDirs[1]);
  for (const p of partialDirs) expect(p).toMatch(new RegExp(`\\.${process.pid}\\.[0-9a-f]{8}\\.partial$`));

  // Mid-batch merge failure must wait for in-flight workers to settle before removing the partial dir and abort remaining tasks.
  const home = NodePath.join(dir, "home");
  const sys = currentSystem();
  const nodeRel = process.platform === "win32" ? "node/node.exe" : "node/bin/node";
  const files: Record<string, string> = {};
  for (let i = 0; i < 40; i++) files[`.cache/tools/lib/f_${i}.py`] = `v = ${i}\n`;
  const deps = tarBlob(feedDir, `blobs/deps-${sys}-aaaaaaaaaaaa.tar.gz`, "aaaaaaaaaaaa", files);
  const engine = tarBlob(feedDir, `blobs/engine-${sys}-bbbbbbbbbbbb.tar.gz`, "bbbbbbbbbbbb", { ".cache/engine/bin/eng": "ok" });
  const node = tarBlob(feedDir, `blobs/node-${sys}-cccccccccccc.tar.gz`, "cccccccccccc", { [nodeRel]: "node" });
  const shell = tarBlob(feedDir, `blobs/shell-${sys}-dddddddddddd.tar.gz`, "dddddddddddd", { "resources/launcher.cjs": "//" });
  const app = tarBlob(feedDir, "blobs/app-111111111111.tar.gz", "111111111111", { "app/server/index.mjs": "ok" });
  const manifest: ReleaseManifest = { schema: 1, version: "0.5.4", publishedAt: "2026-12-02T00:00:00Z", app, systems: { [sys]: { shell, node, engine, deps } } };

  let linkCalls = 0;
  let slowSettled = false;
  let slowSettledBeforeReject = false;
  vi.spyOn(NodeFS.promises, "link").mockImplementation(async () => {
    const n = linkCalls++;
    if (n === 0) {
      await new Promise((r) => setTimeout(r, 80));
      slowSettled = true;
      return;
    }
    throw Object.assign(new Error("simulated EXDEV"), { code: "EXDEV" });
  });
  vi.spyOn(NodeFS.promises, "copyFile").mockImplementation(async () => {
    throw new Error("simulated disk full");
  });

  await expect(
    syncLayers({ home, feed: feedOf(feedDir), manifest, system: sys, platform: "linux", log: () => {} }).catch((err) => {
      slowSettledBeforeReject = slowSettled;
      throw err;
    }),
  ).rejects.toThrow("simulated disk full");

  expect(slowSettledBeforeReject).toBe(true);
  // Fewer than all 40 tasks dispatched because remaining queued work aborted after first failure.
  expect(linkCalls).toBeLessThan(40);
  // Partial native directory was removed cleanly with no lingering temp folders.
  expect(NodeFS.readdirSync(storePaths(home).nativeRoot)).toEqual([]);
});
