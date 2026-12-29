import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

const SCRIPT = join(import.meta.dirname, "release.ts");
const dirs: string[] = [];

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function write(dir: string, rel: string, text: string) {
  const abs = join(dir, rel);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, text, "utf8");
}

function git(dir: string, ...args: string[]) {
  return execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
}

function release(dir: string, ...args: string[]) {
  return execFileSync(process.execPath, [SCRIPT, ...args, "--root", dir], { encoding: "utf8" }).trim();
}

function makeRepo(version = "0.1.8") {
  const dir = mkdtempSync(join(tmpdir(), "release-test-"));
  dirs.push(dir);
  git(dir, "init", "-b", "main");
  git(dir, "config", "user.name", "Test");
  git(dir, "config", "user.email", "test@example.com");
  write(dir, "apps/product/desktop/package.json", `${JSON.stringify({ name: "desktop", version }, null, 2)}\n`);
  write(dir, "src/app.ts", "export const x = 1;\n");
  write(dir, "README.md", "# App\n");
  git(dir, "add", ".");
  git(dir, "commit", "-m", `Release ${version}`);
  git(dir, "tag", `v${version}`);
  return dir;
}

describe("release.ts", () => {
  it("skips releasing when HEAD is already tagged or only docs/workflows/tests/release scripts changed", () => {
    const dir = makeRepo("2026.12.1");
    const tagged = JSON.parse(release(dir, "decide", "--date", "2026-12-22")) as { shouldRelease: boolean; version: string; reason: string };
    expect(tagged.shouldRelease).toBe(false);
    expect(tagged.version).toBe("2026.12.2");

    write(dir, "README.md", "# App\n\n- Nightly channel\n");
    write(dir, "docs/demo.gif", "GIF89a");
    write(dir, ".github/workflows/ci.yml", "name: CI\n");
    write(dir, "scripts/release/release.ts", "// note\n");
    write(dir, "src/app.test.ts", "export {};\n");
    git(dir, "add", ".");
    git(dir, "commit", "-m", "Update README, workflow, release script, and tests");

    const docsOnly = JSON.parse(release(dir, "decide", "--date", "2026-12-22")) as { shouldRelease: boolean; version: string };
    expect(docsOnly.shouldRelease).toBe(false);
    expect(docsOnly.version).toBe("2026.12.2");

    const forced = JSON.parse(release(dir, "decide", "--force", "--date", "2026-12-22")) as { shouldRelease: boolean; version: string };
    expect(forced.shouldRelease).toBe(true);
    expect(forced.version).toBe("2026.12.2");
  });

  it("uses YYYY.M.N calendar versions, bumps within the month, resets on a new month, and respects higher manual bumps", () => {
    const dir = makeRepo("0.2.2");
    write(dir, "src/app.ts", "export const x = 2;\n");
    git(dir, "add", "src/app.ts");
    git(dir, "commit", "-m", "Fix bevel tolerance on thin walls.");

    const firstCalver = JSON.parse(release(dir, "decide", "--date", "2026-12-22")) as { shouldRelease: boolean; version: string; reason: string };
    expect(firstCalver).toMatchObject({ shouldRelease: true, version: "2026.12.1", reason: "1 shippable file(s) changed since v0.2.2" });

    const prev = git(dir, "rev-parse", "HEAD~1");
    git(dir, "tag", "v2026.12.1", prev);
    expect(JSON.parse(release(dir, "decide", "--date", "2026-12-22"))).toMatchObject({ shouldRelease: true, version: "2026.12.2" });

    git(dir, "tag", "v2026.12.2", prev);
    expect(JSON.parse(release(dir, "decide", "--date", "2026-12-22"))).toMatchObject({ shouldRelease: true, version: "2026.12.3" });

    expect(JSON.parse(release(dir, "decide", "--date", "2027-01-03"))).toMatchObject({ shouldRelease: true, version: "2027.1.1" });

    release(dir, "set-version", "2026.12.10");
    git(dir, "add", "apps/product/desktop/package.json");
    git(dir, "commit", "-m", "Prepare 2026.12.10");
    expect(JSON.parse(release(dir, "decide", "--date", "2026-12-22"))).toMatchObject({ shouldRelease: true, version: "2026.12.10" });
  });

  it("releases a repository with no tag yet, and fails rather than skips when git fails", () => {
    const dir = makeRepo("2026.12.1");
    git(dir, "tag", "-d", "v2026.12.1");
    expect(JSON.parse(release(dir, "decide", "--date", "2026-12-22"))).toMatchObject({ shouldRelease: true, version: "2026.12.1", reason: expect.not.stringContaining("since") });

    const bare = mkdtempSync(join(tmpdir(), "release-test-"));
    dirs.push(bare);
    write(bare, "apps/product/desktop/package.json", `${JSON.stringify({ name: "desktop", version: "2026.12.1" })}\n`);
    const env = { ...process.env, GIT_CEILING_DIRECTORIES: dirname(bare) };
    expect(() => execFileSync(process.execPath, [SCRIPT, "decide", "--root", bare], { encoding: "utf8", env, stdio: "pipe" })).toThrow(/release: Command failed: git/);
  });

  it("updates the version of package.json and of the plugin", () => {
    const dir = makeRepo("0.2.2");
    write(dir, "plugin/.agent/plugin.json", `${JSON.stringify({ name: "app", version: "0.2.2" })}\n`);
    write(dir, "plugin/mcp.json", `${JSON.stringify({ command: "npx", args: ["-y", "app@0.2.2", "mcp"], needs: "tool@0.2.20" })}\n`);
    write(dir, "gemini-extension.json", `${JSON.stringify({ name: "app", version: "0.2.2", mcpServers: { app: { command: "npx", args: ["-y", "app@0.2.2", "mcp", "--plugin"] } } })}\n`);
    git(dir, "add", ".");
    const versions = () => {
      const read = (path: string) => JSON.parse(readFileSync(join(dir, path), "utf8")) as { version?: string; args?: string[]; needs?: string; mcpServers?: { app?: { args?: string[] } } };
      const { args, needs } = read("plugin/mcp.json");
      const gemini = read("gemini-extension.json");
      return [read("apps/product/desktop/package.json").version, read("plugin/.agent/plugin.json").version, args![1], needs, gemini.version, gemini.mcpServers?.app?.args?.[1]];
    };
    release(dir, "set-version", "2026.12.1");
    expect(versions()).toEqual(["2026.12.1", "2026.12.1", "app@2026.12.1", "tool@0.2.20", "2026.12.1", "app@2026.12.1"]);
  });

  it("releases for a word changed in the plugin, which agents take with a new version alone, and not for the list it is on", () => {
    const dir = makeRepo("2026.12.1");
    const decided = (path: string) => {
      write(dir, path, "changed\n");
      git(dir, "add", ".");
      git(dir, "commit", "-m", "Say it better");
      return (JSON.parse(release(dir, "decide", "--date", "2026-12-22")) as { shouldRelease: boolean }).shouldRelease;
    };
    expect(decided(".claude-plugin/marketplace.json")).toBe(false);
    expect(decided("plugin/skills/app/SKILL.md")).toBe(true);
  });
});
