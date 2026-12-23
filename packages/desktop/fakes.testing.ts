import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterAll, onTestFinished } from "vitest";

import { alive } from "./sidecar.ts";

/**
 * The stand-in runtimes a test file starts (fixtures/fake-runtime.mjs), each
 * of which writes its pid into the file's folder (`FAKES_DIR`): every one a
 * test started ended with that test, passed, failed or timed out, its
 * process group and all (the launcher starts it in one of its own), and the
 * file's teardown fails where one is still running, ended then. A test that
 * kills its launcher outright left its runtime running before, for hours,
 * on the app's own port.
 */
const DIR = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "desktop-fakes-"));

/** The pids written, of those still running. */
const running = () => NodeFS.readdirSync(DIR).map(Number).filter(alive);

/** End `pid`, and the process group it leads where it leads one. */
function end(pid: number) {
  for (const target of process.platform === "win32" ? [pid] : [-pid, pid]) {
    try {
      process.kill(target, "SIGKILL");
    } catch {
      // Gone, or no group of its own.
    }
  }
}

afterAll(() => {
  const left = running();
  for (const pid of left) end(pid);
  NodeFS.rmSync(DIR, { recursive: true, force: true });
  if (left.length) throw new Error(`stand-in runtimes outlived their tests: ${left.join(", ")}`);
});

/** What a stand-in runtime of this test's is started with, and its end with the test: called inside a test. */
export function fakes(): Record<string, string> {
  onTestFinished(async () => {
    for (const pid of running()) end(pid);
    for (const deadline = Date.now() + 5_000; running().length && Date.now() < deadline; ) await new Promise((r) => setTimeout(r, 50));
  });
  return { FAKES_DIR: DIR };
}
