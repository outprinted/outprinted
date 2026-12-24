import { execFile, spawnSync } from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import type { AddressInfo } from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";

import { writeInstallers } from "./installers.ts";
import { packTarGz } from "./layers.ts";
import { uninstallValues } from "./login.ts";
import { currentSystem, signManifestBytes, type System } from "./manifest.ts";

/** PowerShell, which runs install.ps1 on Linux and macOS too, where it is installed. */
const PWSH = spawnSync("sh", ["-c", "command -v pwsh"], { encoding: "utf8" }).stdout?.trim();
/** GitHub's machines have it, so there its tests run, or fail for want of it. */
const NO_PWSH = process.platform === "win32" || (!PWSH && !process.env.CI);

describe("desktop installers", () => {
  const sample = { id: "demoapp", name: "DemoApp", baseUrl: "https://downloads.demoapp.example" };

  const scratch = () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "installers-"));
    onTestFinished(() => NodeFS.rmSync(dir, { recursive: true, force: true }));
    return dir;
  };

  /** The installers as a release writes them for the sample app (publish.ts), in `dir`. */
  const written = (extra: Partial<Parameters<typeof writeInstallers>[1]> = {}, dir = scratch()) => {
    const { sh, ps1 } = writeInstallers(dir, { ...sample, ...extra });
    return { sh: NodeFS.readFileSync(sh, "utf8"), ps1: NodeFS.readFileSync(ps1, "utf8") };
  };

  /** A program that runs the tests' own Node, so what the installers verify by it is verified. */
  const NODE = `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} "$@"\n`;
  /** The app's program, which writes a line of how it was started in the file `STARTED` names. */
  const APP = '#!/bin/sh\necho "${ELECTRON_RUN_AS_NODE:+as Node: }${*:-started}" >> "$STARTED"\n';

  /**
   * A release of the sample app in `dir`, laid out as the site serves it and signed by a key of its own: its Node and
   * its desktop shell are of these files, by path, and what is not given is named in the manifest and not there.
   */
  const release = (dir: string, { system = currentSystem(), node, shell }: { system?: System; node: Record<string, string>; shell?: Record<string, string> }) => {
    const { publicKey, privateKey } = NodeCrypto.generateKeyPairSync("ed25519");
    const feed = NodePath.join(dir, "app");
    const pack = (layer: string, hash: string, files: Record<string, string>) => {
      const from = NodePath.join(dir, "files", layer);
      for (const [path, text] of Object.entries(files)) {
        NodeFS.mkdirSync(NodePath.dirname(NodePath.join(from, path)), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(from, path), text, { mode: 0o755 });
      }
      return packTarGz(from, feed, `${layer}-${system}`, hash);
    };
    const absent = (layer: string, hash: string) => ({ file: `blobs/${layer}-${hash}-1.tar.gz`, hash, sha256: "0".repeat(64), size: 1 });
    const packed = pack("node", "4fbc70540ed2", node);
    const manifest = Buffer.from(
      JSON.stringify(
        {
          schema: 1,
          version: "2026.12.1",
          publishedAt: "2026-12-22T00:00:00Z",
          app: absent("app", "aaaaaaaaaaaa"),
          systems: {
            [system]: {
              shell: shell ? pack("shell", "8f9faa63e938", shell) : absent(`shell-${system}`, "8f9faa63e938"),
              node: packed,
              engine: absent(`engine-${system}`, "bbbbbbbbbbbb"),
              deps: absent(`deps-${system}`, "cccccccccccc"),
            },
          },
        },
        null,
        2,
      ),
    );
    NodeFS.writeFileSync(NodePath.join(feed, "manifest.json"), manifest);
    const signed = (signature: string) => NodeFS.writeFileSync(NodePath.join(feed, "manifest.json.sig"), `${signature}\n`);
    const sign = () => signed(signManifestBytes(manifest, privateKey.export({ type: "pkcs8", format: "pem" }) as string));
    sign();
    return {
      publicKeyPem: publicKey.export({ type: "spki", format: "pem" }) as string,
      pinnedNodes: { [system]: packed },
      node: packed,
      nodeArchive: NodePath.join(feed, packed.file),
      sign,
      forge: () => signed(Buffer.alloc(64, 7).toString("base64")),
    };
  };

  const linesOf = (file: string) => (NodeFS.existsSync(file) ? NodeFS.readFileSync(file, "utf8").trimEnd().split("\n") : []);

  it.skipIf(process.platform === "win32")("writes an install.sh that POSIX sh parses whole, the other systems' part of it too", () => {
    const check = spawnSync("sh", ["-n"], { input: written().sh, encoding: "utf8" });
    expect(check.status, check.stderr).toBe(0);
  });

  it.skipIf(process.platform !== "linux")("installs the app on Linux and starts it, and over one that is there, which it asks to quit, leaving nothing of it but its cached layers", async () => {
    const dir = scratch();
    const { publicKeyPem } = release(dir, { node: { "node/bin/node": NODE }, shell: { demoapp: APP, "resources/launcher.cjs": "" } });
    const { sh } = written({ publicKeyPem, baseUrl: `file://${dir}` });
    const home = NodePath.join(dir, "a home");
    const started = NodePath.join(dir, "started");
    NodeFS.mkdirSync(home);
    const install = () => spawnSync("sh", [], { input: sh, encoding: "utf8", env: { ...process.env, HOME: home, XDG_DATA_HOME: undefined, STARTED: started } });
    const share = NodePath.join(home, ".local", "share");
    const installed = NodePath.join(share, "demoapp");

    const first = install();
    expect(first.status, first.stderr).toBe(0);
    await expect.poll(() => linesOf(started)).toEqual(["started"]);
    expect(NodeFS.realpathSync(NodePath.join(home, ".local", "bin", "demoapp"))).toBe(NodeFS.realpathSync(NodePath.join(installed, "demoapp")));

    const store = NodePath.join(home, ".demoapp", "store");
    NodeFS.writeFileSync(NodePath.join(installed, "of the last release"), "");
    NodeFS.writeFileSync(NodePath.join(store, "current.json"), "{}");
    const second = install();
    expect(second.status, second.stderr).toBe(0);
    await expect.poll(() => linesOf(started)).toEqual(["started", `as Node: ${installed}/resources/launcher.cjs --quit`, "started"]);
    expect(NodeFS.readdirSync(share)).toEqual(["demoapp"]);
    expect(NodeFS.readdirSync(installed).sort()).toEqual(["demoapp", "resources"]);
    expect(NodeFS.readdirSync(store).sort()).toEqual(["active-node", "node"]);
  });

  it.skipIf(process.platform === "win32")("rejects Linux distros older than glibc 2.38 or musl early before invoking curl", () => {
    const { sh } = written();
    const runWithLdd = (lddOutput: string, exitCode = 0) => {
      const dir = scratch();
      const bin = NodePath.join(dir, "bin");
      NodeFS.mkdirSync(bin);
      const curlCalled = NodePath.join(dir, "curl-called");
      NodeFS.writeFileSync(NodePath.join(bin, "uname"), '#!/bin/sh\nif [ "$1" = "-s" ]; then echo Linux; else echo x86_64; fi\n', { mode: 0o755 });
      NodeFS.writeFileSync(NodePath.join(bin, "ldd"), `#!/bin/sh\nprintf '%s\\n' ${JSON.stringify(lddOutput)}\nexit ${exitCode}\n`, { mode: 0o755 });
      NodeFS.writeFileSync(NodePath.join(bin, "curl"), `#!/bin/sh\necho reached > "${curlCalled}"\nexit 99\n`, { mode: 0o755 });
      const res = spawnSync("sh", [], { input: sh, encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
      return { status: res.status, stderr: res.stderr, curlCalled: NodeFS.existsSync(curlCalled) };
    };

    const ubuntu22 = runWithLdd("ldd (Ubuntu GLIBC 2.35-0ubuntu3.8) 2.35");
    expect(ubuntu22.status).toBe(1);
    expect(ubuntu22.stderr).toContain("requires glibc 2.38 or newer");
    expect(ubuntu22.stderr).toContain("2.35");
    expect(ubuntu22.curlCalled).toBe(false);

    const debian12 = runWithLdd("ldd (Debian GLIBC 2.36-9+deb12u7) 2.36");
    expect(debian12.status).toBe(1);
    expect(debian12.stderr).toContain("requires glibc 2.38 or newer");
    expect(debian12.curlCalled).toBe(false);

    const alpine = runWithLdd("musl libc (x86_64)\nVersion 1.2.5", 1);
    expect(alpine.status).toBe(1);
    expect(alpine.stderr).toContain("musl libc");
    expect(alpine.curlCalled).toBe(false);

    const glibc238 = runWithLdd("ldd (GNU libc) 2.38");
    expect(glibc238.curlCalled).toBe(true);

    const ubuntu24 = runWithLdd("ldd (Ubuntu GLIBC 2.39-0ubuntu8.3) 2.39");
    expect(ubuntu24.curlCalled).toBe(true);
  });

  it.skipIf(process.platform === "win32")("verifies Ed25519 manifest.json.sig before unpacking Node, rejects tampered manifests, and installs Node by its layer hash", () => {
    const dir = scratch();
    const { publicKeyPem, node, sign, forge } = release(dir, { node: { "node/bin/node": "" } });
    const { sh } = written({ publicKeyPem });
    // Reject a forged signature before unpacking anything.
    forge();
    const badHome = NodePath.join(dir, "bad-home");
    const bad = spawnSync("sh", [], { input: sh, encoding: "utf8", env: { ...process.env, HOME: dir, DEMOAPP_HOME: badHome, DEMOAPP_DOWNLOADS_URL: `file://${dir}` } });
    expect(bad.status).not.toBe(0);
    expect(bad.stderr).toMatch(/signature verification failed/i);
    expect(NodeFS.existsSync(NodePath.join(badHome, "store", "active-node"))).toBe(false);

    // Valid Ed25519 signature unpacks Node into its hashed layer folder (then stops when the missing shell blob is fetched).
    sign();
    const home = NodePath.join(dir, "home");
    const res = spawnSync("sh", [], { input: sh, encoding: "utf8", env: { ...process.env, HOME: dir, DEMOAPP_HOME: home, DEMOAPP_DOWNLOADS_URL: `file://${dir}` } });
    expect(res.status).not.toBe(0);
    const program = NodePath.join(home, "store", "node", node.hash, "node", "bin", "node");
    expect(NodeFS.existsSync(program), res.stderr).toBe(true);
    expect(NodeFS.readFileSync(NodePath.join(home, "store", "active-node"), "utf8")).toBe(`${program}\n`);
  });

  it.skipIf(process.platform === "win32")("verifies manifest via SHA-256-pinned bootstrap Node when neither OpenSSL nor Node is on PATH", () => {
    const dir = scratch();
    const { publicKeyPem, pinnedNodes, node, nodeArchive } = release(dir, { node: { "node/bin/node": NODE } });
    const { sh } = written({ publicKeyPem, pinnedNodes });

    // Build a clean PATH containing POSIX tools and a LibreSSL stub, with neither OpenSSL 3 nor Node.js.
    const fakeBin = NodePath.join(dir, "shadow-bin");
    NodeFS.mkdirSync(fakeBin);
    for (const tool of ["sh", "curl", "tar", "gzip", "mktemp", "rm", "mv", "mkdir", "uname", "ldd", "sha256sum", "shasum", "tr", "awk", "sed", "grep", "cat", "chmod", "base64", "head", "dirname", "basename", "cp", "touch", "ln"]) {
      const found = spawnSync("which", [tool], { encoding: "utf8" });
      const resolved = found.status === 0 ? found.stdout.trim() : "";
      if (resolved) NodeFS.symlinkSync(resolved, NodePath.join(fakeBin, tool));
    }
    NodeFS.writeFileSync(NodePath.join(fakeBin, "openssl"), "#!/bin/sh\necho 'LibreSSL 3.3.6'\nexit 1\n", { mode: 0o755 });
    const env = { ...process.env, HOME: dir, PATH: fakeBin, DEMOAPP_DOWNLOADS_URL: `file://${dir}` };

    // Valid pinned Node verifies manifest signature and reuses bootstrap Node without re-downloading.
    const okHome = NodePath.join(dir, "ok-home");
    const ok = spawnSync("sh", [], { input: sh, encoding: "utf8", env: { ...env, DEMOAPP_HOME: okHome } });
    expect(ok.status).not.toBe(0);
    expect(ok.stderr).not.toMatch(/signature verification failed|SHA-256 mismatch/i);
    const program = NodePath.join(okHome, "store", "node", node.hash, "node", "bin", "node");
    expect(NodeFS.existsSync(program), ok.stderr).toBe(true);

    // Tampered bootstrap Node archive is rejected by pinned SHA-256 BEFORE unpacking or running.
    NodeFS.appendFileSync(nodeArchive, "tamper");
    const badHome = NodePath.join(dir, "bad-bootstrap-home");
    const bad = spawnSync("sh", [], { input: sh, encoding: "utf8", env: { ...env, DEMOAPP_HOME: badHome } });
    expect(bad.status).not.toBe(0);
    expect(bad.stderr).toMatch(/SHA-256 mismatch/i);
    expect(NodeFS.existsSync(NodePath.join(badHome, "store", "active-node"))).toBe(false);
  });

  describe.skipIf(NO_PWSH)("install.ps1", () => {
    /**
     * A Windows of a kind for the script to run in: its folders in `dir`, the tar it has, no Node, and a registry whose
     * keys are files, a line to each value, as Linux has none. `dir` is served over HTTP, and `install` is the one
     * command a person runs.
     */
    const windows = async (dir: string) => {
      const asked: string[] = [];
      const server = NodeHttp.createServer((req, res) => {
        asked.push(req.url!);
        const file = NodePath.join(dir, req.url!);
        if (!NodeFS.existsSync(file)) return void res.writeHead(404).end();
        res.writeHead(200, { "content-type": file.endsWith(".gz") ? "application/gzip" : "text/plain; charset=utf-8" }).end(NodeFS.readFileSync(file));
      });
      await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
      onTestFinished(() => void server.close());
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

      const at = (...path: string[]) => NodePath.join(dir, "pc", ...path);
      for (const folder of ["Temp", "Local Data", "registry", "Windows/System32"]) NodeFS.mkdirSync(at(folder), { recursive: true });
      NodeFS.symlinkSync(spawnSync("sh", ["-c", "command -v tar"], { encoding: "utf8" }).stdout.trim(), at("Windows", "System32", "tar.exe"));
      const started = at("started");
      const env = { PATH: "/usr/bin:/bin", HOME: at(), USERPROFILE: at(), LOCALAPPDATA: at("Local Data"), TMPDIR: at("Temp"), SystemRoot: at("Windows"), STARTED: started };
      const command = `
        New-PSDrive -Name HKCU -PSProvider FileSystem -Root '${at("registry")}' | Out-Null
        function Set-ItemProperty($Path, $Name, $Value, $Type) { Add-Content -Path $Path -Value (ConvertTo-Json -Compress @($Name, $Value, "$Type")) }
        try { irm ${url}/install.ps1 | iex } catch { [Console]::Error.WriteLine("$_"); exit 1 }`;
      const install = (extra: Record<string, string> = {}) =>
        new Promise<{ status: number; stderr: string }>((done) =>
          execFile(PWSH || "pwsh", ["-NoProfile", "-NonInteractive", "-Command", command], { env: { ...env, ...extra } }, (error, _, stderr) => done({ status: error ? Number(error.code ?? 1) : 0, stderr })),
        );
      return { url, at, asked, started, install };
    };

    it("installs the app and starts it, with the Uninstall entry the app writes, and over one that is there, which it asks to quit, leaving nothing of it but its cached layers", async () => {
      const dir = scratch();
      const { url, at, asked, started, install } = await windows(dir);
      const { publicKeyPem, pinnedNodes, node } = release(dir, { system: "win32-x64", node: { "node/node.exe": NODE }, shell: { "DemoApp.exe": APP, "resources/app.asar": "" } });
      written({ publicKeyPem, pinnedNodes, baseUrl: url }, dir);
      const [installed, store] = [at("Local Data", "demoapp"), at(".demoapp", "store")];

      const first = await install();
      expect(first.status, first.stderr).toBe(0);
      await expect.poll(() => linesOf(started)).toEqual(["started"]);
      // The Node it verified the release by is the release's own, and is fetched once.
      expect(asked.filter((path) => path.includes("/node-"))).toEqual([`/app/${node.file}`]);
      expect(NodeFS.readFileSync(NodePath.join(store, "active-node"), "utf8")).toBe(`${NodePath.join(store, "node", node.hash, "node", "node.exe")}\n`);
      const entry = () => linesOf(at("registry", "Software", "Microsoft", "Windows", "CurrentVersion", "Uninstall", "demoapp")).map((line) => JSON.parse(line) as unknown);
      const values = uninstallValues({ program: NodePath.join(installed, "DemoApp.exe"), installDir: installed, version: "2026.12.1", name: "DemoApp" });
      expect(entry()).toEqual(values.map(([name, data]) => [name, data, typeof data === "number" ? "DWord" : ""]));

      NodeFS.writeFileSync(NodePath.join(installed, "of the last release"), "");
      NodeFS.writeFileSync(NodePath.join(store, "current.json"), "{}");
      asked.length = 0;
      const second = await install();
      expect(second.status, second.stderr).toBe(0);
      await expect.poll(() => linesOf(started)).toEqual(["started", "--quit", "started"]);
      expect(asked.filter((path) => path.includes("/node-"))).toEqual([]);
      expect(NodeFS.readdirSync(at("Local Data"))).toEqual(["demoapp"]);
      expect(NodeFS.readdirSync(installed).sort()).toEqual(["DemoApp.exe", "resources"]);
      expect(NodeFS.readdirSync(store).sort()).toEqual(["active-node", "node"]);
      expect(NodeFS.readdirSync(at("Temp")).filter((name) => name.startsWith("demoapp-install-"))).toEqual([]);
    });

    it("refuses a manifest whose signature is forged, and a Node to verify it by that is not the one pinned, before it installs anything", async () => {
      const dir = scratch();
      const { url, at, started, install } = await windows(dir);
      const { publicKeyPem, pinnedNodes, nodeArchive, forge } = release(dir, { system: "win32-x64", node: { "node/node.exe": NODE }, shell: { "DemoApp.exe": APP } });
      written({ publicKeyPem, pinnedNodes }, dir);
      const refused = async (why: RegExp) => {
        const { status, stderr } = await install({ DEMOAPP_DOWNLOADS_URL: url });
        expect([status, stderr]).toEqual([1, expect.stringMatching(why)]);
        expect([NodeFS.existsSync(at(".demoapp")), NodeFS.readdirSync(at("Local Data")), linesOf(started)]).toEqual([false, [], []]);
      };
      forge();
      await refused(/signature verification failed/);
      NodeFS.appendFileSync(nodeArchive, "tamper");
      await refused(/SHA-256 mismatch/);
    });

    // What a run in PowerShell 7 cannot show, as 7 does it well.
    it("is written for the PowerShell 5.1 a Windows comes with: none of 7's operators, no -Encoding UTF8, by which 5.1 starts a file with a BOM, nor its progress bar, which slows a download many times over", () => {
      const { ps1 } = written();
      // Every token, those of a `$( )` in a string too.
      const command = `
        function Write-Kinds($Tokens) { foreach ($t in $Tokens) { "$($t.Kind)"; if ($t.NestedTokens) { Write-Kinds $t.NestedTokens } } }
        $tokens = $errors = $null
        [void][System.Management.Automation.Language.Parser]::ParseInput([Console]::In.ReadToEnd(), [ref]$tokens, [ref]$errors)
        Write-Kinds $tokens`;
      const kinds = spawnSync(PWSH || "pwsh", ["-NoProfile", "-NonInteractive", "-Command", command], { input: ps1, encoding: "utf8" }).stdout.split("\n");
      expect(kinds).toContain("EndOfInput");
      expect(kinds.filter((kind) => /^(Question|AndAnd|OrOr)/.test(kind))).toEqual([]);
      expect(ps1).not.toMatch(/(Set-Content|Add-Content|Out-File)[^\n]*-Encoding UTF8/i);
      expect(ps1).toContain('$ProgressPreference = "SilentlyContinue"');
    });
  });
});
