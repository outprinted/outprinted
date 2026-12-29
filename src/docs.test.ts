import { existsSync, readFileSync } from "node:fs";
import { dirname, extname, join, normalize } from "node:path/posix";
import { describe, expect, it } from "vitest";
import { brand } from "./shared/built";
import { repoFiles, ROOT } from "./testing/source";

/**
 * The documents, held to the code and to a size: what they say of a file, a command or a setting has to
 * be there, and none grows without someone deciding so. A new document gets a line here.
 */

/** Every Markdown file of the repository, with the most bytes it may have. */
const MOST: Record<string, number> = {
  "AGENTS.md": 1_800,
  "CLAUDE.md": 100,
  "CONTRIBUTING.md": 4_000,
  "README.md": 6_500,
  "SECURITY.md": 1_500,
  "agpl/README.md": 4_500,
  "apps/product/runtime/README.md": 3_000,
  "docs/install.md": 6_500,
  "plugin/README.md": 1_500,
  // An agent reads it whole once a request is for a part; what it needs from there on is the guide's.
  [`plugin/skills/${brand().id}/SKILL.md`]: 2_500,
};

const docs = repoFiles("*.md").filter((f) => extname(f) === ".md");
const read = (f: string) => readFileSync(join(ROOT, f), "utf8");
const size = (f: string) => Buffer.byteLength(read(f));
const scripts = new Set(Object.keys((JSON.parse(read("package.json")) as { scripts: Record<string, string> }).scripts));
const declared = new Set([...read("src/shared/settings.d.ts").matchAll(/^\s*([A-Z][A-Z0-9_]+)\?: string;/gm)].map((m) => m[1]!));

/** A heading as a link names it. */
const anchor = (heading: string) =>
  heading
    .toLowerCase()
    .replace(/[^\w\- ]/g, "")
    .trim()
    .replace(/ /g, "-");
const anchors = (f: string) => new Set([...read(f).matchAll(/^#{1,6}\s+(.+?)\s*$/gm)].map((m) => anchor(m[1]!)));

/** Local targets from Markdown links and HTML href, src and srcset attributes. */
const targets = (text: string) => {
  const local = /^(?!https?:|mailto:|data:)/i;
  return [
    ...[...text.matchAll(/\]\(([^)\s]+)\)/g)].map((m) => m[1]!),
    ...[...text.matchAll(/\b(?:href|src)=(["'])([^"']+)\1/gi)].map((m) => m[2]!),
    ...[...text.matchAll(/\bsrcset=(["'])([^"']+)\1/gi)].flatMap((m) => m[2]!.split(",").map((part) => part.trim().split(/\s+/)[0]!)),
  ].filter((t) => t && local.test(t));
};

describe("the documents", () => {
  it("are those listed, each within its size", () => {
    expect(docs.sort()).toEqual(Object.keys(MOST).sort());
    expect(Object.entries(MOST).filter(([f, most]) => size(f) > most).map(([f, most]) => `${f} is ${size(f)} of ${most} bytes`)).toEqual([]);
  });

  it("link to files and headings that are there", () => {
    const wrong: string[] = [];
    for (const f of docs) {
      for (const target of targets(read(f))) {
        const [path, hash] = target.split("#") as [string, string?];
        const at = path ? normalize(join(dirname(f), path)) : f;
        if (!existsSync(join(ROOT, at))) wrong.push(`${f} → ${target}`);
        else if (hash && extname(at) === ".md" && !anchors(at).has(hash)) wrong.push(`${f} → ${target}`);
      }
    }
    expect(wrong).toEqual([]);
  });

  it("name files of the repository that are there", () => {
    /** Paths in another project's source, which agpl/README.md credits. */
    const elsewhere = /^src\/(?:libslic3r|slic3r|OrcaSlicer\.cpp$)/;
    const tops = /^(?:src|apps|packages|engine|build123d|agpl|scripts|e2e|\.githooks|\.github)\//;
    const named = (f: string) => [...read(f).matchAll(/`([\w./@$-]+\/[\w./@$-]+)`/g)].map((m) => m[1]!).filter((p) => tops.test(p) && /\.[a-z0-9]+$|\/$/i.test(p));
    expect(docs.flatMap((f) => named(f).filter((p) => !elsewhere.test(p) && !existsSync(join(ROOT, p))).map((p) => `${f}: ${p}`))).toEqual([]);
  });

  it("name commands and settings that exist", () => {
    const wrong = [...docs, ".env.example"].flatMap((f) => [
      ...[...read(f).matchAll(/`pnpm (?:run )?([a-z][\w:-]*)/g)].map((m) => m[1]!).filter((s) => !scripts.has(s) && !["install", "exec", "store", "dlx", "add", "why", "run"].includes(s)).map((s) => `${f}: pnpm ${s}`),
      ...[...read(f).matchAll(/\b((?:APP|BAMBU)_[A-Z0-9_]+)\b/g)].map((m) => m[1]!).filter((v) => !declared.has(v)).map((v) => `${f}: ${v}`),
    ]);
    expect([...new Set(wrong)]).toEqual([]);
  });
});
