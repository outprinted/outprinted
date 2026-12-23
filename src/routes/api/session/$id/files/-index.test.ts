import { describe, expect, it, vi } from "vitest";
import { block, py } from "../../../../../cad/build123d/programs.testing";
import { getSession, mutateCode } from "../../../../../document/session";
import { installed } from "../../../../../testing/restart";
import { cannotRender } from "../../../../../engine/build/runner";
import { changeFiles, standing } from "../../../../../commands/draft";
import { filesOf } from "../../../../../store/project";
import { HANDLERS } from "./index";

// A project of a megabyte, so a file too large for one is still a small file.
vi.hoisted(() => {
  process.env.APP_MAX_PROJECT_MB = "1";
});

// Whether anything renders here is the box's to say, which the plugins answer: installed before it is asked, as the file is collected.
await installed();

/**
 * The Files tab's upload and rename, through the files route as the server
 * calls it (the leading "-" keeps this file from being taken for a route).
 */
const rename = (id: string, from: string, to: string) => HANDLERS.PATCH({ params: { id }, request: new Request(`http://app.test/api/session/${id}/files?path=${encodeURIComponent(from)}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ to }) }) });
const upload = (id: string, name: string, bytes: Uint8Array) => {
  const form = new FormData();
  form.append("file", new File([bytes as BlobPart], name));
  return HANDLERS.POST({ params: { id }, request: new Request(`http://app.test/api/session/${id}/files`, { method: "POST", body: form }) });
};

describe("a file uploaded", () => {
  it("is refused in words where the project cannot hold it, and the next upload is taken as though it had not been sent", async () => {
    const id = `upload-${Date.now()}`;
    const kib = (n: number) => new Uint8Array(n * 1024).fill(n % 251);
    // A document with nothing built yet: what it is sent joins its workspace, as unbuilt work.
    expect(await (await upload(id, "a.bin", kib(600))).json()).toEqual({ ok: true, saved: "draft", paths: ["assets/a.bin"] });
    const over = await upload(id, "b.bin", kib(601));
    expect([over.status, await over.json()]).toEqual([400, { ok: false, error: expect.stringMatching(/^the project cannot be saved: .*1 MB/) }]);
    expect(await (await upload(id, "c.txt", kib(1))).json()).toEqual({ ok: true, saved: "draft", paths: ["assets/c.txt"] });
    expect([...(await standing(await getSession(id))).files.keys()].sort()).toEqual(["assets/a.bin", "assets/c.txt"]);
  });

  it("from the message box, which keeps every name a message gave, is named anew past a dot that begins it, and refused in words for a newline in its name", async () => {
    const id = `upload-unique-${Date.now()}`;
    const sent = (name: string) => {
      const form = new FormData();
      form.set("dir", "assets");
      form.set("unique", "1");
      form.append("file", new File(["x"], name));
      return HANDLERS.POST({ params: { id }, request: new Request(`http://app.test/api/session/${id}/files`, { method: "POST", body: form }) });
    };
    expect((await (await sent(".gitignore")).json()).paths).toEqual(["assets/.gitignore"]);
    expect((await (await sent(".gitignore")).json()).paths).toEqual(["assets/.gitignore-2"]);
    // As a browser sends a name a disk may hold, "%0A" in the form, read back as a newline.
    const refused = await sent("front\nview.pdf");
    expect([refused.status, await refused.json()]).toEqual([400, { ok: false, error: expect.stringContaining("a path with a control character") }]);
  });
});

describe.skipIf(!!cannotRender())("a file renamed", () => {
  it("is refused where another file took the name first, however close together the two are, and both files are kept", async () => {
    const id = `rename-${Date.now()}`;
    const s = await getSession(id);
    await mutateCode(s, () => py(`show(${block(10)})`), "write program");
    const bytes = (text: string) => new TextEncoder().encode(text);
    await changeFiles(s, { add: new Map([["assets/a.txt", bytes("A")], ["assets/b.txt", bytes("B")]]) }, "add assets/a.txt, assets/b.txt");
    const answers = await Promise.all([rename(id, "assets/a.txt", "assets/c.txt"), rename(id, "assets/b.txt", "assets/c.txt")]);
    expect(answers.map((r) => r.status).sort()).toEqual([200, 409]);
    const kept = [...(await filesOf(s.filesId)).values()].map((body) => new TextDecoder().decode(body));
    expect(kept.sort()).toEqual(["A", "B"]);
  });

  it("is refused in words where its new name is a folder, or under a file, whether the document has a version or unbuilt work", async () => {
    const bytes = (text: string) => new TextEncoder().encode(text);
    const project = new Map([["lib/x.h", bytes("X")], ["notes.txt", bytes("N")], ["a.txt", bytes("A")]]);
    const versioned = await getSession(`clash-${Date.now()}`);
    await mutateCode(versioned, () => py(`show(${block(10)})`), "write program");
    const unbuilt = await getSession(`clash-draft-${Date.now()}`);
    for (const s of [versioned, unbuilt]) {
      expect(await changeFiles(s, { add: project }, "add files")).not.toHaveProperty("refused");
      for (const to of ["lib", "notes.txt/a.txt"]) {
        const r = await rename(s.id, "a.txt", to);
        expect([r.status, await r.json()]).toEqual([400, { ok: false, error: expect.stringMatching(/^the project cannot be saved: .*both a file and .*folder/) }]);
      }
      expect([...(await standing(s)).files.keys()].sort()).toEqual(["a.txt", "lib/x.h", "notes.txt"]);
    }
  });
});
