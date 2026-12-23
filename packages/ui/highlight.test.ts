import { describe, expect, it } from "vitest";
import { highlight, language } from "./highlight";

/** The color the tokenizer gave a piece of text, from the spans it emitted. */
function colors(html: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const [, color, text] of html.matchAll(/<span style="color:(#[0-9A-Fa-f]+)">([^<]*)<\/span>/g)) out.set(text.trim(), color);
  return out;
}

describe("language", () => {
  it("maps the tags a fence actually carries, the program's among them, and nothing else", () => {
    expect(language("py")).toBe("python");
    expect(language("PYTHON")).toBe("python");
    expect(language("sh")).toBe("bash");
    expect(language("rust")).toBeUndefined();
    expect(language("ts")).toBeUndefined();
    expect(language(undefined)).toBeUndefined();
  });
});

describe("highlight", () => {
  it("highlights Python, JSON, and Bash synchronously and escapes HTML", () => {
    const python = colors(highlight('import math\ndef box(n=10):\n    return Box(n)  # <ok>\n', "python"));
    expect(python.get("import")).toBeDefined();
    expect(python.get("def")).toBe(python.get("import"));
    expect(python.get("box")).toBeDefined();
    expect(python.get("Box")).toBeDefined();
    expect(python.get("10")).toBeDefined();
    expect(python.get("import")).not.toBe(python.get("math"));
    expect(highlight("a < b & c > d", "python")).toContain("a &lt; b &amp; c &gt; d");

    const json = colors(highlight('{ "model": "x", "ok": true, "n": 3 }', "json"));
    expect(json.get('"model"')).toBeDefined();
    expect(json.get('"x"')).toBeDefined();
    expect(json.get('"model"')).not.toBe(json.get('"x"'));
    expect(json.get("true")).toBeDefined();
    expect(json.get("3")).toBeDefined();

    const bash = colors(highlight('pnpm dev --port 3000 && echo "$HOME"', "bash"));
    expect(bash.get("pnpm")).toBeDefined();
    expect(bash.get("--port")).toBeDefined();
    expect(bash.get("echo")).toBeDefined();
    expect(bash.get('"$HOME"')).toBeDefined();

    expect(highlight("<plain>", "rust")).toBe("&lt;plain&gt;");
  });
});
