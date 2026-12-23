import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it, onTestFinished, vi } from "vitest";

import { brand } from "@platform/shared/built.ts";
import { feedOf } from "./feed.ts";
import { type Artifact, type ReleaseManifest, currentSystem, diffManifest, signManifestBytes } from "./manifest.ts";
import { readInstalled, writeInstalled } from "./store.ts";
import type { UpdateState } from "./protocol.ts";
import { applyShellArchive, createUpdater, isQuiet, pruneStaleShellDirs } from "./update.ts";
import { compareVersions } from "./version.ts";

const keys = vi.hoisted(() => {
  const { generateKeyPairSync } = require("node:crypto") as typeof import("node:crypto");
  return generateKeyPairSync("ed25519");
});

vi.mock("./feed.ts", async (real) => {
  const feed = await real<typeof import("./feed.ts")>();
  const pubPem = keys.publicKey.export({ type: "spki", format: "pem" }).toString();
  return { ...feed, readManifest: (at: string) => feed.readManifest(at, pubPem) };
});

function makeTar(feedDir: string, relFile: string, hash: string, files: Record<string, string>): Artifact {
  const stage = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "upd-stage-"));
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

function writeSignedManifest(feedDir: string, manifest: ReleaseManifest) {
  NodeFS.mkdirSync(feedDir, { recursive: true });
  const file = NodePath.join(feedDir, "manifest.json");
  NodeFS.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
  const privPem = keys.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  NodeFS.writeFileSync(`${file}.sig`, signManifestBytes(NodeFS.readFileSync(file), privPem));
}

function fixture(opts: { busy: () => boolean; quiet?: () => boolean; automatic?: boolean | (() => boolean); behind?: () => boolean; shellChanged?: boolean; nodeChanged?: boolean; shell?: false; now?: () => number; unanswered?: () => boolean; swap?: () => void }) {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "desktop-upd-"));
  onTestFinished(() => NodeFS.rmSync(root, { recursive: true, force: true }));
  const feedDir = NodePath.join(root, "feed");
  const home = NodePath.join(root, "home");
  const sys = currentSystem();
  const nodeRel = process.platform === "win32" ? "node/node.exe" : "node/bin/node";

  const deps = makeTar(feedDir, `blobs/deps-${sys}-aaaaaaaaaaaa.tar.gz`, "aaaaaaaaaaaa", { ".cache/ok": "deps" });
  const engine = makeTar(feedDir, `blobs/engine-${sys}-bbbbbbbbbbbb.tar.gz`, "bbbbbbbbbbbb", { ".cache/eng": "engine" });
  const node = makeTar(feedDir, `blobs/node-${sys}-cccccccccccc.tar.gz`, "cccccccccccc", { [nodeRel]: "node" });
  const app1Hash = "111111111111";
  const shell1Hash = "dddddddddddd";
  const shell2Hash = opts.shellChanged ? "eeeeeeeeeeee" : shell1Hash;
  const shell = makeTar(feedDir, `blobs/shell-${sys}-${shell2Hash}.tar.gz`, shell2Hash, { "tray-bin": "new-tray", "resources/launcher.cjs": "new-launcher" });
  const app2 = makeTar(feedDir, "blobs/app-222222222222.tar.gz", "222222222222", { "app/server/index.mjs": "v2" });

  // Seed store with installed 0.5.3 state (deps/engine/node already on disk).
  const store = NodePath.join(home, "store");
  for (const [kind, hash] of [["deps", deps.hash], ["engine", engine.hash], ["node", node.hash], ["app", app1Hash]] as const) {
    const d = NodePath.join(store, kind, hash);
    NodeFS.mkdirSync(d, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(d, ".ready"), "ok\n");
  }
  NodeFS.mkdirSync(NodePath.join(store, "node", node.hash, NodePath.dirname(nodeRel)), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(store, "node", node.hash, nodeRel), "node");
  writeInstalled(home, { schema: 1, version: "0.5.3", system: sys, app: app1Hash, shell: shell1Hash, node: node.hash, engine: engine.hash, deps: deps.hash });

  const node2 = opts.nodeChanged ? makeTar(feedDir, `blobs/node-${sys}-ffffffffffff.tar.gz`, "ffffffffffff", { [nodeRel]: "node 2" }) : node;
  const manifest: ReleaseManifest = {
    schema: 1,
    version: "0.5.4",
    publishedAt: "2026-12-02T00:00:00Z",
    app: app2,
    systems: { [sys]: { shell, node: node2, engine, deps } },
  };
  writeSignedManifest(feedDir, manifest);

  const said: UpdateState[] = [];
  const hotSwapped: string[] = [];
  let quits = 0;

  const updater = createUpdater({
    feed: feedOf(feedDir),
    home,
    system: sys,
    tray: NodePath.join(root, "nonexistent-tray"),
    currentVersion: () => readInstalled(home)?.version ?? "0.5.3",
    shellHash: () => (opts.shell === false ? undefined : shell1Hash),
    now: opts.now ?? (() => 1_000),
    automatic: () => (typeof opts.automatic === "function" ? opts.automatic() : (opts.automatic ?? false)),
    ...(opts.behind ? { behind: opts.behind } : {}),
    busy: async () => opts.busy(),
    quiet: async () => opts.quiet?.() ?? false,
    ...(opts.unanswered ? { unanswered: opts.unanswered } : {}),
    onHotSwap: async (m) => {
      hotSwapped.push(m.version);
      opts.swap?.();
    },
    quit: async () => {
      quits += 1;
    },
    changed: (state) => void said.push(state),
    log: () => {},
  });

  return { root, feedDir, home, manifest, updater, said, hotSwapped, quits: () => quits };
}

it("quiet means no turn and no input for 10 minutes", () => {
  const minutes = (n: number) => n * 60_000;
  expect(isQuiet({ turns: 0, inputAgoMs: null })).toBe(true);
  expect(isQuiet({ turns: 0, inputAgoMs: minutes(10) })).toBe(true);
  expect(isQuiet({ turns: 0, inputAgoMs: minutes(9.9) })).toBe(false);
  expect(isQuiet({ turns: 1, inputAgoMs: null })).toBe(false);
});

