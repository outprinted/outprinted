import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { bambuConnectStatus, stageBambuConnectFile } from "./connect";

/**
 * Unit tests for Bambu Connect detection, `bambu-connect://import-file` URI
 * encoding, `.gcode.3mf` temp-folder staging, WSL path translation, and stale
 * file cleanup.
 */

const dirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("Bambu Connect handoff", () => {
  it("builds official bambu-connect://import-file URIs with encoded Windows and POSIX paths", () => {
    const dir = tempDir("bc-uri-");
    const payload = Buffer.from("PK\x03\x04cube");

    const winStaged = stageBambuConnectFile(payload, "Desk mount v8", 1, {
      dir,
      externalDir: "C:\\Users\\Test\\AppData\\Local\\Temp\\print-jobs",
    });
    expect(winStaged.url).toBe(
      `bambu-connect://import-file?path=${encodeURIComponent(winStaged.externalPath)}&name=Desk%20mount%20v8&version=1.0.0`,
    );
    expect(winStaged.url).toContain("path=C%3A%5CUsers%5CTest%5CAppData%5CLocal%5CTemp%5Cprint-jobs%5CDesk_mount_v8_p1_");

    const macStaged = stageBambuConnectFile(payload, "Test Cube", 1, {
      dir,
      externalDir: "/tmp/print-jobs",
    });
    expect(macStaged.url).toBe(
      `bambu-connect://import-file?path=${encodeURIComponent(macStaged.externalPath)}&name=Test%20Cube&version=1.0.0`,
    );
    expect(macStaged.url).toContain("path=%2Ftmp%2Fprint-jobs%2FTest_Cube_p1_");
  });

  it("detects platform support and installation status across Windows, WSL, and native Linux", () => {
    const fakeBin = join(tempDir("bc-bin-"), "Bambu Connect.exe");
    expect(bambuConnectStatus({ candidates: [fakeBin] })).toEqual({ supported: true, installed: false });
    writeFileSync(fakeBin, "exe");
    expect(bambuConnectStatus({ candidates: [fakeBin] })).toEqual({ supported: true, installed: true });

    const fakeWslUser = tempDir("bc-wsl-");
    const wslExe = join(fakeWslUser, "AppData", "Local", "Programs", "bambu-connect", "Bambu Connect.exe");
    mkdirSync(join(fakeWslUser, "AppData", "Local", "Programs", "bambu-connect"), { recursive: true });
    writeFileSync(wslExe, "exe");
    expect(bambuConnectStatus({ platform: "linux", wslUserDir: { dir: fakeWslUser, winDir: "C:\\Users\\Test" } })).toEqual({
      supported: true,
      installed: true,
    });

    const nativeLinux = bambuConnectStatus({ platform: "linux", wslUserDir: null });
    expect(nativeLinux.supported).toBe(false);
    expect(nativeLinux.installed).toBe(false);
    expect(nativeLinux.reason).toContain("Developer Mode");
  });

  it("stages sliced bytes, translates WSL paths to Windows, and prunes stale files older than 24 hours", () => {
    const dir = tempDir("bc-stage-");
    const stale = join(dir, "old_p1_deadbeef.gcode.3mf");
    writeFileSync(stale, "old");
    const oldTime = new Date(Date.now() - 48 * 60 * 60 * 1000);
    utimesSync(stale, oldTime, oldTime);

    const payload = Buffer.from("PK\x03\x04test-sliced-plate");
    const staged = stageBambuConnectFile(payload, "Headphone Mount (Left/Right) v12", 2, {
      dir,
      externalDir: "C:\\Users\\Test\\AppData\\Local\\Temp\\print-jobs",
    });

    expect(readFileSync(staged.localPath).equals(payload)).toBe(true);
    expect(staged.externalPath).toMatch(/^C:\\Users\\Test\\AppData\\Local\\Temp\\print-jobs\\Headphone_Mount_Left_Right_v12_p2_[0-9a-f]{8}\.gcode\.3mf$/);
    expect(staged.url).toContain("bambu-connect://import-file?path=C%3A%5CUsers%5CTest%5C");
    expect(staged.url).toContain("&name=Headphone%20Mount%20(Left%2FRight)%20v12&version=1.0.0");
    expect(() => readFileSync(stale)).toThrow();
  });
});
