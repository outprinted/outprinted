import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * A test run is inside the one memory cap every run on the machine shares
 * (scripts/capped.sh): what a command run through it reads of its own
 * cgroup, started from a scope of its own outside the cap, as a run started
 * by hand is. Where the machine has no user systemd with the memory
 * controller delegated to it, there is no cap to hold.
 */
const ROOT = join(import.meta.dirname, "..");
const uid = process.getuid?.();
const controllers = (() => {
  try {
    return readFileSync(`/sys/fs/cgroup/user.slice/user-${uid}.slice/user@${uid}.service/cgroup.controllers`, "utf8");
  } catch {
    return "";
  }
})();

describe.skipIf(!controllers.split(/\s+/).includes("memory"))("scripts/capped.sh", () => {
  it("runs a command in the one slice every test run shares, its memory capped below the machine's", () => {
    const group = execFileSync("systemd-run", ["--user", "--scope", "--quiet", "bash", "scripts/capped.sh", "cat", "/proc/self/cgroup"], { cwd: ROOT, encoding: "utf8" }).trim();
    const slice = /^0::(.*\/cad-tests\.slice)\/[^/]+\.scope$/.exec(group)?.[1];
    expect(slice, group).toBeDefined();
    const max = Number(readFileSync(`/sys/fs/cgroup${slice}/memory.max`, "utf8"));
    const total = Number(/^MemTotal:\s+(\d+) kB$/m.exec(readFileSync("/proc/meminfo", "utf8"))![1]) * 1024;
    expect(max).toBeGreaterThan(0);
    expect(max).toBeLessThan(total);
  });
});
