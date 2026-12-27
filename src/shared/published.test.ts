import { describe, expect, it } from "vitest";
import { isStepFile, publishedIdOf, readPublishedPart, readPublishedProgram, safeProjectPath } from "./published";

const part = { format: 2, name: " Scroll chuck ", size: [131.2, 132.5, 49.4], pieces: 8, filaments: ["#2F3640"], listed: true, license: "cc-by-4.0", sliders: [{ name: "body_d", heading: "Chuck body diameter", value: "100 mm", range: "96 to 110 mm" }], app: "0.2.0" };

describe("readPublishedPart", () => {
  it("takes a part.json the app writes, trimmed and lowercased", () => {
    expect(readPublishedPart(JSON.stringify(part))).toEqual({ ...part, name: "Scroll chuck", filaments: ["#2f3640"] });
  });

  it("refuses one that says anything else", () => {
    for (const bad of [{ format: 1 }, { license: "mine" }, { size: [1, 2] }, { pieces: 0 }, { filaments: ["red"] }, { request: "" }, { sliders: [{ name: "x" }] }]) {
      expect(readPublishedPart(JSON.stringify({ ...part, ...bad }))).toBeUndefined();
    }
    expect(readPublishedPart("not json")).toBeUndefined();
  });
});

describe("readPublishedProgram", () => {
  it("takes a program with main.py, its files at safe paths", () => {
    const program = { format: 1, files: [{ path: "main.py", text: "from build123d import *" }, { path: "assets/logo.png", base64: "iVBORw0KGgo=" }] };
    expect(readPublishedProgram(JSON.stringify(program))).toEqual(program);
  });

  it("refuses one without main.py, with a path out of its folder, a file twice, Python that is not text, or compiled code", () => {
    for (const files of [
      [{ path: "lib.py", text: "" }],
      [{ path: "main.py", text: "" }, { path: "../x.py", text: "" }],
      [{ path: "main.py", text: "" }, { path: "main.py", text: "" }],
      [{ path: "main.py", text: "", base64: "" }],
      [{ path: "main.py", base64: "AAAA" }],
      [{ path: "main.py", text: "" }, { path: "lib.PY", base64: "AAAA" }],
      [{ path: "main.py", text: "" }, { path: "sim.js", base64: "ZXhwb3J0IGZ1bmN0aW9uIHN0ZXAoKSB7fQ==" }],
      [{ path: "main.py", text: "" }, { path: "helper.mjs", base64: "AAAA" }],
      [{ path: "main.py", text: "" }, { path: "util.cjs", base64: "AAAA" }],
      [{ path: "main.py", text: "" }, { path: "sim.ts", base64: "AAAA" }],
      [{ path: "main.py", text: "" }, { path: "fast.so", base64: "AAAA" }],
      [{ path: "main.py", text: "" }, { path: "__pycache__/lib.cpython-313.pyc", base64: "AAAA" }],
      [{ path: "main.py", text: "" }, { path: "logo.png", base64: "not base64!" }],
    ]) expect(readPublishedProgram(JSON.stringify({ format: 1, files }))).toBeUndefined();
  });
});

describe("paths and links", () => {
  it("holds a project path inside its folder", () => {
    expect(["main.py", "gridfinity/bins.py", "assets/a b.png"].map(safeProjectPath)).toEqual([true, true, true]);
    expect(["/etc/passwd", "../x", "a/../b", "C:/x", ".git/config", "a\\b", ""].map(safeProjectPath)).toEqual([false, false, false, false, false, false, false]);
  });

  it("reads a part's id from its link, pasted any way", () => {
    expect(publishedIdOf("https://example.com/p/k7Qx2mRb9a")).toBe("k7Qx2mRb9a");
    expect(publishedIdOf("example.com/p/k7Qx2mRb9a?x=1")).toBe("k7Qx2mRb9a");
    expect(publishedIdOf("k7Qx2mRb9a")).toBe("k7Qx2mRb9a");
    expect(publishedIdOf("https://example.com/p/k7Qx2mRb9O")).toBeUndefined();
  });

  it("checks the ISO 10303-21 header of a STEP file", () => {
    const enc = (s: string) => new TextEncoder().encode(s);
    expect(isStepFile(enc("ISO-10303-21;\nHEADER;\nENDSEC;\n"))).toBe(true);
    expect(isStepFile(enc("\uFEFF  ISO-10303-21;\n"))).toBe(true);
    expect(isStepFile(enc("solid cube\n"))).toBe(false);
    expect(isStepFile(enc("ISO-10303"))).toBe(false);
  });
});
