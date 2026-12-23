import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { docsIn, fontsIn, pythonUnder, siteIn } from "./locate";

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "cad-locate-py-")));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

describe("locating the standalone Python build123d install", () => {
  it("returns null when .cache/build123d is missing or lacks its interpreter or .installed stamp", () => {
    expect(pythonUnder(join(scratch, "empty"), "linux")).toBeNull();
    const noStamp = join(scratch, "no-stamp");
    mkdirSync(join(noStamp, ".cache", "build123d", "python", "bin"), { recursive: true });
    writeFileSync(join(noStamp, ".cache", "build123d", "python", "bin", "python3"), "#!/bin/sh\n", { mode: 0o755 });
    expect(pythonUnder(noStamp, "linux")).toBeNull();
  });

  it("resolves POSIX and Windows interpreter layouts and sibling fonts/docs/packages paths", () => {
    const posix = join(scratch, "posix");
    const posixDir = join(posix, ".cache", "build123d");
    mkdirSync(join(posixDir, "python", "bin"), { recursive: true });
    mkdirSync(join(posixDir, "python", "lib", "python3.13", "site-packages"), { recursive: true });
    writeFileSync(join(posixDir, "python", "bin", "python3"), "#!/bin/sh\n", { mode: 0o755 });
    writeFileSync(join(posixDir, ".installed"), "build123d 0.13.0\n");
    const foundPosix = pythonUnder(posix, "linux");
    expect(foundPosix).toEqual({ bin: join(posixDir, "python", "bin", "python3"), dir: posixDir });
    expect(fontsIn(foundPosix!.dir)).toBe(join(posixDir, "fonts"));
    expect(docsIn(foundPosix!.dir)).toBe(join(posixDir, "docs.json"));
    expect(siteIn(foundPosix!.dir, "linux")).toBe(join(posixDir, "python", "lib", "python3.13", "site-packages"));

    const win = join(scratch, "win");
    const winDir = join(win, ".cache", "build123d");
    mkdirSync(join(winDir, "python"), { recursive: true });
    writeFileSync(join(winDir, "python", "python.exe"), "stub", { mode: 0o755 });
    writeFileSync(join(winDir, ".installed"), "build123d 0.13.0\n");
    expect(pythonUnder(win, "win32")).toEqual({ bin: join(winDir, "python", "python.exe"), dir: winDir });
    expect(siteIn(winDir, "win32")).toBe(join(winDir, "python", "Lib", "site-packages"));
    expect(siteIn(join(scratch, "missing-lib"), "linux")).toBeUndefined();
  });
});
