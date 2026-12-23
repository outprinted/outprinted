import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Third-party software notices, written to plain-text files
 * (`THIRD_PARTY_NOTICES.txt`) for on-disk license compliance: the desktop
 * shell's own (build.ts), and those an app writes of everything else its
 * release ships. Every entry carries either its own license files or
 * SPDX's text of the license it names, kept under `licenses/spdx/`; an
 * entry with neither throws `NoticesMissing`, so nothing ships unsaid.
 */

/** One thing of others an app carries. */
export interface Notice {
  readonly name: string;
  readonly version: string;
  /** Its license, as an SPDX expression where it has one. */
  readonly license: string;
  /** What of the app carries it: "the page", "the server", "the engine's toolchain"... */
  readonly part: string;
  /** Where its source is, where it is public. */
  readonly source?: string;
  /** What its license asks of the app beyond its text, said plainly (an LGPL library's relinking, AGPL's source). */
  readonly asks?: string;
  /** Its license's text, or texts: each file's name and words. */
  readonly texts: ReadonlyArray<{ readonly file: string; readonly text: string }>;
}

export class NoticesMissing extends Error {
  readonly packages: readonly string[];
  constructor(packages: readonly string[]) {
    super(`no license's text for ${packages.join(", ")}: neither a license file of its own nor SPDX's text of its license (packages/desktop/licenses/spdx), so the notices cannot say how it may be shipped`);
    this.packages = packages;
  }
}

/** SPDX's texts of the licenses and exceptions the notices name, as its license list v3.29.0 publishes them (github.com/spdx/license-list-data, text/), one file per id: kept in the repository, not fetched as a pack is made. */
const SPDX = join(import.meta.dirname, "licenses", "spdx");

/** The licenses and exceptions an SPDX expression names, by their ids, each once. */
function spdxIds(expression: string): string[] {
  return [...new Set(expression.replace(/[()]/g, " ").split(/\s+/).filter((t) => t && !/^(AND|OR|WITH)$/i.test(t)))];
}

/**
 * `notices`, each with its license's text: its own files where it ships
 * them, else SPDX's text of every license and exception its license names.
 * Throws `NoticesMissing`, naming each, where a notice names no license, or
 * one whose text the repository does not keep.
 */
export function withTexts(notices: readonly Notice[]): Notice[] {
  const missing: string[] = [];
  const out = notices.map((n) => {
    if (n.texts.length) return n;
    const ids = spdxIds(n.license);
    if (!ids.length || !ids.every((id) => existsSync(join(SPDX, `${id}.txt`)))) {
      missing.push(`${n.name}${n.version ? `@${n.version}` : ""} (${n.license || "no license"})`);
      return n;
    }
    return { ...n, texts: ids.map((id) => ({ file: `${id}, SPDX's text (it ships none of its own)`, text: readText(join(SPDX, `${id}.txt`)) })) };
  });
  if (missing.length) throw new NoticesMissing(missing);
  return out;
}

/** A license's file, as packages and sources name them (including GCC's RUNTIME.LIBRARY.EXCEPTION). */
export const LICENSE_FILE = /^(licen[cs]e|copying|copyright|notice|ofl|unlicense|runtime\.library\.exception)([._-].*)?$/i;

export const readText = (path: string) => readFileSync(path, "utf8").replace(/\r\n/g, "\n").trim();

/** The license files at the top of `dir`, read. */
export function licenseFiles(dir: string): Notice["texts"] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && LICENSE_FILE.test(e.name))
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((e) => ({ file: e.name, text: readText(join(dir, e.name)) }));
}

/** A package.json's license, in its old shapes too (`{type}`, `licenses: [...]`); "" where it says none. */
function licenseOf(pkg: { license?: unknown; licenses?: unknown }): string {
  const one = (v: unknown): string => (typeof v === "string" ? v : v && typeof v === "object" && typeof (v as { type?: unknown }).type === "string" ? (v as { type: string }).type : "");
  if (pkg.license) return one(pkg.license);
  if (Array.isArray(pkg.licenses)) return pkg.licenses.map(one).filter(Boolean).join(" OR ");
  return "";
}

const sourceOf = (pkg: { repository?: unknown; homepage?: unknown; name: string; version: string }) => {
  const repo = typeof pkg.repository === "string" ? pkg.repository : (pkg.repository as { url?: unknown } | undefined)?.url;
  if (typeof repo === "string" && repo) return repo.replace(/^git\+/, "").replace(/\.git$/, "").replace(/^github:/, "https://github.com/");
  return `https://www.npmjs.com/package/${pkg.name}/v/${pkg.version}`;
};

/** The package of npm in `dir` as a notice of `part`: its name, version, license and its files'. */
export function packageNotice(dir: string, part: string): Notice {
  const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { name: string; version: string; license?: unknown; licenses?: unknown; repository?: unknown };
  return { name: pkg.name, version: pkg.version, license: licenseOf(pkg), part, source: sourceOf(pkg), texts: licenseFiles(dir) };
}

/** The notices formatted as a plain-text file: each entry's heading, obligations, and full license text. */
function noticesText(title: string, notices: readonly Notice[]): string {
  const rule = "=".repeat(78);
  const blocks = notices.map((n) =>
    [rule, `${n.name}${n.version ? ` ${n.version}` : ""}`, `License: ${n.license || "see its text"}`, `In: ${n.part}`, ...(n.source ? [`Source: ${n.source}`] : []), ...(n.asks ? ["", n.asks] : []), ...n.texts.flatMap((t) => ["", `--- ${t.file}`, "", t.text])].join("\n"),
  );
  return `${title}\n\n${blocks.join("\n\n")}\n`;
}

/** Write plain-text third-party notices into `dir/<name>.txt`, failing with `NoticesMissing` if any entry lacks license text. */
export function writeNotices(dir: string, name: string, title: string, notices: readonly Notice[]) {
  const whole = withTexts(notices);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${name}.txt`), noticesText(title, whole));
}
