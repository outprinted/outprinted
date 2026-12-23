import { describe, expect, it } from "vitest";
import { said } from "../../cad/build123d/run";

/**
 * A run the box ended for printing more than a run may (`overflow`): a failed
 * build that says so, rather than keeping an empty file under its key.
 */
describe("a run ended for printing more than a run may", () => {
  it("is a failed build that says so", () => {
    const r = said("x = 1\n", { end: "overflow", code: null, error: "stderr maxBuffer length exceeded", stderr: 'ECHO: {"args":[{"value":"1"}]}\n'.repeat(3), output: null, ms: 5, timeoutMs: 60_000, folders: /cad-run-[^/\s]*/g });
    expect(r.ok).toBe(false);
    expect(r.errors.join("\n")).toMatch(/printed more than a run may and was stopped/);
    expect(r.errors.join("\n")).not.toMatch(/setup/);
  });
});
