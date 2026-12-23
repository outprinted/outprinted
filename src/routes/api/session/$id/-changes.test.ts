import { describe, expect, it } from "vitest";
import { getSession, mutateCode } from "../../../../document/session";
import { changeFiles } from "../../../../commands/draft";
import { cannotRender } from "../../../../engine/build/runner";
import { HANDLERS as DocumentHandlers } from "./document";
import { HANDLERS as ChangesHandlers } from "./changes";
import { installed } from "../../../../testing/restart";
import { block, py } from "../../../../cad/build123d/programs.testing";

// Whether anything renders here is the box's to say, which the plugins answer: installed before it is asked, as the file is collected.
await installed();

/**
 * What each version changed, as History asks the changes route for it (the
 * leading "-" keeps this file from being taken for a route): a setting
 * turned on the panel, files added beside the program — one of text, its
 * lines counted, and a picture, not — a setting added and one taken out by
 * an edit of the program, and a file taken out, each read from the two
 * versions as they are stored.
 */
const edit = (id: string, body: unknown) => DocumentHandlers.POST({ params: { id }, request: new Request(`http://app.test/api/session/${id}/document`, { method: "POST", body: JSON.stringify(body) }) });
const changes = async (id: string) => (await (await ChangesHandlers.GET({ params: { id }, request: new Request(`http://app.test/api/session/${id}/changes`) })).json()).changes;

const PROGRAM = py(`show(${block("size")} - Pos(wall, wall, wall) * ${block("size")})`, 'size = 60  # [30:1:120]\nwall = 2  # [1:0.5:5]\nlabel = "box"');
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]);

describe.skipIf(!!cannotRender())("what each version changed", () => {
  it("says each setting from → to, added and taken out, and each file with its lines where it is text", async () => {
    const s = await getSession(`changes-route-${Date.now()}`);
    await mutateCode(s, () => PROGRAM, "write_file main.py");
    expect((await edit(s.id, { op: "edit", edits: [{ op: "set", name: "wall", value: 3 }] })).status).toBe(200);
    await changeFiles(s, { add: new Map([["notes.md", new TextEncoder().encode("# Print\n\nFlat side down.\n")], ["assets/photo.png", PNG]]) }, "add notes and a photo");
    await mutateCode(s, (code) => code.replace('label = "box"\n', "height = 10  # [5:1:20]\n").replace(`show(${block("size")}`, `show(${block("size", "size", "height")}`), "edit_file main.py");
    await changeFiles(s, { remove: ["notes.md"] }, "delete notes.md");
    // A turn finer than four decimals, which the words of a value round away.
    expect((await edit(s.id, { op: "edit", edits: [{ op: "set", name: "wall", value: 3.00001 }] })).status).toBe(200);

    expect(await changes(s.id)).toEqual([
      null,
      { settings: [{ name: "wall", from: "2", to: "3" }], files: [{ path: "main.py", was: "changed", lines: { added: 1, removed: 1 } }] },
      { settings: [], files: [{ path: "assets/photo.png", was: "added" }, { path: "notes.md", was: "added", lines: { added: 3, removed: 0 } }] },
      { settings: [{ name: "height", to: "10" }, { name: "label", from: '"box"' }], files: [{ path: "main.py", was: "changed", lines: { added: 2, removed: 2 } }] },
      { settings: [], files: [{ path: "notes.md", was: "removed", lines: { added: 0, removed: 3 } }] },
      { settings: [{ name: "wall", from: "3", to: "3.00001" }], files: [{ path: "main.py", was: "changed", lines: { added: 1, removed: 1 } }] },
    ]);

    // One version against the one before, as Changes shows it: its lines, and the two builds compared (the import's).
    const { compared } = await (await ChangesHandlers.GET({ params: { id: s.id }, request: new Request(`http://app.test/api/session/${s.id}/changes?version=4`) })).json();
    const bottom = (height: string) => `show(${block("size", "size", height)} - Pos(wall, wall, wall) * ${block("size")})`;
    expect(compared.patches).toEqual([
      { path: "main.py", hunks: [{ before: 3, after: 3, lines: [" ", " size = 60  # [30:1:120]", " wall = 3  # [1:0.5:5]", '-label = "box"', "+height = 10  # [5:1:20]", " ", `-${bottom("size")}`, `+${bottom("height")}`] }] },
    ]);
    expect(compared.builds.lines[0]).toMatch(/^Volume: #4 .+ mm³, #3 .+ mm³ \(−.+ mm³\)\.$/);
    expect(compared.builds.lines).toContainEqual(expect.stringMatching(/^Taken out — material #3 has and #4 lacks, largest first: /));
    expect(compared.builds.picture.dataUrl).toMatch(/^data:image\/png;base64,/);
    // Files beside the program build nothing new.
    const same = await (await ChangesHandlers.GET({ params: { id: s.id }, request: new Request(`http://app.test/api/session/${s.id}/changes?version=3`) })).json();
    expect(same.compared.builds.lines).toEqual([expect.stringMatching(/^#3 builds the same as #2, within .+ mm\.$/)]);
  });

  it("says why two builds are not compared where a version's build, no longer kept, does not build again", async () => {
    const { sweepBlobs } = await import("../../../../store/blobs");
    const s = await getSession(`changes-gone-${Date.now()}`);
    // A program that builds until a moment and not after, as one an earlier release built and this one does not.
    const until = Math.ceil(Date.now() / 1000) + 2;
    await mutateCode(s, () => `import time\n${py(`if time.time() > ${until}:\n    raise RuntimeError("built until ${until}")\nshow(${block(10)})`)}`, "write_file main.py");
    const first = s.shown!.output;
    await mutateCode(s, () => py(`show(${block(20)})`), "write_file main.py");
    // Until the program's clock, whole seconds, reads past it: by the wall clock, asked again after each wait, which may be set back meanwhile (WSL's is, some 50 ms every 30 s), and a quarter second more for one set back as it starts.
    const past = (until + 1) * 1000 + 250;
    while (Date.now() < past) await new Promise((resolve) => setTimeout(resolve, past - Date.now()));
    // A week later, the version's build is kept no more, as outputs.ts sweepOutputs lets it go: that one alone, since every test file of the run keeps its builds in the one store, and a sweep of it all took theirs.
    await sweepBlobs("outputs", Date.now() + 8 * 24 * 60 * 60 * 1000, (name) => name.split(".")[0] !== first);
    const { compared } = await (await ChangesHandlers.GET({ params: { id: s.id }, request: new Request(`http://app.test/api/session/${s.id}/changes?version=2`) })).json();
    expect(compared.builds).toEqual({ lines: [expect.stringMatching(new RegExp(`^#1 does not build again \\(RuntimeError: built until ${until}, at line \\d+: .+\\): the two builds are not compared\\.$`))] });
  });
});