describe("signed-manifest updates", () => {
  it("defers installNow while a turn is running and hot-swaps once busy clears without quitting the tray", async () => {
    let busy = true;
    const h = fixture({ busy: () => busy, quiet: () => false });

    await h.updater.installNow();
    expect(h.quits()).toBe(0);
    expect(h.hotSwapped).toEqual([]);
    expect(h.said.map((s) => s.doing)).toEqual(["Checking for updates…", "Downloading 0.5.4…", undefined]);
    expect(h.said.at(-1)).toEqual({ runs: "0.5.3", automatic: false, version: "0.5.4", ready: true, waiting: true, checkedAt: 1_000 });

    // Asked again, as by another page whose button is not told yet, it goes on waiting.
    await h.updater.installNow();
    await h.updater.tick();
    expect(h.quits()).toBe(0);
    expect(h.hotSwapped).toEqual([]);
    expect(h.said.at(-1)).toMatchObject({ waiting: true });

    busy = false;
    await h.updater.tick();
    expect(h.hotSwapped).toEqual(["0.5.4"]);
    expect(h.quits()).toBe(0);
    expect(readInstalled(h.home)?.version).toBe("0.5.4");
    expect(h.said.at(-1)).toEqual({ runs: "0.5.4", automatic: false, checkedAt: 1_000 });
  });

  it("interrupts the turn and installs at once where installNow is told to stop it, restarting when shell changed", async () => {
    const h = fixture({ busy: () => true, quiet: () => false, shellChanged: true });

    await h.updater.installNow();
    expect(h.quits()).toBe(0);
    expect(h.said.at(-1)).toMatchObject({ version: "0.5.4", waiting: true });

    await h.updater.installNow(true);
    expect(h.quits()).toBe(1);
    expect(h.hotSwapped).toEqual([]);
    expect(readInstalled(h.home)?.shell).toBe("eeeeeeeeeeee");
  });

  it("with a server that does not answer, looks for the release that fixes it every 10 minutes, where one that answers looks every 4 hours, and installs it at once", async () => {
    const minutes = (n: number) => n * 60_000;
    for (const stuck of [true, false]) {
      let now = 0;
      const h = fixture({ busy: () => false, quiet: () => true, automatic: true, now: () => now, unanswered: () => stuck });
      // It runs the feed's newest: nothing to take yet.
      writeSignedManifest(h.feedDir, { ...h.manifest, version: "0.5.3", app: { ...h.manifest.app, hash: "111111111111" } });
      await h.updater.tick();
      writeSignedManifest(h.feedDir, h.manifest);
      const swapped = [];
      for (const at of [9, 10, 240]) {
        now = minutes(at);
        await h.updater.tick();
        swapped.push(h.hotSwapped.length);
      }
      expect(swapped).toEqual(stuck ? [0, 1, 1] : [0, 0, 1]);
    }
  });

  it("with Update automatically off, says an update found by its check is available, and ready only once Check for updates downloaded it", async () => {
    const h = fixture({ busy: () => false });

    await h.updater.tick();
    expect(h.said.at(-1)).toMatchObject({ version: "0.5.4", ready: false });
    expect(NodeFS.existsSync(NodePath.join(h.home, "store", "app", "222222222222"))).toBe(false);

    await h.updater.checkNow();
    expect(NodeFS.existsSync(NodePath.join(h.home, "store", "app", "222222222222", ".ready"))).toBe(true);
    expect(h.said.at(-1)).toMatchObject({ version: "0.5.4", ready: true });
  });

  it("with Update automatically off, leaves an update downloaded by Check for updates where it is, however quiet the app, until it is asked for or the switch is on", async () => {
    let automatic = false;
    const h = fixture({ busy: () => false, quiet: () => true, automatic: () => automatic });
    await h.updater.checkNow();
    await h.updater.tick();
    expect(h.hotSwapped).toEqual([]);
    expect(h.said.at(-1)).toMatchObject({ version: "0.5.4", ready: true });
    automatic = true;
    await h.updater.tick();
    expect(h.hotSwapped).toEqual(["0.5.4"]);
  });

  it("brings an app older than the shell around it up to date by itself, Update automatically off or not: installing the newer shell by hand asked for it", async () => {
    let behind = true;
    const h = fixture({ busy: () => false, quiet: () => true, automatic: false, behind: () => behind });
    await h.updater.tick();
    expect(h.hotSwapped).toEqual(["0.5.4"]);
    behind = false;
    expect(h.updater.state()).toEqual({ runs: "0.5.4", automatic: false, checkedAt: 1_000 });
  });

  it("says why a version swapped in did not start, and neither offers it over itself nor swaps it in again", async () => {
    const h = fixture({
      busy: () => false,
      quiet: () => true,
      automatic: true,
      swap: () => {
        throw new Error("the engine did not answer");
      },
    });
    await h.updater.tick();
    await h.updater.tick();
    expect(h.hotSwapped).toEqual(["0.5.4"]);
    expect(h.updater.state()).toEqual({ runs: "0.5.4", automatic: true, checkedAt: 1_000, failed: "the engine did not answer" });
  });

  it("told to stop the turn an update waits for, and that going wrong, says why rather than that it waits", async () => {
    const h = fixture({ busy: () => true });
    await h.updater.installNow();
    expect(h.updater.state()).toMatchObject({ version: "0.5.4", waiting: true });
    NodeFS.renameSync(h.feedDir, `${h.feedDir}-gone`);
    await h.updater.installNow(true);
    expect(h.updater.state()).toMatchObject({ version: "0.5.4", waiting: false, failed: expect.any(String) });
    expect(h.hotSwapped).toEqual([]);
  });

  it("looks again 5 minutes after a look the feed did not answer, as one offline at login, not in 4 hours", async () => {
    const minutes = (n: number) => n * 60_000;
    let now = 0;
    const h = fixture({ busy: () => false, now: () => now });
    NodeFS.renameSync(h.feedDir, `${h.feedDir}-gone`);
    await h.updater.tick();
    expect(h.updater.state()).toEqual({ runs: "0.5.3", automatic: false, failed: expect.any(String) });
    NodeFS.renameSync(`${h.feedDir}-gone`, h.feedDir);
    now = minutes(4);
    await h.updater.tick();
    expect(h.updater.state().version).toBeUndefined();
    now = minutes(5);
    await h.updater.tick();
    expect(h.updater.state()).toMatchObject({ version: "0.5.4", checkedAt: minutes(5) });
  });

  /** An updater on Windows whose server runs in WSL (a remote backend), on 0.0.2 there, with 0.0.3 changing only the app; the feed holds no blob, so any download of Windows's own layers throws. */
  function remote(opts: { prepare: (manifest: ReleaseManifest) => Promise<void>; busy?: () => boolean; inWsl?: () => boolean }) {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "desktop-remote-upd-"));
    onTestFinished(() => NodeFS.rmSync(root, { recursive: true, force: true }));
    const feedDir = NodePath.join(root, "feed");
    const home = NodePath.join(root, "home");
    const sys = "win32-x64" as const;
    const fakeArtifact = (file: string, hash: string): Artifact => ({ file, hash, sha256: "0".repeat(64), size: 100 });
    const shell = fakeArtifact(`blobs/shell-${sys}-dddddddddddd.tar.gz`, "dddddddddddd");
    const node = fakeArtifact(`blobs/node-${sys}-cccccccccccc.tar.gz`, "cccccccccccc");
    const missingEngine = fakeArtifact(`blobs/engine-${sys}-eeeeeeeeeeee.tar.gz`, "eeeeeeeeeeee");
    const missingDeps = fakeArtifact(`blobs/deps-${sys}-aaaaaaaaaaaa.tar.gz`, "aaaaaaaaaaaa");
    const missingApp = fakeArtifact("blobs/app-222222222222.tar.gz", "222222222222");
    const linuxSys = {
      shell: fakeArtifact("blobs/shell-linux-x64-1234567890ab.tar.gz", "1234567890ab"),
      node: fakeArtifact("blobs/node-linux-x64-1234567890ac.tar.gz", "1234567890ac"),
      engine: fakeArtifact("blobs/engine-linux-x64-1234567890ad.tar.gz", "1234567890ad"),
      deps: fakeArtifact("blobs/deps-linux-x64-1234567890ae.tar.gz", "1234567890ae"),
    };

    const manifest: ReleaseManifest = {
      schema: 1,
      version: "0.0.3",
      publishedAt: "2026-12-02T00:00:00Z",
      app: missingApp,
      systems: { [sys]: { shell, node, engine: missingEngine, deps: missingDeps }, "linux-x64": linuxSys },
    };
    writeSignedManifest(feedDir, manifest);

    let remoteState = {
      schema: 1 as const,
      version: "0.0.2",
      system: "linux-x64" as const,
      app: "111111111111",
      shell: linuxSys.shell.hash,
      node: linuxSys.node.hash,
      engine: linuxSys.engine.hash,
      deps: linuxSys.deps.hash,
    };
    const hotSwapped: string[] = [];
    let quits = 0;

    const updater = createUpdater({
      feed: feedOf(feedDir),
      home,
      system: sys,
      tray: NodePath.join(root, "nonexistent-tray"),
      currentVersion: () => remoteState.version,
      shellHash: () => shell.hash,
      now: () => 1_000,
      automatic: () => true,
      busy: async () => opts.busy?.() ?? false,
      quiet: async () => !(opts.busy?.() ?? false),
      remoteBackend: () => ((opts.inWsl?.() ?? true) ? { system: "linux-x64", installed: remoteState, prepare: opts.prepare } : undefined),
      onHotSwap: async (m) => {
        hotSwapped.push(m.version);
        remoteState = { ...remoteState, version: m.version, app: m.app.hash };
      },
      quit: async () => {
        quits += 1;
      },
      changed: () => {},
      log: () => {},
    });
    return { home, manifest, updater, hotSwapped, quits: () => quits };
  }

  it("says a remote backend's update ready only once its layers are fetched where it runs, a cut-off fetch leaving it unswitched, then hot-swaps app-only changes without downloading Windows's layers or restarting the tray", async () => {
    const fetched: string[] = [];
    let cutOff = true;
    const h = remote({
      prepare: async (m) => {
        if (cutOff) throw new Error("the download of blobs/engine-linux-x64-1234567890ad.tar.gz stopped at 3 of 400 MB");
        fetched.push(m.version);
      },
    });

    await h.updater.checkNow();
    expect(h.updater.state()).toMatchObject({ version: "0.0.3", ready: false, failed: "the download of blobs/engine-linux-x64-1234567890ad.tar.gz stopped at 3 of 400 MB" });

    cutOff = false;
    await h.updater.checkNow();
    expect(fetched).toEqual(["0.0.3"]);
    expect(h.updater.state()).toMatchObject({ version: "0.0.3", ready: true });
    expect(h.updater.state().failed).toBeUndefined();
    expect(h.hotSwapped).toEqual([]);

    await h.updater.tick();
    expect(h.hotSwapped).toEqual(["0.0.3"]);
    expect(fetched).toEqual(["0.0.3"]);
    expect(h.quits()).toBe(0);
    expect(readInstalled(h.home)).toBeUndefined();

    // Once the backend runs what the manifest lists, a check sees no pending update.
    await h.updater.checkNow();
    expect(h.updater.state()).toEqual({ runs: "0.0.3", automatic: true, checkedAt: 1_000 });
  });

  it("asks whether a turn runs once a remote backend's layers are fetched, right before the switch: one started during the download holds it, and told to stop it, it installs without fetching again", async () => {
    let turns = 0;
    let fetches = 0;
    const h = remote({
      busy: () => turns > 0,
      prepare: async () => {
        fetches += 1;
        turns = 1;
      },
    });

    await h.updater.installNow();
    expect(h.hotSwapped).toEqual([]);
    expect(h.updater.state()).toMatchObject({ version: "0.0.3", waiting: true });

    await h.updater.installNow(true);
    expect(h.hotSwapped).toEqual(["0.0.3"]);
    expect(fetches).toBe(1);
  });

  it("forgets what it found for the place before as the server moves to another, and looks again there at once", async () => {
    let inWsl = true;
    const h = remote({ inWsl: () => inWsl, busy: () => true, prepare: async () => {} });
    await h.updater.checkNow();
    expect(h.updater.state()).toMatchObject({ version: "0.0.3", ready: true });

    // Windows runs the feed's newest already.
    inWsl = false;
    const { app, systems } = h.manifest;
    const sys = systems["win32-x64"]!;
    writeInstalled(h.home, { schema: 1, version: "0.0.3", system: "win32-x64", app: app.hash, shell: sys.shell.hash, node: sys.node.hash, engine: sys.engine.hash, deps: sys.deps.hash });
    const moved = h.updater.moved();
    expect(h.updater.state().version).toBeUndefined();
    expect(h.updater.state().checkedAt).toBeUndefined();
    await moved;
    expect(h.updater.state().version).toBeUndefined();
    expect(h.updater.state().checkedAt).toBe(1_000);
  });

  it("never switches to an update where its layers were not fetched: the server moved from WSL to Windows during the download, it is fetched again there", async () => {
    let inWsl = true;
    const h = remote({ inWsl: () => inWsl, prepare: async () => void (inWsl = false) });

    await h.updater.installNow();
    expect(h.hotSwapped).toEqual([]);
    expect(readInstalled(h.home)).toBeUndefined();
    expect(h.updater.state().ready).toBe(false);

    // Windows's own layers, which this feed holds none of.
    await h.updater.tick();
    expect(h.updater.state().failed).toContain("blobs/deps-win32-x64-aaaaaaaaaaaa.tar.gz");
    expect(h.hotSwapped).toEqual([]);
  });

  it("replaces multi-file Electron shell directories atomically via applyShellArchive and removes stale files", async () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "shell-swap-"));
    onTestFinished(() => NodeFS.rmSync(dir, { recursive: true, force: true }));
    const installDir = NodePath.join(dir, "install");
    NodeFS.mkdirSync(NodePath.join(installDir, "resources", "app"), { recursive: true });
    NodeFS.mkdirSync(NodePath.join(installDir, "locales"), { recursive: true });
    const tray = NodePath.join(installDir, "appbin");
    NodeFS.writeFileSync(tray, "old-electron", { mode: 0o755 });
    NodeFS.writeFileSync(NodePath.join(installDir, "libstale.so"), "stale-lib");
    NodeFS.writeFileSync(NodePath.join(installDir, "locales", "en-US.pak"), "old-pak");
    NodeFS.writeFileSync(NodePath.join(installDir, "resources", "launcher.cjs"), "old-launcher");
    NodeFS.writeFileSync(NodePath.join(installDir, "resources", "app", "main.cjs"), "old-main");

    const art = makeTar(dir, "blobs/shell-new.tar.gz", "999999999999", {
      appbin: "new-electron",
      "libffmpeg.so": "new-ffmpeg",
      "icudtl.dat": "new-icu",
      "locales/en-US.pak": "new-pak",
      "resources/launcher.cjs": "new-launcher",
      "resources/app/main.cjs": "new-main",
    });
    await applyShellArchive(NodePath.join(dir, art.file), tray, "linux");

    expect(NodeFS.readFileSync(tray, "utf8")).toBe("new-electron");
    expect(NodeFS.readFileSync(NodePath.join(installDir, "libffmpeg.so"), "utf8")).toBe("new-ffmpeg");
    expect(NodeFS.readFileSync(NodePath.join(installDir, "icudtl.dat"), "utf8")).toBe("new-icu");
    expect(NodeFS.readFileSync(NodePath.join(installDir, "locales", "en-US.pak"), "utf8")).toBe("new-pak");
    expect(NodeFS.readFileSync(NodePath.join(installDir, "resources", "launcher.cjs"), "utf8")).toBe("new-launcher");
    expect(NodeFS.readFileSync(NodePath.join(installDir, "resources", "app", "main.cjs"), "utf8")).toBe("new-main");
    expect(NodeFS.existsSync(NodePath.join(installDir, "libstale.so"))).toBe(false);
    expect(NodeFS.existsSync(NodePath.join(installDir, ".ready"))).toBe(false);

    // Windows multi-file swap replaces DLLs, .pak, locales, and resources cleanly too.
    const winDir = NodePath.join(dir, "win-install");
    NodeFS.mkdirSync(NodePath.join(winDir, "resources"), { recursive: true });
    const winExe = NodePath.join(winDir, "App.exe");
    NodeFS.writeFileSync(winExe, "old-exe");
    NodeFS.writeFileSync(NodePath.join(winDir, "old.dll"), "stale-dll");
    NodeFS.writeFileSync(NodePath.join(winDir, "resources", "launcher.cjs"), "old-launcher");
    const winArt = makeTar(dir, "blobs/shell-win.tar.gz", "888888888888", {
      "App.exe": "new-exe",
      "ffmpeg.dll": "new-dll",
      "locales/en-US.pak": "win-pak",
      "resources/app/main.cjs": "win-main",
      "resources/launcher.cjs": "win-launcher",
    });
    await applyShellArchive(NodePath.join(dir, winArt.file), winExe, "win32");
    expect(NodeFS.readFileSync(winExe, "utf8")).toBe("new-exe");
    expect(NodeFS.readFileSync(NodePath.join(winDir, "ffmpeg.dll"), "utf8")).toBe("new-dll");
    expect(NodeFS.readFileSync(NodePath.join(winDir, "resources", "app", "main.cjs"), "utf8")).toBe("win-main");
    expect(NodeFS.existsSync(NodePath.join(winDir, "old.dll"))).toBe(false);
  });

  it.skipIf(process.platform === "win32")("preserves Electron framework symlinks when applyShellArchive swaps a macOS .app bundle", async () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "shell-mac-swap-"));
    onTestFinished(() => NodeFS.rmSync(dir, { recursive: true, force: true }));
    const oldBundle = NodePath.join(dir, "Demo.app");
    const oldExe = NodePath.join(oldBundle, "Contents", "MacOS", "Demo");
    NodeFS.mkdirSync(NodePath.dirname(oldExe), { recursive: true });
    NodeFS.writeFileSync(oldExe, "old-mac-exe", { mode: 0o755 });

    const stage = NodePath.join(dir, "new-stage");
    const fwVersions = NodePath.join(stage, "Demo.app", "Contents", "Frameworks", "Electron Framework.framework", "Versions");
    NodeFS.mkdirSync(NodePath.join(fwVersions, "A"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(fwVersions, "A", "Electron Framework"), "fw-v2");
    NodeFS.symlinkSync("A", NodePath.join(fwVersions, "Current"));
    NodeFS.mkdirSync(NodePath.join(stage, "Demo.app", "Contents", "MacOS"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(stage, "Demo.app", "Contents", "MacOS", "Demo"), "new-mac-exe", { mode: 0o755 });
    const archive = NodePath.join(dir, "mac-shell.tar.gz");
    const tar = NodeChildProcess.spawnSync("tar", ["-czf", archive, "-C", stage, "."], { encoding: "utf8" });
    expect(tar.status, tar.stderr).toBe(0);

    await applyShellArchive(archive, oldExe, "darwin");
    expect(NodeFS.readFileSync(oldExe, "utf8")).toBe("new-mac-exe");
    const currentLink = NodePath.join(oldBundle, "Contents", "Frameworks", "Electron Framework.framework", "Versions", "Current");
    expect(NodeFS.lstatSync(currentLink).isSymbolicLink()).toBe(true);
    expect(NodeFS.readlinkSync(currentLink)).toBe("A");
  });

  it.skipIf(process.platform === "win32")("relaunch helper waits for quit and old tray PID, launches visibly on installNow and with --login on silent background tick", async () => {
    const runCase = async (mode: "manual" | "silent") => {
      const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), `desktop-relaunch-${mode}-`));
      onTestFinished(() => NodeFS.rmSync(root, { recursive: true, force: true }));
      const feedDir = NodePath.join(root, "feed");
      const home = NodePath.join(root, "home");
      const sys = currentSystem();
      // Space in install directory proves relaunch does not break on path quoting.
      const installDir = NodePath.join(root, "install dir");
      NodeFS.mkdirSync(NodePath.join(installDir, "resources"), { recursive: true });
      const tray = NodePath.join(installDir, "tray-bin");
      const marker = NodePath.join(root, "relaunched.txt");
      NodeFS.writeFileSync(tray, "#!/bin/sh\necho old\n", { mode: 0o755 });
      NodeFS.writeFileSync(NodePath.join(installDir, "resources", "launcher.cjs"), "old-launcher");

      const nodeRel = "node/bin/node";
      const deps = makeTar(feedDir, `blobs/deps-${sys}-aaaaaaaaaaaa.tar.gz`, "aaaaaaaaaaaa", { ".cache/ok": "deps" });
      const engine = makeTar(feedDir, `blobs/engine-${sys}-bbbbbbbbbbbb.tar.gz`, "bbbbbbbbbbbb", { ".cache/eng": "engine" });
      const node = makeTar(feedDir, `blobs/node-${sys}-cccccccccccc.tar.gz`, "cccccccccccc", { [nodeRel]: "node" });
      const app = makeTar(feedDir, "blobs/app-111111111111.tar.gz", "111111111111", { "app/server/index.mjs": "v1" });
      const newTrayScript = `#!/bin/sh\nprintf 'ran|%s\\n' "$*" > "${marker}"\n`;
      const shell = makeTar(feedDir, `blobs/shell-${sys}-eeeeeeeeeeee.tar.gz`, "eeeeeeeeeeee", {
        "tray-bin": newTrayScript,
        "resources/launcher.cjs": "new-launcher",
      });

      const store = NodePath.join(home, "store");
      for (const [kind, hash] of [["deps", deps.hash], ["engine", engine.hash], ["node", node.hash], ["app", app.hash]] as const) {
        const d = NodePath.join(store, kind, hash);
        NodeFS.mkdirSync(d, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(d, ".ready"), "ok\n");
      }
      NodeFS.mkdirSync(NodePath.join(store, "node", node.hash, "node", "bin"), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(store, "node", node.hash, nodeRel), "node");
      NodeFS.mkdirSync(NodePath.join(store, "app", app.hash, "app", "server"), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(store, "app", app.hash, "app", "server", "index.mjs"), "v1");
      writeInstalled(home, { schema: 1, version: "0.5.3", system: sys, app: app.hash, shell: "dddddddddddd", node: node.hash, engine: engine.hash, deps: deps.hash });
      writeSignedManifest(feedDir, {
        schema: 1,
        version: "0.5.4",
        publishedAt: "2026-12-03T00:00:00Z",
        app,
        systems: { [sys]: { shell, node, engine, deps } },
      });

      // Stand-in for the running old tray process: stays alive until quit finishes.
      const oldTray = NodeChildProcess.spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
      onTestFinished(() => void oldTray.kill("SIGKILL"));

      const said: UpdateState[] = [];
      let relaunchAt = 0;
      const updater = createUpdater({
        feed: feedOf(feedDir),
        home,
        system: sys,
        platform: "linux",
        tray,
        waitPids: [oldTray.pid!],
        currentVersion: () => "0.5.3",
        shellHash: () => "dddddddddddd",
        now: () => 1_000,
        automatic: () => mode === "silent",
        quiet: async () => mode === "silent",
        quit: async (beforeExit) => {
          // Simulate a slow stop; beforeExit must not run until shutdown finishes.
          await new Promise((r) => setTimeout(r, 250));
          expect(NodeFS.existsSync(marker)).toBe(false);
          relaunchAt = Date.now();
          beforeExit?.();
          // Keep the old tray alive briefly after spawning the helper to prove it waits for waitPids.
          await new Promise((r) => setTimeout(r, 300));
          expect(NodeFS.existsSync(marker)).toBe(false);
          oldTray.kill("SIGTERM");
        },
        changed: (state) => void said.push(state),
        log: () => {},
      });

      if (mode === "manual") await updater.installNow();
      else await updater.tick();
      expect(updater.state().failed).toBeUndefined();
      expect(relaunchAt).toBeGreaterThan(0);
      expect(said.some((s) => s.doing?.includes("Restarting"))).toBe(true);
      await expect.poll(() => (NodeFS.existsSync(marker) ? NodeFS.readFileSync(marker, "utf8").trim() : ""), { timeout: 10_000 }).toBe(mode === "silent" ? "ran|--login" : "ran|");
    };
    await runCase("manual");
    await runCase("silent");
  });

  it("defers store pruning on restart-updates until quit's beforeExit hook runs (after the server has stopped)", async () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "desktop-prune-order-"));
    onTestFinished(() => NodeFS.rmSync(root, { recursive: true, force: true }));
    const feedDir = NodePath.join(root, "feed");
    const home = NodePath.join(root, "home");
    const sys = currentSystem();
    const nodeRel = process.platform === "win32" ? "node/node.exe" : "node/bin/node";

    const deps1 = "aaaaaaaaaaaa";
    const engine1 = "bbbbbbbbbbbb";
    const node1 = "cccccccccccc";
    const app1 = "111111111111";
    const deps2 = makeTar(feedDir, `blobs/deps-${sys}-a2a2a2a2a2a2.tar.gz`, "a2a2a2a2a2a2", { ".cache/ok": "deps-v2" });
    const engine2 = makeTar(feedDir, `blobs/engine-${sys}-b2b2b2b2b2b2.tar.gz`, "b2b2b2b2b2b2", { ".cache/eng": "engine-v2" });
    const node2 = makeTar(feedDir, `blobs/node-${sys}-c2c2c2c2c2c2.tar.gz`, "c2c2c2c2c2c2", { [nodeRel]: "node-v2" });
    const app2 = makeTar(feedDir, "blobs/app-222222222222.tar.gz", "222222222222", { "app/server/index.mjs": "v2" });
    const shell2 = makeTar(feedDir, `blobs/shell-${sys}-eeeeeeeeeeee.tar.gz`, "eeeeeeeeeeee", { "tray-bin": "new-tray", "resources/launcher.cjs": "new-launcher" });

    const store = NodePath.join(home, "store");
    for (const [kind, hash] of [["deps", deps1], ["engine", engine1], ["node", node1], ["app", app1]] as const) {
      const d = NodePath.join(store, kind, hash);
      NodeFS.mkdirSync(d, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(d, ".ready"), "ok\n");
    }
    const oldNative = NodePath.join(store, "native", `${engine1}-${deps1}`);
    NodeFS.mkdirSync(oldNative, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(oldNative, ".ready"), "ok\n");
    NodeFS.mkdirSync(NodePath.join(store, "node", node1, NodePath.dirname(nodeRel)), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(store, "node", node1, nodeRel), "node-v1");
    writeInstalled(home, { schema: 1, version: "0.5.3", system: sys, app: app1, shell: "dddddddddddd", node: node1, engine: engine1, deps: deps1 });

    writeSignedManifest(feedDir, {
      schema: 1,
      version: "0.5.4",
      publishedAt: "2026-12-03T00:00:00Z",
      app: app2,
      systems: { [sys]: { shell: shell2, node: node2, engine: engine2, deps: deps2 } },
    });

    let oldNativePresentAtQuitStart = false;
    let oldNativePresentAfterBeforeExit = true;
    const updater = createUpdater({
      feed: feedOf(feedDir),
      home,
      system: sys,
      tray: NodePath.join(root, "nonexistent-tray"),
      currentVersion: () => "0.5.3",
      shellHash: () => "dddddddddddd",
      now: () => 1_000,
      automatic: () => false,
      quiet: async () => false,
      quit: async (beforeExit) => {
        // Server is still stopping here: old native root must still be untouched until beforeExit runs.
        oldNativePresentAtQuitStart = NodeFS.existsSync(oldNative);
        beforeExit?.();
        oldNativePresentAfterBeforeExit = NodeFS.existsSync(oldNative);
      },
      changed: () => {},
      log: () => {},
    });

    await updater.installNow();
    expect(oldNativePresentAtQuitStart).toBe(true);
    expect(oldNativePresentAfterBeforeExit).toBe(false);
    // Executing Node stays until the next boot reclaims it; superseded app/engine/deps are pruned.
    expect(NodeFS.readdirSync(NodePath.join(store, "node")).sort()).toEqual([node2.hash, node1].sort());
    expect(NodeFS.readdirSync(NodePath.join(store, "app"))).toEqual([app2.hash]);
  });

  it("prefers the running shellHash and active-node over stale current.json so manual reinstalls hot-swap instead of restarting again", async () => {
    const h = fixture({ busy: () => false, quiet: () => true, automatic: true, shellChanged: false });
    // Simulate current.json left behind from an older shell hash while the running shell binary is already on the manifest's hash.
    const installed = readInstalled(h.home)!;
    writeInstalled(h.home, { ...installed, shell: "000000000000" });

    await h.updater.tick();
    expect(h.hotSwapped).toEqual(["0.5.4"]);
    expect(h.quits()).toBe(0);
    expect(readInstalled(h.home)?.shell).toBe(h.manifest.systems[currentSystem()]!.shell.hash);
  });

  it("with no shell around it, takes a release's server and its Node in place, and neither downloads its shell nor restarts for it, then or again", async () => {
    const h = fixture({ busy: () => false, quiet: () => true, automatic: true, shell: false, shellChanged: true, nodeChanged: true });
    NodeFS.rmSync(NodePath.join(h.feedDir, h.manifest.systems[currentSystem()]!.shell.file));
    await h.updater.tick();
    expect(h.updater.state()).toEqual({ runs: "0.5.4", automatic: true, checkedAt: 1_000 });
    expect(h.hotSwapped).toEqual(["0.5.4"]);
    expect(h.quits()).toBe(0);
    expect(readInstalled(h.home)?.node).toBe("ffffffffffff");
    expect(NodeFS.readdirSync(NodePath.join(h.home, "store", "node"))).toEqual(["ffffffffffff"]);
    await h.updater.checkNow();
    expect(h.updater.state().version).toBeUndefined();
  });

  it("invalidates a cached ready offer when engine or deps hash changes under the same version", async () => {
    const h = fixture({ busy: () => false, quiet: () => false, automatic: false });
    await h.updater.checkNow();
    expect(h.updater.state()).toMatchObject({ version: "0.5.4", ready: true });

    const sys = currentSystem();
    const newEngine = makeTar(h.feedDir, `blobs/engine-${sys}-999999999999.tar.gz`, "999999999999", { ".cache/eng": "engine-v2" });
    writeSignedManifest(h.feedDir, {
      ...h.manifest,
      systems: { [sys]: { ...h.manifest.systems[sys]!, engine: newEngine } },
    });

    await h.updater.installNow();
    expect(h.hotSwapped).toEqual(["0.5.4"]);
    expect(readInstalled(h.home)?.engine).toBe("999999999999");
    expect(NodeFS.existsSync(NodePath.join(h.home, "store", "engine", "999999999999", ".ready"))).toBe(true);
  });

  it("orders semver prereleases and numeric identifiers per SemVer 2.0.0", () => {
    expect(compareVersions("0.2.0-rc.1", "0.2.0")).toBeLessThan(0);
    expect(compareVersions("0.2.0", "0.2.0-rc.1")).toBeGreaterThan(0);
    expect(compareVersions("0.2.0-alpha.2", "0.2.0-alpha.10")).toBeLessThan(0);
    expect(compareVersions("0.2.0-alpha.10", "0.2.0-alpha.2")).toBeGreaterThan(0);
    expect(compareVersions("0.2.0-1", "0.2.0-alpha")).toBeLessThan(0);
    expect(compareVersions("0.2.0-alpha", "0.2.0-alpha.1")).toBeLessThan(0);
    expect(compareVersions("0.2.0-alpha.1", "0.2.0-beta")).toBeLessThan(0);
    expect(compareVersions("0.2.0+build.1", "0.2.0+build.2")).toBe(0);
    expect(compareVersions("0.10.0", "0.2.0")).toBeGreaterThan(0);
  });

  it("refuses to downgrade to an older signed manifest by default, and allows rollback when <ID>_ALLOW_DOWNGRADE=1", async () => {
    const h = fixture({ busy: () => false, quiet: () => true, automatic: true, shellChanged: false });
    const sys = currentSystem();
    const olderManifest: ReleaseManifest = { ...h.manifest, version: "0.5.2" };
    const installed = readInstalled(h.home)!;

    expect(diffManifest(installed, olderManifest, sys)).toEqual({
      needsUpdate: false,
      appChanged: false,
      shellChanged: false,
      nodeChanged: false,
      engineChanged: false,
      depsChanged: false,
      requiresRestart: false,
    });

    // Updating from a prerelease to its final release is an upgrade, never a downgrade.
    const prereleaseInstalled = { ...installed, version: "0.5.4-rc.1" };
    expect(diffManifest(prereleaseInstalled, h.manifest, sys).needsUpdate).toBe(true);

    writeSignedManifest(h.feedDir, olderManifest);
    await h.updater.tick();
    expect(h.hotSwapped).toEqual([]);
    expect(h.quits()).toBe(0);
    expect(h.updater.state().version).toBeUndefined();
    expect(readInstalled(h.home)?.version).toBe("0.5.3");

    // Explicit rollback escape hatch permits downgrading to the signed older manifest.
    const envKey = `${brand().id.toUpperCase()}_ALLOW_DOWNGRADE`;
    const prev = process.env[envKey];
    process.env[envKey] = "1";
    onTestFinished(() => {
      if (prev === undefined) delete process.env[envKey];
      else process.env[envKey] = prev;
    });

    await h.updater.installNow();
    expect(h.hotSwapped).toEqual(["0.5.2"]);
    expect(readInstalled(h.home)?.version).toBe("0.5.2");
  });

  it("backs off automatic shell retries across restarts when a shell swap does not stick, while allowing newer hashes and manual installNow", async () => {
    const minutes = (n: number) => n * 60_000;
    let now = 1_000;
    const h = fixture({ busy: () => false, quiet: () => true, automatic: true, shellChanged: true, now: () => now });
    const sys = currentSystem();

    // First automatic tick downloads the new shell and attempts a restart-update.
    await h.updater.tick();
    expect(h.quits()).toBe(1);

    // Simulate the old shell relaunching immediately because the OS swap failed: same shellHash, fresh updater instance.
    let secondQuits = 0;
    const makeNext = () =>
      createUpdater({
        feed: feedOf(h.feedDir),
        home: h.home,
        system: sys,
        tray: NodePath.join(h.root, "nonexistent-tray"),
        currentVersion: () => "0.5.3",
        shellHash: () => "dddddddddddd",
        now: () => now,
        automatic: () => true,
        quiet: async () => true,
        quit: async () => {
          secondQuits += 1;
        },
        changed: () => {},
        log: () => {},
      });

    const restarted = makeNext();
    now += 30_000;
    await restarted.tick();
    expect(secondQuits).toBe(0);
    // Repeated 1-minute ticks during the 15-minute backoff must not restart-loop.
    now += minutes(5);
    await restarted.tick();
    expect(secondQuits).toBe(0);

    // Manual Install update bypasses the backoff immediately.
    await restarted.installNow();
    expect(secondQuits).toBe(1);

    // A brand-new shell hash in the feed is not held back by the earlier hash's backoff.
    const shell3 = makeTar(h.feedDir, `blobs/shell-${sys}-ffffffffffff.tar.gz`, "ffffffffffff", {
      "tray-bin": "v3-tray",
      "resources/launcher.cjs": "v3-launcher",
    });
    writeSignedManifest(h.feedDir, {
      ...h.manifest,
      version: "0.5.5",
      systems: { [sys]: { ...h.manifest.systems[sys]!, shell: shell3 } },
    });
    const afterNewRelease = makeNext();
    now += 30_000;
    await afterNewRelease.tick();
    expect(secondQuits).toBe(2);
  });

  it("backs off automatic retries after a background download error instead of hammering the feed every minute", async () => {
    const minutes = (n: number) => n * 60_000;
    let now = 1_000;
    const h = fixture({ busy: () => false, quiet: () => true, automatic: true, now: () => now });
    // Remove the app blob so downloading fails.
    NodeFS.rmSync(NodePath.join(h.feedDir, h.manifest.app.file));
    const logs: string[] = [];
    const updater = createUpdater({
      feed: feedOf(h.feedDir),
      home: h.home,
      system: currentSystem(),
      tray: NodePath.join(h.root, "nonexistent-tray"),
      currentVersion: () => "0.5.3",
      shellHash: () => "dddddddddddd",
      now: () => now,
      automatic: () => true,
      quiet: async () => true,
      quit: async () => {},
      changed: () => {},
      log: (line) => void logs.push(line),
    });

    await updater.tick();
    expect(logs.filter((l) => l.startsWith("update: ")).length).toBe(1);

    // 1 minute later (still inside 5-minute error backoff): must not retry.
    now += minutes(1);
    await updater.tick();
    expect(logs.filter((l) => l.startsWith("update: ")).length).toBe(1);

    // Past 5-minute backoff: retries once, then backs off 15 minutes.
    now += minutes(5);
    await updater.tick();
    expect(logs.filter((l) => l.startsWith("update: ")).length).toBe(2);

    now += minutes(10);
    await updater.tick();
    expect(logs.filter((l) => l.startsWith("update: ")).length).toBe(2);
  });

  it.skipIf(process.platform === "win32")("deferred Windows-style relaunch swaps installDir cleanly even when spawned from inside installDir and leaves no .shell-pending-* behind", async () => {
    const root = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "desktop-win-swap-")));
    onTestFinished(() => NodeFS.rmSync(root, { recursive: true, force: true }));
    const feedDir = NodePath.join(root, "feed");
    const home = NodePath.join(root, "home");
    const sys = currentSystem();
    const installDir = NodePath.join(root, "app-install");
    NodeFS.mkdirSync(NodePath.join(installDir, "resources"), { recursive: true });
    const tray = NodePath.join(installDir, "tray-bin");
    const marker = NodePath.join(root, "swapped.txt");
    NodeFS.writeFileSync(tray, "#!/bin/sh\necho old\n", { mode: 0o755 });
    NodeFS.writeFileSync(NodePath.join(installDir, "resources", "launcher.cjs"), "old");

    const deps = makeTar(feedDir, `blobs/deps-${sys}-aaaaaaaaaaaa.tar.gz`, "aaaaaaaaaaaa", { ".cache/ok": "deps" });
    const engine = makeTar(feedDir, `blobs/engine-${sys}-bbbbbbbbbbbb.tar.gz`, "bbbbbbbbbbbb", { ".cache/eng": "engine" });
    const node = makeTar(feedDir, `blobs/node-${sys}-cccccccccccc.tar.gz`, "cccccccccccc", { "node/node.exe": "node" });
    const app = makeTar(feedDir, "blobs/app-111111111111.tar.gz", "111111111111", { "app/server/index.mjs": "v1" });
    const newTrayScript = `#!/bin/sh\nprintf 'cwd=%s\\n' "$(pwd)" > "${marker}"\n`;
    const shell = makeTar(feedDir, `blobs/shell-${sys}-eeeeeeeeeeee.tar.gz`, "eeeeeeeeeeee", {
      "tray-bin": newTrayScript,
      "resources/launcher.cjs": "new-launcher",
    });

    const store = NodePath.join(home, "store");
    for (const [kind, hash] of [["deps", deps.hash], ["engine", engine.hash], ["node", node.hash], ["app", app.hash]] as const) {
      const d = NodePath.join(store, kind, hash);
      NodeFS.mkdirSync(d, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(d, ".ready"), "ok\n");
    }
    NodeFS.mkdirSync(NodePath.join(store, "node", node.hash, "node"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(store, "node", node.hash, "node", "node.exe"), "node");
    NodeFS.mkdirSync(NodePath.join(store, "app", app.hash, "app", "server"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(store, "app", app.hash, "app", "server", "index.mjs"), "v1");
    writeInstalled(home, { schema: 1, version: "0.5.3", system: sys, app: app.hash, shell: "dddddddddddd", node: node.hash, engine: engine.hash, deps: deps.hash }, "win32");
    writeSignedManifest(feedDir, {
      schema: 1,
      version: "0.5.4",
      publishedAt: "2026-12-03T00:00:00Z",
      app,
      systems: { [sys]: { shell, node, engine, deps } },
    });

    const logFile = NodePath.join(root, "relaunch.log");
    const updater = createUpdater({
      feed: feedOf(feedDir),
      home,
      system: sys,
      platform: "win32",
      tray,
      waitPids: [],
      logFile,
      currentVersion: () => "0.5.3",
      shellHash: () => "dddddddddddd",
      now: () => 1_000,
      automatic: () => true,
      quiet: async () => true,
      quit: async (beforeExit) => {
        // Ensure staged executable is runnable on POSIX when testing the win32 deferred-swap path.
        const staged = NodeFS.readdirSync(root).find((e) => e.startsWith(".shell-pending-"));
        if (staged) NodeFS.chmodSync(NodePath.join(root, staged, "tray-bin"), 0o755);
        beforeExit?.();
      },
      changed: () => {},
      log: () => {},
    });

    await updater.tick();
    expect(updater.state().failed).toBeUndefined();
    await expect.poll(() => (NodeFS.existsSync(marker) ? NodeFS.readFileSync(marker, "utf8").trim() : ""), { timeout: 10_000 }).toBe(`cwd=${root}`);
    expect(NodeFS.readFileSync(NodePath.join(installDir, "resources", "launcher.cjs"), "utf8")).toBe("new-launcher");
    expect(NodeFS.readdirSync(root).filter((e) => e.startsWith(".shell-pending-"))).toEqual([]);
    expect(NodeFS.existsSync(logFile)).toBe(false);
  });

  it("pruneStaleShellDirs removes dead-PID staged shell folders and .old leftovers while keeping live-PID and unrelated folders", () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "desktop-prune-shell-"));
    onTestFinished(() => NodeFS.rmSync(root, { recursive: true, force: true }));
    const installDir = NodePath.join(root, "app-install");
    NodeFS.mkdirSync(NodePath.join(installDir, "resources"), { recursive: true });
    const tray = NodePath.join(installDir, "App.exe");
    NodeFS.writeFileSync(tray, "exe");
    NodeFS.writeFileSync(NodePath.join(installDir, "App.exe.old"), "old-exe");
    NodeFS.writeFileSync(NodePath.join(installDir, "resources", "extra.old"), "old-res");
    NodeFS.mkdirSync(`${installDir}.old`, { recursive: true });

    // Stale dead-PID staged shell (high unlikely PID) -> removed.
    const deadPending = NodePath.join(root, ".shell-pending-999999");
    NodeFS.mkdirSync(NodePath.join(deadPending, "resources"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(deadPending, "resources", "shell.json"), "{}");

    // Alive current-PID staged shell -> kept.
    const livePending = NodePath.join(root, `.shell-pending-${process.pid}`);
    NodeFS.mkdirSync(NodePath.join(livePending, "resources"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(livePending, "resources", "shell.json"), "{}");

    // Unrelated directory sharing the naming pattern without shell files -> kept.
    const unrelated = NodePath.join(root, ".shell-pending-999998");
    NodeFS.mkdirSync(unrelated, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(unrelated, "other.txt"), "keep");

    pruneStaleShellDirs(tray, "win32");

    expect(NodeFS.existsSync(deadPending)).toBe(false);
    expect(NodeFS.existsSync(`${installDir}.old`)).toBe(false);
    expect(NodeFS.existsSync(NodePath.join(installDir, "App.exe.old"))).toBe(false);
    expect(NodeFS.existsSync(NodePath.join(installDir, "resources", "extra.old"))).toBe(false);
    expect(NodeFS.existsSync(livePending)).toBe(true);
    expect(NodeFS.existsSync(unrelated)).toBe(true);
  });
});
