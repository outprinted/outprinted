import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { askForStar } from "./star.ts";

/**
 * The install's question in a terminal of the test's own, with a `gh` and a
 * browser that write down what they were told: the only commands on its PATH.
 */

const APP = { name: "Thing", repo: "https://github.com/some/thing" };

function person({ signedIn = true, stars = true, isTTY = true } = {}) {
  const home = mkdtempSync(join(tmpdir(), "command-star-"));
  onTestFinished(() => {
    rmSync(home, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });
  const bin = join(home, "bin");
  mkdirSync(bin);
  const program = (name: string, does: string) => {
    writeFileSync(join(bin, name), `#!/bin/sh\necho "$@" >> "${home}/${name}"\n${does}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  program("gh", `case "$1" in auth) echo a-token; exit ${signedIn ? 0 : 1};; api) exit ${stars ? 0 : 1};; esac`);
  for (const browser of ["xdg-open", "open"]) program(browser, "");
  vi.stubEnv("PATH", bin);
  vi.stubEnv("TERM", "xterm");
  const input = Object.assign(new PassThrough(), { isTTY });
  const output = Object.assign(new PassThrough(), { isTTY });
  let shown = "";
  output.on("data", (part: Buffer) => (shown += part.toString()));
  const said: string[] = [];
  const due = vi.fn(async () => true);
  const told = (name: string) => (existsSync(join(home, name)) ? readFileSync(join(home, name), "utf8").trim().split("\n") : []);
  return {
    input,
    due,
    said,
    shown: () => shown,
    gh: () => told("gh"),
    opened: () => [...told("xdg-open"), ...told("open")],
    asked: (app: { name: string; repo?: string } = APP) => askForStar(app, due, (line) => void said.push(line), { input, output }),
    answers: async (answer: string) => {
      await vi.waitFor(() => expect(shown).toContain("[y/N]"));
      input.write(answer);
    },
  };
}

describe.skipIf(process.platform === "win32")("the install's question", () => {
  it("stars the repository with the person's gh login on a yes, and shows nothing gh printed", async () => {
    const at = person();
    await Promise.all([at.asked(), at.answers("y\n")]);
    expect(at.shown()).toContain("Star Thing on GitHub with your gh login? It helps others find it. [y/N]");
    expect(at.gh()).toEqual(["auth token --hostname github.com", "api --hostname github.com --method PUT --silent user/starred/some/thing"]);
    expect(at.said).toEqual(["Starred. Thank you!"]);
    expect(at.shown()).not.toContain("a-token");
    expect(at.opened()).toEqual([]);
  });

  it.each([["Enter", "\n"], ["n", "n\n"], ["another word", "yeah no\n"], ["Ctrl+D", "\u0004"], ["Ctrl+C", "\u0003"]])("takes %s for a no, and does nothing", async (_, answer) => {
    const at = person();
    await Promise.all([at.asked(), at.answers(answer)]);
    expect(at.gh()).toEqual(["auth token --hostname github.com"]);
    expect([at.said, at.opened()]).toEqual([[], []]);
  });

  it("takes a minute without an answer for a no, as nobody may be there", async () => {
    const at = person();
    const soon = new AbortController();
    vi.spyOn(AbortSignal, "timeout").mockReturnValue(soon.signal);
    onTestFinished(() => void vi.restoreAllMocks());
    const asked = at.asked();
    await vi.waitFor(() => expect(at.shown()).toContain("[y/N]"));
    soon.abort();
    await asked;
    expect([at.said, at.gh().length]).toEqual([[], 1]);
  });

  it.each([["has no login", { signedIn: false }, "Star Thing on GitHub? It helps"], ["cannot star it", { stars: false }, "with your gh login?"]])("opens the repository on a yes where gh %s", async (_, gh, question) => {
    const at = person(gh);
    await Promise.all([at.asked(), at.answers("YES\n")]);
    expect(at.shown()).toContain(question);
    expect(at.said).toEqual(["Star it at https://github.com/some/thing"]);
    await vi.waitFor(() => expect(at.opened()).toEqual(["https://github.com/some/thing"]));
  });

  it("asks nobody where there is no terminal, or a dumb one, no repository on GitHub, or it was asked before", async () => {
    const piped = person({ isTTY: false });
    await piped.asked();
    const at = person();
    vi.stubEnv("TERM", "dumb");
    await at.asked();
    vi.stubEnv("TERM", "xterm");
    await at.asked({ name: "Thing" });
    await at.asked({ name: "Thing", repo: "https://codeberg.org/some/thing" });
    // None of these is kept as asked.
    expect([piped.due, at.due].map((due) => due.mock.calls.length)).toEqual([0, 0]);
    at.due.mockResolvedValue(false);
    await at.asked();
    expect([piped.shown() + at.shown(), piped.gh(), at.gh()]).toEqual(["", [], []]);
  });
});
