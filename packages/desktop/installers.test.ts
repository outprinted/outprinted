import { spawnSync } from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";

import { writeInstallers } from "./installers.ts";
import { packTarGz } from "./layers.ts";
import { currentSystem, signManifestBytes } from "./manifest.ts";

describe("desktop installers", () => {
  const sample = { id: "demoapp", name: "DemoApp", baseUrl: "https://downloads.demoapp.example" };

  /** The installers as a release writes them for the sample app (publish.ts). */
  const written = (extra: Partial<Parameters<typeof writeInstallers>[1]> = {}) => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "installers-"));
    onTestFinished(() => NodeFS.rmSync(dir, { recursive: true, force: true }));
    const { sh, ps1 } = writeInstallers(dir, { ...sample, ...extra });
    return { sh: NodeFS.readFileSync(sh, "utf8"), ps1: NodeFS.readFileSync(ps1, "utf8") };
  };

  it("renders a valid POSIX sh installer for macOS arm64 and Linux x86_64 verifying Ed25519 manifest signatures and SHA-256", () => {
    const { sh } = written();
    expect(sh).toContain("DEMOAPP_DOWNLOADS_URL");
    expect(sh).toContain("https://downloads.demoapp.example");
    expect(sh).toContain("manifest.json");
    expect(sh).toContain("manifest.json.sig");
    expect(sh).toContain("BEGIN PUBLIC KEY");
    expect(sh).toContain("active-node");
    expect(sh).not.toContain("xattr -dr com.apple.quarantine");
    expect(sh).toContain('mv "${DATA_DIR}.new" "$DATA_DIR"');
    expect(sh).toContain("ELECTRON_RUN_AS_NODE=1");
    expect(sh).toContain('rm -f "$APP_HOME/store/current.json"');
    expect(sh).toContain("glibc 2.38");
    if (process.platform !== "win32") {
      const check = spawnSync("sh", ["-n"], { input: sh, encoding: "utf8" });
      expect(check.status, check.stderr).toBe(0);
    }
  });

  it.skipIf(process.platform === "win32")("rejects Linux distros older than glibc 2.38 or musl early before invoking curl", () => {
    const { sh } = written();
    const runWithLdd = (lddOutput: string, exitCode = 0) => {
      const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "installer-glibc-"));
      onTestFinished(() => NodeFS.rmSync(dir, { recursive: true, force: true }));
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
    const { publicKey, privateKey } = NodeCrypto.generateKeyPairSync("ed25519");
    const pubPem = publicKey.export({ type: "spki", format: "pem" }) as string;
    const privPem = privateKey.export({ type: "pkcs8", format: "pem" }) as string;
    const { sh } = written({ publicKeyPem: pubPem });
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "installer-node-"));
    onTestFinished(() => NodeFS.rmSync(dir, { recursive: true, force: true }));
    const feed = NodePath.join(dir, "app");
    const files = NodePath.join(dir, "files");
    NodeFS.mkdirSync(NodePath.join(files, "node", "bin"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(files, "node", "bin", "node"), "");
    const system = currentSystem();
    const node = packTarGz(files, feed, `node-${system}`, "4fbc70540ed2");
    const manifestBytes = Buffer.from(
      JSON.stringify(
        {
          schema: 1,
          version: "2026.12.1",
          publishedAt: "2026-12-22T00:00:00Z",
          app: { file: "blobs/app-aaaaaaaaaaaa-1.tar.gz", hash: "aaaaaaaaaaaa", sha256: "a".repeat(64), size: 1 },
          systems: {
            [system]: {
              shell: { file: `blobs/shell-${system}-8f9faa63e938-1.tar.gz`, hash: "8f9faa63e938", sha256: "0".repeat(64), size: 1 },
              node,
              engine: { file: `blobs/engine-${system}-bbbbbbbbbbbb-1.tar.gz`, hash: "bbbbbbbbbbbb", sha256: "b".repeat(64), size: 1 },
              deps: { file: `blobs/deps-${system}-cccccccccccc-1.tar.gz`, hash: "cccccccccccc", sha256: "c".repeat(64), size: 1 },
            },
          },
        },
        null,
        2,
      ),
    );
    NodeFS.writeFileSync(NodePath.join(feed, "manifest.json"), manifestBytes);
    // Reject a forged signature before unpacking anything.
    NodeFS.writeFileSync(NodePath.join(feed, "manifest.json.sig"), `${Buffer.alloc(64, 7).toString("base64")}\n`);
    const badHome = NodePath.join(dir, "bad-home");
    const bad = spawnSync("sh", [], { input: sh, encoding: "utf8", env: { ...process.env, HOME: dir, DEMOAPP_HOME: badHome, DEMOAPP_DOWNLOADS_URL: `file://${dir}` } });
    expect(bad.status).not.toBe(0);
    expect(bad.stderr).toMatch(/signature verification failed/i);
    expect(NodeFS.existsSync(NodePath.join(badHome, "store", "active-node"))).toBe(false);

    // Valid Ed25519 signature unpacks Node into its hashed layer folder (then stops when the missing shell blob is fetched).
    NodeFS.writeFileSync(NodePath.join(feed, "manifest.json.sig"), `${signManifestBytes(manifestBytes, privPem)}\n`);
    const home = NodePath.join(dir, "home");
    const res = spawnSync("sh", [], { input: sh, encoding: "utf8", env: { ...process.env, HOME: dir, DEMOAPP_HOME: home, DEMOAPP_DOWNLOADS_URL: `file://${dir}` } });
    expect(res.status).not.toBe(0);
    const program = NodePath.join(home, "store", "node", "4fbc70540ed2", "node", "bin", "node");
    expect(NodeFS.existsSync(program), res.stderr).toBe(true);
    expect(NodeFS.readFileSync(NodePath.join(home, "store", "active-node"), "utf8")).toBe(`${program}\n`);
  });

  it.skipIf(process.platform === "win32")("verifies manifest via SHA-256-pinned bootstrap Node when neither OpenSSL nor Node is on PATH", () => {
    const { publicKey, privateKey } = NodeCrypto.generateKeyPairSync("ed25519");
    const pubPem = publicKey.export({ type: "spki", format: "pem" }) as string;
    const privPem = privateKey.export({ type: "pkcs8", format: "pem" }) as string;
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "installer-bootstrap-"));
    onTestFinished(() => NodeFS.rmSync(dir, { recursive: true, force: true }));
    const feed = NodePath.join(dir, "app");
    const files = NodePath.join(dir, "files");
    NodeFS.mkdirSync(NodePath.join(files, "node", "bin"), { recursive: true });
    // Real executable shim delegating to the test runner's Node so verify.cjs runs genuinely inside bootstrap Node.
    NodeFS.writeFileSync(NodePath.join(files, "node", "bin", "node"), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} "$@"\n`, { mode: 0o755 });
    const system = currentSystem();
    const node = packTarGz(files, feed, `node-${system}`, "a1b2c3d4e5f6");
    const { sh } = written({ publicKeyPem: pubPem, pinnedNodes: { [system]: { file: node.file, hash: node.hash, sha256: node.sha256 } } });

    const manifestBytes = Buffer.from(
      JSON.stringify(
        {
          schema: 1,
          version: "2026.12.2",
          publishedAt: "2026-12-22T00:00:00Z",
          app: { file: "blobs/app-aaaaaaaaaaaa-1.tar.gz", hash: "aaaaaaaaaaaa", sha256: "a".repeat(64), size: 1 },
          systems: {
            [system]: {
              shell: { file: `blobs/shell-${system}-8f9faa63e938-1.tar.gz`, hash: "8f9faa63e938", sha256: "0".repeat(64), size: 1 },
              node,
              engine: { file: `blobs/engine-${system}-bbbbbbbbbbbb-1.tar.gz`, hash: "bbbbbbbbbbbb", sha256: "b".repeat(64), size: 1 },
              deps: { file: `blobs/deps-${system}-cccccccccccc-1.tar.gz`, hash: "cccccccccccc", sha256: "c".repeat(64), size: 1 },
            },
          },
        },
        null,
        2,
      ),
    );
    NodeFS.writeFileSync(NodePath.join(feed, "manifest.json"), manifestBytes);
    NodeFS.writeFileSync(NodePath.join(feed, "manifest.json.sig"), `${signManifestBytes(manifestBytes, privPem)}\n`);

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
    const program = NodePath.join(okHome, "store", "node", "a1b2c3d4e5f6", "node", "bin", "node");
    expect(NodeFS.existsSync(program), ok.stderr).toBe(true);

    // Tampered bootstrap Node archive is rejected by pinned SHA-256 BEFORE unpacking or running.
    const archivePath = NodePath.join(feed, node.file);
    const originalArchive = NodeFS.readFileSync(archivePath);
    NodeFS.writeFileSync(archivePath, Buffer.concat([originalArchive, Buffer.from("tamper")]));
    const badHome = NodePath.join(dir, "bad-bootstrap-home");
    const bad = spawnSync("sh", [], { input: sh, encoding: "utf8", env: { ...env, DEMOAPP_HOME: badHome } });
    expect(bad.status).not.toBe(0);
    expect(bad.stderr).toMatch(/SHA-256 mismatch/i);
    expect(NodeFS.existsSync(NodePath.join(badHome, "store", "active-node"))).toBe(false);
  });

  it("renders a Windows PowerShell installer verifying Ed25519 manifest signatures, swapping the full Electron shell directory, registering HKCU Uninstall as the app does, and containing no Velopack shims", () => {
    const { ps1 } = written();
    expect(ps1).toContain("$env:DEMOAPP_DOWNLOADS_URL");
    expect(ps1).toContain("$ProgressPreference");
    expect(ps1).toContain("https://downloads.demoapp.example");
    expect(ps1).toContain("manifest.json");
    expect(ps1).toContain("manifest.json.sig");
    expect(ps1).toContain("Assert-ManifestSignature");
    expect(ps1).toContain("BEGIN PUBLIC KEY");
    expect(ps1).toContain("tar.exe");
    expect(ps1).toContain("active-node");
    expect(ps1).toContain("UTF8Encoding $false");
    expect(ps1).not.toMatch(/Set-Content[^\n]*active-node[^\n]*-Encoding UTF8/);
    expect(ps1).toContain("Get-FileHash -Algorithm SHA256");
    expect(ps1).toContain("verify.cjs");
    expect(ps1).not.toContain("-e $script");
    expect(ps1).not.toContain("Unblock-File");
    expect(ps1).toContain("$Win.node.hash -match '^[0-9a-fA-F]{8,64}$'");
    expect(ps1).toContain("Move-Item -LiteralPath $InstallNew -Destination $InstallDir -Force");
    expect(ps1).toContain('$UninstallKey = "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\demoapp"');
    expect(ps1).toContain('-Name "DisplayName" -Value "DemoApp"');
    expect(ps1).toContain('-Name "DisplayVersion" -Value "$($Manifest.version)"');
    expect(ps1).toContain('-Name "InstallLocation" -Value "$InstallDir"');
    expect(ps1).toContain('-Name "DisplayIcon" -Value "$TargetExe,0"');
    expect(ps1).toContain('-Name "UninstallString" -Value "`"$TargetExe`" --uninstall"');
    expect(ps1).toContain('-Name "NoModify" -Value 1 -Type DWord');
    expect(ps1).not.toContain("WScript.Shell");
    expect(ps1).toContain('Remove-Item -LiteralPath (Join-Path $StoreDir "current.json")');
    expect(ps1).not.toContain("Update.exe");
    expect(ps1).not.toContain("sq.version");
    expect(ps1).not.toContain("Velopack");
  });
});
