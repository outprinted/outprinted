import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";

/** .githooks/commit-msg, run by git itself in a repository of its own. */
const HOOKS = join(import.meta.dirname, "..", ".githooks");

function repository() {
  const at = mkdtempSync(join(tmpdir(), "cad-hook-"));
  onTestFinished(() => rmSync(at, { recursive: true, force: true }));
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_AUTHOR_NAME: "A test", GIT_AUTHOR_EMAIL: "test@cad.test", GIT_COMMITTER_NAME: "A test", GIT_COMMITTER_EMAIL: "test@cad.test" };
  const git = (...args: string[]) => spawnSync("git", args, { cwd: at, encoding: "utf8", env });
  git("init", "-q", "-b", "main");
  git("config", "core.hooksPath", HOOKS);
  /** Commits with this message; what git said, when it refused. */
  return (message: string) => {
    const { status, stderr } = git("commit", "-q", "--allow-empty", "-m", message);
    return status === 0 ? "committed" : stderr;
  };
}

describe.skipIf(process.platform === "win32")("the commit-msg hook", () => {
  it("refuses a co-author and a tool's address", () => {
    const commit = repository();
    expect(commit("A change")).toBe("committed");
    expect(commit("A change\n\nCo-Authored-By: Someone <x@example.com>")).toMatch(/not allowed/);
    expect(commit("A change\n\nwritten at noreply@anthropic.com")).toMatch(/not allowed/);
  });
});
