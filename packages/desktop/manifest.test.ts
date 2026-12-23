import { expect, it } from "vitest";
import { unsupported } from "./manifest.ts";

/** Which computers the released programs run on. */

it("says why the app does not run on a computer, and nothing of one it runs on", () => {
  const on = (platform: string, arch: string, glibc?: string) => unsupported(platform, arch, () => glibc);
  expect([on("linux", "x64", "2.38"), on("linux", "x64", "2.41"), on("win32", "x64"), on("darwin", "arm64")]).toEqual([undefined, undefined, undefined, undefined]);
  expect(on("linux", "x64", "2.35")).toMatch(/needs glibc 2\.38 or newer .*has glibc 2\.35$/);
  expect(on("linux", "x64")).toMatch(/has another C library$/);
  expect(on("linux", "arm64", "2.41")).toMatch(/this computer is linux-arm64$/);
  expect(on("darwin", "x64")).toMatch(/Macs with Apple silicon, and this computer is darwin-x64$/);
});
