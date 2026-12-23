import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { NoticesMissing, packageNotice, writeNotices } from "./notices.ts";

const scratch = mkdtempSync(join(tmpdir(), "notices-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** A package's folder as pnpm installs it: its package.json, naming `license` where it is given, and `files` beside it. */
function installed(name: string, license: string | undefined, files: Record<string, string> = {}): string {
  const dir = join(scratch, name, "node_modules", "lib");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "lib", version: "1.0.0", ...(license ? { license } : {}) }));
  for (const [file, text] of Object.entries(files)) writeFileSync(join(dir, file), text);
  return dir;
}

describe("the notices of what a build carries of others", () => {
  it("name a package with its license and its license files' words", () => {
    const notice = packageNotice(installed("own", "ISC", { "LICENSE.md": "ISC License\r\n", "index.js": "" }), "the shell");
    expect([notice.name, notice.version, notice.license, notice.part, notice.texts]).toEqual(["lib", "1.0.0", "ISC", "the shell", [{ file: "LICENSE.md", text: "ISC License" }]]);
  });

  it("carry SPDX's text of the license a package names where it ships no file of its own, and are not written where it names none, or one this package keeps no text of, which they name", () => {
    const into = join(scratch, "standard-notices");
    writeNotices(into, "THIRD_PARTY_NOTICES", "What it carries", [packageNotice(installed("standard", "MIT OR Apache-2.0"), "the server")]);
    const text = readFileSync(join(into, "THIRD_PARTY_NOTICES.txt"), "utf8");
    expect(existsSync(join(into, "THIRD_PARTY_NOTICES.json"))).toBe(false);
    expect(text).toContain("--- MIT, SPDX's text (it ships none of its own)");
    expect(text).toMatch(/MIT License\n[\s\S]*Permission is hereby granted/);
    expect(text).toContain("--- Apache-2.0, SPDX's text (it ships none of its own)");
    expect(text).toMatch(/Apache License\s+Version 2\.0/);
    for (const [name, license, named] of [
      ["none", undefined, "lib@1.0.0 (no license)"],
      ["unknown", "LicenseRef-Its-Own", "lib@1.0.0 (LicenseRef-Its-Own)"],
    ] as const) {
      const dir = join(scratch, `${name}-notices`);
      const notices = [packageNotice(installed(name, license), "the server")];
      expect(() => writeNotices(dir, "THIRD_PARTY_NOTICES", "What it carries", notices)).toThrow(NoticesMissing);
      expect(() => writeNotices(dir, "THIRD_PARTY_NOTICES", "What it carries", notices)).toThrow(named);
      expect(existsSync(join(dir, "THIRD_PARTY_NOTICES.txt"))).toBe(false);
    }
  });
});
