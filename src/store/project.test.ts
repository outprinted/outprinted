import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { captureDir, replaceDir } from "./files";
import { filesDir, RENDER, storeDir, storeFiles, sweepRenderCopies, withProject } from "./project";
import { renderProgram } from "../engine/build/runner";

/**
 * A project's files are stored in the documents' repository as a tree, read
 * back whole under the same id, and put on disk as plain files for a render.
 */
let n = 0;
const doc = () => `files-${Date.now()}-${n++}`;

describe("a project's files", () => {
  it("are stored, read back by a fresh process, put on disk and rendered whole", async () => {
    // A library of a few hundred files, and the program's own helper beside it.
    const library = Array.from({ length: 300 }, (_, i): [string, Uint8Array] => [`lib/notes/${i}.txt`, new TextEncoder().encode(`note ${i}\n`)]);
    const files = new Map([...library, ["lib/brick.py", new TextEncoder().encode("from build123d import Box\ndef brick():\n    return Box(4, 4, 4)\n")], ["part.py", new TextEncoder().encode("from lib.brick import brick\ndef part():\n    return brick()\n")]]);
    const id = (await storeFiles(doc(), files))!;
    expect(id).toMatch(/^[0-9a-f]{64}$/);
    // Read by a fresh module, as after a restart: nothing cached.
    vi.resetModules();
    const fresh = await import("./project");
    const back = await fresh.filesOf(id);
    expect([...back.keys()].sort()).toEqual([...files.keys()].sort());
    expect(Buffer.from(back.get("lib/brick.py")!).equals(Buffer.from(files.get("lib/brick.py")!))).toBe(true);
    const dir = (await fresh.filesDir(id))!;
    expect(readFileSync(join(dir, "part.py"), "utf8")).toBe(new TextDecoder().decode(files.get("part.py")));
    const r = await withProject({ filesId: id }, () => renderProgram("from ocp_vscode import show\nfrom part import part\n\nshow(part())\n", { format: "objects" }));
    expect(r.ok, r.errors.join("\n")).toBe(true);
  });

  it("are one id for the same content, whichever document stores them", async () => {
    const files = new Map([["a.txt", new TextEncoder().encode("same")]]);
    expect(await storeFiles(doc(), files)).toBe(await storeFiles(doc(), files));
    expect(await storeFiles(doc(), new Map())).toBeUndefined();
  });

  it("leave a nested .git folder out, keep the files beside it, and refuse a link", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cad-capture-"));
    replaceDir(dir, "main.py", "show(Box(1, 1, 1))", new Map([["lib/part.py", new TextEncoder().encode("SIZE = 2")]]));
    mkdirSync(join(dir, "lib", ".git"));
    writeFileSync(join(dir, "lib", ".git", "HEAD"), "ref: refs/heads/main\n");
    const { code, paths } = captureDir(dir, "main.py");
    expect(code).toBe("show(Box(1, 1, 1))");
    expect(paths).toEqual(["lib/part.py"]);
    const id = (await storeDir(doc(), dir, paths))!;
    expect(readFileSync(join((await filesDir(id))!, "lib", "part.py"), "utf8")).toBe("SIZE = 2");
    const elsewhere = mkdtempSync(join(tmpdir(), "cad-elsewhere-"));
    // On Windows a junction, the link to a folder made there without an administrator's right.
    symlinkSync(elsewhere, join(dir, "linked"), "junction");
    expect(() => captureDir(dir, "main.py")).toThrow(/linked is a symbolic link/);
  });

  it("refuse a path with a control character", async () => {
    await expect(storeFiles(doc(), new Map([["a\nb.txt", new Uint8Array()]]))).rejects.toThrow(/control character/);
  });

  it("materializes render copies in a per-user 0700 directory with read-only files and sweeps expired read-only copies cleanly", async () => {
    const id = (await storeFiles(doc(), new Map([["sub/helper.py", new TextEncoder().encode("VALUE = 42\n")]])))!;
    const dir = (await filesDir(id))!;
    const file = join(dir, "sub", "helper.py");
    expect(readFileSync(file, "utf8")).toBe("VALUE = 42\n");

    if (process.platform !== "win32") {
      const uid = process.getuid?.();
      expect(RENDER).toContain(`cad-projects-${uid}`);
      const rootStat = statSync(RENDER);
      expect(rootStat.mode & 0o777).toBe(0o700);
      expect(rootStat.uid).toBe(uid);
      expect(statSync(file).mode & 0o777).toBe(0o444);
      expect(() => writeFileSync(file, "corrupted")).toThrow();
    }

    // Second lookup refreshes mtime on the read-only cached directory cleanly.
    expect(await filesDir(id)).toBe(dir);

    // Backdate only this test's copy so sweeping never deletes other parallel workers' active render copies.
    const ancient = new Date(Date.now() - 24 * 60 * 60_000);
    utimesSync(dir, ancient, ancient);
    sweepRenderCopies(Date.now() - 12 * 60 * 60_000);
    expect(existsSync(dir)).toBe(false);
  });
});
