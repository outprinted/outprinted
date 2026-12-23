import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { block, py } from "../cad/build123d/programs.testing";
import { getSession } from "../document/session";
import { cannotRender } from "../engine/build/runner";
import { installed } from "../testing/restart";
import { openShared, readShared } from "./open";
import { standing } from "./draft";
import { accountNow, signOut, startSignIn } from "./site";
import { standInSite } from "./site.testing";

await installed();

const site = await standInSite();
afterAll(() => site.close());
beforeEach(() => vi.stubEnv("APP_SITE", site.origin));

async function signIn() {
  const started = await startSignIn();
  if ("refused" in started) throw new Error(started.refused);
  site.approve();
  await vi.waitFor(() => expect(accountNow().name).toBe("Ada"), { timeout: 5000 });
}

const LOGO = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]).toString("base64");
site.seedPart({
  id: "k7Qx2mRb9a",
  name: "Shared block",
  author: "Grace",
  program: { format: 1, files: [{ path: "main.py", text: py(`from parts import size\nshow(${block("size")})`) }, { path: "parts.py", text: "size = 12\n" }, { path: "assets/logo.png", base64: LOGO }] },
});
site.seedPart({ id: "Wm3nPq7RsT", name: "Nosy", author: "Mallory", program: { format: 1, files: [{ path: "main.py", text: py(`import requests\nshow(${block(5)})`) }] } });

describe("reading a shared part", () => {
  it("asks to sign in first, then reads it by its link with what its code reaches, and changes nothing here", async () => {
    await signOut();
    expect(await readShared(`${site.origin}/p/k7Qx2mRb9a`)).toEqual({ refused: `sign in to ${new URL(site.origin).host} first`, signIn: true });
    await signIn();
    const read = await readShared(`${site.origin}/p/k7Qx2mRb9a`);
    if ("refused" in read) throw new Error(read.refused);
    expect(read).toMatchObject({ id: "k7Qx2mRb9a", page: `${site.origin}/p/k7Qx2mRb9a`, author: "Grace", part: { name: "Shared block" }, reaches: { draws: ["build123d", "ocp_vscode"], files: [], internet: [], programs: [], hidden: [], missing: [] } });
    expect(read.picture).toMatch(/^data:image\/png;base64,/);
    expect(site.parts.get("k7Qx2mRb9a")!.opened).toBe(0);

    const nosy = await readShared("Wm3nPq7RsT");
    if ("refused" in nosy) throw new Error(nosy.refused);
    expect(nosy.reaches?.internet).toEqual(["requests"]);
  });

  it("refuses what is no link to a part, and a part the site has not", async () => {
    expect(await readShared("bracket")).toEqual({ refused: `that is not a link to a part on ${new URL(site.origin).host}` });
    expect(await readShared("https://example.com/p/zzzzzzzzzz")).toEqual({ refused: `${new URL(site.origin).host} has no part at that link: it may have been taken down` });
  });
});

describe.skipIf(cannotRender())("opening a shared part", () => {
  it("makes a new document of the files read while signed in, built, its author credited, and tells the site", async () => {
    await signIn();
    expect(await openShared("Ab3dEf7hJk", "")).toEqual({ refused: "it was not read here first: open its link again" });
    const read = await readShared("k7Qx2mRb9a");
    if ("refused" in read) throw new Error(read.refused);
    expect(await openShared("k7Qx2mRb9a", "0".repeat(64))).toEqual({ refused: "it was read again since, and changed: look at it again before you open it" });
    const opened = await openShared("k7Qx2mRb9a", read.digest);
    if ("refused" in opened) throw new Error(opened.refused);
    expect(opened.error).toBeUndefined();
    const s = await getSession(opened.id);
    expect(s.title).toBe("Shared block");
    expect(s.history).toHaveLength(1);
    expect(s.report).toMatchObject({ ok: true, volume: expect.closeTo(12 ** 3, 3) });
    const { code, files } = await standing(s);
    expect(code).toContain("from parts import size");
    expect([...files.keys()].sort()).toEqual(["SOURCES.md", "assets/logo.png", "parts.py"]);
    expect(Buffer.from(files.get("assets/logo.png")!).toString("base64")).toBe(LOGO);
    expect(new TextDecoder().decode(files.get("SOURCES.md"))).toBe(`- Opened from ${site.origin}/p/k7Qx2mRb9a: "Shared block" by Grace, CC BY 4.0 (https://creativecommons.org/licenses/by/4.0/).\n`);
    await vi.waitFor(() => expect(site.parts.get("k7Qx2mRb9a")!.opened).toBe(1));
  });
});
