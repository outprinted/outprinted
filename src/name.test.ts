import { readFileSync } from "node:fs";
import { extname, join } from "node:path/posix";
import { describe, expect, it } from "vitest";
import { codeOf, repoFiles, ROOT, textOf } from "./testing/source";

/**
 * The product's name is a parameter: its brand, apps/product/brand.json, says
 * it — the name shown, the id machines take it by, the domain — and nothing
 * else the repository holds says it in code: no string, name or path of a
 * file, nothing a test expects, nothing a page, a guide, a tool or a snapshot
 * of what a model reads shows. Renaming the product is then an edit of that
 * one file. Prose may say it: the Markdown documents and the comments of code,
 * which a rename may change by a search and replace when it wants to. So may
 * the plugin, which coding agents read as it lies here, and which
 * `pnpm write:plugin` writes from the brand again.
 */

const BRAND = "apps/product/brand.json";

/** The brand's words: its name, its id and its domain, each matched in any case. */
const brand = JSON.parse(readFileSync(join(ROOT, BRAND), "utf8")) as { name: string; id: string; domain?: string };
const NAMED = new RegExp([brand.name, brand.id, brand.domain].filter((w): w is string => !!w).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "i");

/** Prose: the Markdown documents, GitHub issue forms, and any top-level HTML plan pages. */
const prose = (f: string) => extname(f) === ".md" || /^\.github\/ISSUE_TEMPLATE\/.+\.yml$/.test(f) || /^[^/]+\.html$/.test(f);

/** The plugin (apps/product/command/plugin.ts), the marketplace that lists it, and the root Gemini CLI extension manifest. */
const plugin = (f: string) => /^(?:plugin|\.claude-plugin)\//.test(f) || f === "gemini-extension.json";

/** A file's code as the test reads it: none for the brand, prose, or a file of no text. */
const said = (f: string): string => (f === BRAND || prose(f) ? "" : codeOf(f, textOf(f) ?? ""));

describe("the product's name", () => {
  it("is said by its brand alone", () => {
    expect(repoFiles().filter((f) => f !== BRAND && !plugin(f) && (NAMED.test(f) || NAMED.test(said(f))))).toEqual([]);
  });
});
