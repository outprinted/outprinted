import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkout } from "./check.testing";

/**
 * Which passes `pnpm check` remembers and which it runs again: scripts/check.sh
 * itself, in a checkout made for the test, with a stand-in for five
 * of its checks (check.testing.ts).
 */

const PASSED = /^tree ([0-9a-f]{12}) passed pnpm check on \d{4}-\d\d-\d\dT\d\d:\d\dZ, as commit [0-9a-f]{12}: not run again \(pnpm check again runs it\)$/;

// scripts/check.sh holds one check at a time with flock, util-linux's, which macOS has not: it is this Linux machine's.
describe.runIf(process.platform === "linux")("pnpm check", () => {
  it("runs once on the same committed files: asked again it says when they passed, and `again` runs it", () => {
    const c = checkout();
    expect(c.sh("bash scripts/check.sh passed HEAD").status).toBe(1);
    expect(c.sh("pnpm check").status).toBe(0);
    expect(c.sh("bash scripts/check.sh passed HEAD").status).toBe(0);
    const second = c.sh("pnpm check");
    expect(second.status).toBe(0);
    expect(PASSED.exec(second.out)?.[1]).toBe(c.sh("git rev-parse 'HEAD^{tree}'").out.slice(0, 12));
    expect(c.suites()).toEqual([c.root]);
    expect(c.sh("pnpm check again").status).toBe(0);
    expect(c.suites()).toEqual([c.root, c.root]);
  });

  it("runs all four, and begins the browser tests only when they have ended", () => {
    const c = checkout();
    expect(c.sh("pnpm check").status).toBe(0);
    const stages = c.stages();
    const at = (script: string) => stages.findIndex((scripts) => scripts.includes(script));
    expect(stages.flat().sort()).toEqual(["knip", "test", "test:browser", "typecheck"]);
    expect(at("test:browser")).toBeGreaterThan(at("test"));
  });

  it.each([
    { name: "the unit tests", suite: "[ $SCRIPT != test ]" },
    { name: "the browser tests", suite: "[ $SCRIPT != test:browser ]" },
  ])("fails when $name fail, and does not remember it", ({ suite }) => {
    const c = checkout();
    expect(c.sh("pnpm check", { suite }).status).toBe(1);
    expect(c.sh("pnpm check").status).toBe(0);
    expect(c.suites()).toEqual([c.root, c.root]);
  });

  it.each([
    { name: "with an untracked file", before: "echo draft >draft.py", suite: "true", after: "rm draft.py" },
    { name: "with an uncommitted change", before: "echo temp >>.gitignore", suite: "true", after: "git checkout -q .gitignore" },
    { name: "that left a file behind", before: "true", suite: "echo output >output.txt", after: "rm output.txt" },
    { name: "during which a commit was made", before: "true", suite: "[ $SCRIPT != test ] || { echo part >part.py && git add part.py && git commit -q -m 'a part'; }", after: "git reset -q --hard HEAD~1" },
  ])("does not remember a pass $name", ({ before, suite, after }) => {
    const c = checkout();
    const tree = c.sh("git rev-parse 'HEAD^{tree}'").out;
    c.sh(before);
    const first = c.sh("pnpm check", { suite });
    expect(first.status).toBe(0);
    expect(first.out).toMatch(/^passed, and not remembered: /);
    // Back on the files as committed when it began: they are checked, not taken as passed.
    c.sh(after);
    expect(c.sh("git status --porcelain").out).toBe("");
    expect(c.sh("git rev-parse 'HEAD^{tree}'").out).toBe(tree);
    c.sh("pnpm check");
    expect(c.suites()).toEqual([c.root, c.root]);
  });

  it("spares another commit of the same files in another checkout, and checks a main that moved", () => {
    const c = checkout();
    const change = join(c.root, "..", "change");
    c.sh("git worktree add -q -b change ../change");
    c.sh("echo part >part.py && git add part.py && git commit -q -m 'a part'", { at: change });
    c.sh("pnpm check", { at: change });
    // Landed as one commit on a main that has not moved: another commit, the same tree.
    c.sh("git merge -q --squash change && git commit -q -m 'a part, as it landed'");
    expect(c.sh("git rev-parse HEAD").out).not.toBe(c.sh("git rev-parse HEAD", { at: change }).out);
    expect(c.sh("pnpm check").out).toMatch(PASSED);
    expect(c.suites()).toEqual([change]);

    c.sh("echo other >other.py && git add other.py && git commit -q -m 'main moves'");
    c.sh("pnpm check");
    expect(c.suites()).toEqual([change, c.root]);
  });

  it("runs the documents' tests alone where only documents changed since a pass, and everything where agpl/'s did, which is the engine's source", () => {
    const c = checkout();
    c.sh("pnpm check");
    c.sh("mkdir agpl && echo one >README.md && git add -A && git commit -q -m 'a document'");
    expect(c.sh("pnpm check").status).toBe(0);
    expect(c.stages().flat()).toEqual(["test:docs"]);
    expect(c.sh("pnpm check").out).toMatch(PASSED);
    c.sh("echo two >agpl/README.md && git add -A && git commit -q -m 'the notice of the source'");
    c.sh("pnpm check");
    expect(c.stages().flat().sort()).toEqual(["knip", "test", "test:browser", "typecheck"]);
  });

  it("runs everything where a document changed with code", () => {
    const c = checkout();
    c.sh("pnpm check");
    c.sh("echo one >README.md && echo part >part.py && git add -A && git commit -q -m 'a part and its document'");
    c.sh("pnpm check");
    expect(c.stages().flat().sort()).toEqual(["knip", "test", "test:browser", "typecheck"]);
  });
});
