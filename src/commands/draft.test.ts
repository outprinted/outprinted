import { describe, expect, it, vi } from "vitest";
import { getSession, mutateCode } from "../document/session";
import { readOutput } from "../engine/build/outputs";
import { buildPart } from "../cad/kind.testing";
import { cannotRender, outputKey } from "../engine/build/runner";
import { block, py } from "../cad/build123d/programs.testing";
import * as box from "../engine/build/box";
import { isStale } from "../engine/build/state";
import { addFiles, changeFiles, openWorkspace, panelEdit } from "./draft";
import * as files from "../store/files";
import { filesOf } from "../store/project";
import { installed } from "../testing/restart";

// Whether anything renders here is the box's to say, which the plugins answer: installed before it is asked, as the file is collected.
await installed();

/** Files added to a document from outside its workspace (draft.ts changeFiles): each a version, built only where the file can change the part. */
let n = 0;
const doc = () => `draft-${Date.now()}-${n++}`;

describe.skipIf(cannotRender())("files added from outside the workspace", () => {
  it("adds a file at a new path as a version of the build on screen, rendering nothing; a file replaced, or the steps the report reads, are built", async () => {
    const s = await getSession(doc());
    expect((await mutateCode(s, () => py(`echo(pull_at=5)\nshow(${block(10)})`), "write program")).ok).toBe(true);
    const echoed = { code: "echo", message: "echo: pull_at = 5" };
    expect(s.report?.diagnostics).toContainEqual(expect.objectContaining(echoed));
    const photo = (n: number) => new Uint8Array([0xff, 0xd8, 0xff, n]);
    // Every build is a job for the box: counting its jobs counts the renders.
    const renders = vi.spyOn(box, "run");
    try {
      expect(await changeFiles(s, { add: new Map([["assets/photo.jpg", photo(1)]]) }, "add assets/photo.jpg")).toEqual({ saved: "version" });
      expect(renders).not.toHaveBeenCalled();
      expect(s.history.at(-1)).toMatchObject({ label: "add assets/photo.jpg", filesId: s.filesId });
      expect((await filesOf(s.filesId)).has("assets/photo.jpg")).toBe(true);
      expect(isStale(s)).toBe(false);
      expect(s.report).toMatchObject({ ok: true, volume: expect.closeTo(1000, 6) });
      // The build's run is kept under the new project's name too: after a restart it is read, not built.
      await vi.waitFor(async () => expect(await readOutput((await outputKey(s.code, s.filesId))!, "objects")).not.toBeNull());
      expect((await buildPart({ code: s.code, filesId: s.filesId })).report.volume).toBeCloseTo(1000, 6);
      expect(renders).not.toHaveBeenCalled();

      // A file replaced may be one the program reads.
      expect(await changeFiles(s, { add: new Map([["assets/photo.jpg", photo(2)]]) }, "replace assets/photo.jpg")).toEqual({ saved: "version" });
      expect(renders).toHaveBeenCalledTimes(1);
      // The steps are read wherever they are, named or not: a value they show is no longer the program's own echo.
      expect(await changeFiles(s, { add: new Map([["how-to-print.md", new TextEncoder().encode("# Pull the tab at {pull_at} mm\n")]]) }, "add how-to-print.md")).toEqual({ saved: "version" });
      expect(s.report?.diagnostics).not.toContainEqual(expect.objectContaining(echoed));
    } finally {
      renders.mockRestore();
    }
  });

  it("refuses a file into a folder git keeps for itself, or under a name longer than a disk takes, in words, keeping nothing", async () => {
    const s = await getSession(doc());
    expect((await mutateCode(s, () => py(`show(${block(10)})`), "write program")).ok).toBe(true);
    const before = s.history.length;
    const long = `${"é".repeat(130)}.txt`;
    for (const [path, why] of [...[".git/config", "assets/.GIT/x.png", ".git./x"].map((p) => [p, `a path git keeps for itself (${p})`]), [`assets/${long}`, `a name longer than 255 bytes (${long.slice(0, 60)}…)`]]) {
      expect(await changeFiles(s, { add: new Map([[path, new Uint8Array([1])]]) }, `add ${path}`)).toEqual({ refused: `not a file of the project: ${why}` });
    }
    expect(s.history).toHaveLength(before);
  });

  it("names files of one name sent at once, each kept under a name of its own, by the project as each lands", async () => {
    const s = await getSession(doc());
    await mutateCode(s, () => py(`show(${block(10)})`), "write program");
    const sent = ["first", "second", "third"];
    const added = await Promise.all(sent.map((body) => addFiles(s, [{ name: "image.png", bytes: new TextEncoder().encode(body) }], { unique: true })));
    const files = await filesOf(s.filesId);
    expect(added.map((r) => ("paths" in r ? r.paths[0] : r.refused)).sort()).toEqual(["assets/image-2.png", "assets/image-3.png", "assets/image.png"]);
    expect([...files.values()].map((b) => new TextDecoder().decode(b)).sort()).toEqual(sent);
  });

  it("syncs an open workspace at most once during panelEdit", async () => {
    const s = await getSession(doc());
    expect((await mutateCode(s, () => py(`show(${block("size")})`, "size = 10  # [5:20]"), "write program")).ok).toBe(true);
    await openWorkspace(s);
    const capture = vi.spyOn(files, "captureDir");
    try {
      const made = await panelEdit(s, [{ op: "set", name: "size", value: 15 }]);
      expect("superseded" in made ? made : made.r).toMatchObject({ ok: true });
      expect(capture).toHaveBeenCalledTimes(1);
    } finally {
      capture.mockRestore();
    }
  });
});
