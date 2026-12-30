import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/**
 * A release recorded in the app's repository (record.sh), against a bare
 * repository on this disk and a stand-in `npm`, which has the version once it
 * was asked as often as `after` says.
 */

let dir: string;
/** The runner's checkout, at the commit that is released. */
let runner: string;
/** Another person's, by which something lands meanwhile. */
let person: string;

const env = () => ({ ...process.env, PATH: `${dir}${delimiter}${process.env.PATH}`, RETRY_PAUSE: "0", NPM_AGAIN: "0", NPM_WAIT: "3" });
const git = (at: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { cwd: at, encoding: "utf8" }).trim();
const versionOn = (ref: string) => (JSON.parse(git(person, "show", `${ref}:apps/product/desktop/package.json`)) as { version: string }).version;

function write(at: string, path: string, text: string) {
  mkdirSync(join(at, path, ".."), { recursive: true });
  writeFileSync(join(at, path), text);
}

/** Something lands on the repository's main. */
function land(path: string, text: string) {
  git(person, "pull", "--quiet", "origin", "main");
  write(person, path, text);
  git(person, "add", ".");
  git(person, "commit", "--quiet", "-m", `Change ${path}`);
  git(person, "push", "--quiet", "origin", "HEAD:main");
}

function recorded(version: string, after = 0) {
  writeFileSync(join(dir, "after"), String(after));
  writeFileSync(join(dir, "asked"), "");
  const tagged = spawnSync("bash", [join(import.meta.dirname, "record.sh"), "tag", version], { cwd: runner, encoding: "utf8", env: env() });
  if (tagged.status !== 0) {
    git(person, "fetch", "--quiet", "origin", "--tags");
    return { status: tagged.status, said: tagged.stdout + tagged.stderr, asked: [] };
  }
  const merged = spawnSync("bash", [join(import.meta.dirname, "record.sh"), "merge", version], { cwd: runner, encoding: "utf8", env: env() });
  git(person, "fetch", "--quiet", "origin", "--tags");
  return { status: merged.status, said: tagged.stdout + tagged.stderr + merged.stdout + merged.stderr, asked: readFileSync(join(dir, "asked"), "utf8").trim().split("\n") };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "record-"));
  writeFileSync(join(dir, "npm"), `#!/usr/bin/env bash\necho "$2" >> "${dir}/asked"\n[ "$(wc -l < "${dir}/asked")" -gt "$(cat "${dir}/after")" ] && echo "\${2##*@}"\n`);
  chmodSync(join(dir, "npm"), 0o755);
  git(dir, "init", "--quiet", "--bare", "-b", "main", "app.git");
  person = join(dir, "person");
  git(dir, "clone", "--quiet", "app.git", "person");
  write(person, "apps/product/brand.json", JSON.stringify({ id: "app" }));
  write(person, "apps/product/desktop/package.json", `${JSON.stringify({ name: "desktop", version: "0.1.8" }, null, 2)}\n`);
  write(person, "plugin/mcp.json", `${JSON.stringify({ args: ["app@0.1.8"] })}\n`);
  write(person, "gemini-extension.json", `${JSON.stringify({ version: "0.1.8", args: ["app@0.1.8"] })}\n`);
  git(person, "add", ".");
  git(person, "commit", "--quiet", "-m", "Release 0.1.8");
  git(person, "push", "--quiet", "origin", "HEAD:main");
  runner = join(dir, "runner");
  git(dir, "clone", "--quiet", "app.git", "runner");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("a release recorded", () => {
  it("is tagged first, and is on main once npm has the command", () => {
    const { status, asked } = recorded("0.1.9", 2);
    expect(status).toBe(0);
    expect(asked).toEqual(["app@0.1.9", "app@0.1.9", "app@0.1.9"]);
    expect(git(person, "rev-parse", "origin/main")).toBe(git(person, "rev-parse", "v0.1.9^{commit}"));
    expect(versionOn("origin/main")).toBe("0.1.9");
    expect(git(person, "show", "origin/main:plugin/mcp.json")).toContain("app@0.1.9");
    expect(git(person, "show", "origin/main:gemini-extension.json")).toContain("app@0.1.9");
  });

  it("goes on top of what landed since, which stays to be released", () => {
    land("src/app.ts", "export {};\n");
    expect(recorded("0.1.9").status).toBe(0);
    expect(versionOn("origin/main")).toBe("0.1.9");
    expect(git(person, "diff", "--name-only", "v0.1.9..origin/main")).toBe("src/app.ts");
    expect(git(person, "describe", "--tags", "--abbrev=0", "origin/main")).toBe("v0.1.9");
  });

  it("leaves a later version written on main by hand since", () => {
    land("apps/product/desktop/package.json", `${JSON.stringify({ name: "desktop", version: "0.2.0" }, null, 2)}\n`);
    expect(recorded("0.1.9").status).toBe(0);
    expect(versionOn("origin/main")).toBe("0.2.0");
    expect(versionOn("v0.1.9")).toBe("0.1.9");
  });

  it("is not on main where npm never has the command, and is there when run again", () => {
    const failed = recorded("0.1.9", 1_000);
    expect(failed.status).toBe(1);
    expect(failed.said).toContain("npm has no app@0.1.9");
    expect(versionOn("origin/main")).toBe("0.1.8");
    const tagged = git(person, "rev-parse", "v0.1.9");
    git(runner, "checkout", "--quiet", "--force", "origin/main");
    expect(recorded("0.1.9").status).toBe(0);
    expect(git(person, "rev-parse", "v0.1.9")).toBe(tagged);
    expect(versionOn("origin/main")).toBe("0.1.9");
  });
});
