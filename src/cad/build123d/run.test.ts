import { constants } from "node:os";
import { describe, expect, it, vi } from "vitest";
import { refusal, type Run, said, setupHint } from "./run";

const baseRun = (over: Partial<Run> = {}): Run => ({
  end: "exited",
  code: 0,
  stderr: "",
  output: new Uint8Array([1, 2, 3]),
  ms: 12,
  folders: /(?!)/,
  timeoutMs: 30_000,
  ...over,
});

describe("parsing build123d runner output", () => {
  it("quotes the offending line of main.py for Python errors and classifies out-of-memory", () => {
    const code = "a = 1\nb = 1 / 0\n";
    const err = said(code, baseRun({ output: null, code: 1, stderr: `ERROR: ${JSON.stringify({ file: "main.py", line: 2, message: "ZeroDivisionError: division by zero" })}\n` }));
    expect(err.ok).toBe(false);
    expect(err.errors).toEqual(["ZeroDivisionError: division by zero, at line 2: `b = 1 / 0`"]);
    expect(err.diagnostics[0]).toMatchObject({ code: "python-error", line: 2, severity: "error" });

    const oom = said(code, baseRun({ output: null, code: 1, stderr: `ERROR: ${JSON.stringify({ message: "MemoryError: out of memory" })}\n` }));
    expect(oom.diagnostics[0]?.code).toBe("out-of-memory");
  });

  it("caps warnings at 100 and reports the unlisted remainder", () => {
    const lines = Array.from({ length: 105 }, (_, i) => `WARNING: ${JSON.stringify({ message: `warn ${i}` })}`).join("\n");
    const res = said("x = 1\n", baseRun({ stderr: `${lines}\n` }));
    expect(res.ok).toBe(true);
    expect(res.warnings).toHaveLength(100);
    expect(res.diagnostics.at(-1)?.message).toBe("5 more warnings, not listed");
  });

  it("explains silent exits (SIGKILL and sys.exit)", () => {
    const killed = said("x = 1\n", baseRun({ output: null, code: null, signal: constants.signals.SIGKILL }));
    expect(killed.errors[0]).toContain("SIGKILL");
    const exited = said("x = 1\n", baseRun({ output: null, code: 0 }));
    expect(exited.errors[0]).toContain("exit 0");
  });

  it("recognizes top-level user AssertionError refusals and ignores library assertions", () => {
    expect(refusal(["AssertionError: wall must be positive, at line 5: `assert wall > 0`"])).toEqual({ why: "wall must be positive", line: 5 });
    expect(refusal(["AssertionError: wall must be positive"])).toEqual({ why: "wall must be positive" });
    expect(refusal(["AssertionError in build123d/shapes.py: bad face, at line 5: `Box(0, 1, 1)`"])).toBeUndefined();
    expect(refusal(["ValueError: width must be > 0, at line 3"])).toBeUndefined();
  });

  it("hides pnpm setup instructions when running inside the desktop app", () => {
    vi.stubEnv("APP_DESKTOP", "http://127.0.0.1:43210");
    try {
      expect(setupHint()).not.toContain("pnpm");
      const silent = said("x = 1\n", baseRun({ output: null, code: null }));
      expect(silent.errors[0]).not.toContain("pnpm");
      expect(silent.errors[0]).toContain("restart the app");
    } finally {
      vi.unstubAllEnvs();
    }
    expect(setupHint()).toContain("pnpm setup:build123d");
    const devSilent = said("x = 1\n", baseRun({ output: null, code: null }));
    expect(devSilent.errors[0]).toContain("pnpm setup:build123d");
  });
});
