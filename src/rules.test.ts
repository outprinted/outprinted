import { basename, dirname } from "node:path/posix";
import { describe, expect, it } from "vitest";
import { codeOf, commentsOf, headerParagraphs, repoFiles, textOf } from "./testing/source";

/** The repository's rules a machine can hold. A failure names the file and what to do; a list of exceptions is held both ways, so it only shrinks. */

const files = repoFiles();
const read = (f: string) => textOf(f) ?? "";
const testFile = (f: string) => /\.(test|spec|testing|setup)\.tsx?$/.test(f) || /(^|\/)(fixtures|testing)\//.test(f) || f.startsWith("e2e/");
const heldByThisTest = new Set(["src/rules.test.ts", "src/testing/source.ts"]);

/** Code of ours, whose comments and words are ours to write: no lock, fixture, generated file, vendored text or published AGPL source. */
const ours = files.filter(
  (f) =>
    /\.(tsx?|mjs|cjs|cpp|hpp|c|sh|py|ya?ml|css|jsonc)$/.test(f) &&
    !/(^|\/)(fixtures|examples)\/|\.gen\.ts$|pnpm-lock|^agpl\/|^patches\//.test(f) &&
    !heldByThisTest.has(f),
);

describe("comments", () => {
  it("say why the code is so, not when something happened: no dates (the commit has the date)", () => {
    const month = "(?:January|February|March|April|May|June|July|August|September|October|November|December)";
    const dated = new RegExp(`\\b(?:\\d{1,2} ${month}|${month} \\d{1,2}|20\\d\\d-\\d\\d-\\d\\d)\\b`);
    const unquoted = (text: string) => text.replace(/"[^"\n]*"|`[^`\n]*`|“[^”\n]*”/g, "");
    expect(ours.flatMap((f) => commentsOf(f, read(f)).filter((c) => dated.test(unquoted(c.text))).map((c) => `${f}:${c.line}`))).toEqual([]);
  });

  it("open a file with one paragraph at most, and one more after a usage block", () => {
    expect(ours.filter((f) => headerParagraphs(f, read(f)) > 1)).toEqual([]);
  });

  it("leave no TODO or FIXME behind: open work goes in an issue", () => {
    expect(ours.flatMap((f) => commentsOf(f, read(f)).filter((c) => /\b(TODO|FIXME|XXX|HACK)\b/.test(c.text)).map((c) => `${f}:${c.line}`))).toEqual([]);
  });
});

describe("options", () => {
  const OWN = /^(APP|BAMBU)_[A-Z0-9_]+$/;
  const reads = (text: string) => [...text.matchAll(/\benv\??\.([A-Z][A-Z0-9_]+)\b(?!\s*(?:=[^=]|\?\?=))|\benv\[["']([A-Z][A-Z0-9_]+)["']\]|\bgetenv\("([A-Z][A-Z0-9_]+)"|\benviron(?:\.get\(|\[)["']([A-Z][A-Z0-9_]+)/g)].map((m) => m[1] ?? m[2] ?? m[3] ?? m[4]!);
  const code = files.filter((f) => /\.(tsx?|mjs|cpp|hpp|py|sh)$/.test(f) && !heldByThisTest.has(f));
  const readers = new Map<string, string[]>();
  for (const f of code) for (const name of new Set(reads(codeOf(f, read(f))).filter((n) => OWN.test(n)))) readers.set(name, [...(readers.get(name) ?? []), f]);

  it("each has a user: something sets every APP_ and BAMBU_ variable the code reads — a test, a script, the desktop app, or a person by .env.example", () => {
    const setting = (name: string) => new RegExp(`(?<![\\w$.{])${name}\\??["']?\\s*(?:=(?!=)|:|\\?\\?=)|\\.${name}\\s*(?:=(?!=)|\\?\\?=)|stubEnv\\(\\s*["']${name}["']`, "m");
    const unset = [...readers.keys()].filter((name) => !files.some((f) => !f.endsWith(".md") && !f.endsWith(".d.ts") && !heldByThisTest.has(f) && setting(name).test(read(f))));
    expect(unset.map((name) => `${name}: read in ${readers.get(name)!.join(", ")} and set by nothing: make it a constant`)).toEqual([]);
  });

  it("each is declared, with what it does, in src/shared/settings.d.ts, and no other is", () => {
    const declared = [...read("src/shared/settings.d.ts").matchAll(/^\s*([A-Z][A-Z0-9_]+)\?: string;/gm)].map((m) => m[1]!).sort();
    expect(declared).toEqual([...readers.keys()].sort());
  });
});

describe("names", () => {
  const AGENTS = /Claude Code|claude-code|\bcodex\b|opencode|\bantigravity\b|\bhermes\b/i;
  /** Where a coding agent is an integration of the app's own, and may be named. Elsewhere the code asks what is available. */
  const INTEGRATIONS = [/^src\/agent\/acp\//, /^packages\/agent\/acp\//, /^packages\/agent\/connect\.ts$/, /^packages\/agent\/resolve\.ts$/, /^packages\/chat\/mcpInvite\.ts$/];
  /** Where one is still named outside its integration. */
  const STILL: Record<string, string> = {
    "src/shared/reaches.ts": "lists Python's own antigravity module, which opens a web browser, and is no agent",
  };

  it("a coding agent is named in its integration's files alone", () => {
    const named = files.filter((f) => /^(?:src|packages)\/.*\.tsx?$/.test(f) && !testFile(f) && !heldByThisTest.has(f) && !INTEGRATIONS.some((own) => own.test(f)) && AGENTS.test(codeOf(f, read(f))));
    expect({ new: named.filter((f) => !(f in STILL)), gone: Object.keys(STILL).filter((f) => !named.includes(f)) }).toEqual({ new: [], gone: [] });
  });
});

describe("dependencies", () => {
  it("two packages share come from the catalog (pnpm-workspace.yaml), one version for all, or are the workspace's own (packages/)", () => {
    const by = new Map<string, Array<[string, string]>>();
    for (const f of files.filter((f) => basename(f) === "package.json" && !f.includes("fixtures/"))) {
      const pkg = JSON.parse(read(f)) as Record<string, Record<string, string> | undefined>;
      for (const [name, range] of Object.entries({ ...pkg.dependencies, ...pkg.devDependencies })) by.set(name, [...(by.get(name) ?? []), [f, range]]);
    }
    expect([...by].filter(([, uses]) => uses.length > 1).flatMap(([name, uses]) => uses.filter(([, range]) => range !== "catalog:" && range !== "workspace:*").map(([f]) => `${name} in ${f}`))).toEqual([]);
  });
});

describe("tests", () => {
  const tests = files.filter((f) => /\.(test|spec)\.ts$/.test(f));

  it("sit beside the code they test", () => {
    const code = (f: string) => /\.(tsx?|mjs|cpp|py|sh)$/.test(f) && !/\.(test|spec|testing|setup)\.tsx?$/.test(f);
    /** Tests of what a model reads, each with its snapshot in a folder of its own. */
    const apart = ["src/agent/words", "src/mcp/words"];
    const dirs = new Set(files.filter(code).map((f) => dirname(f)));
    expect(tests.filter((f) => f.endsWith(".test.ts") && !dirs.has(dirname(f)) && !apart.includes(dirname(f)))).toEqual([]);
  });

  it("need no network of the machine's: their servers listen on loopback, and none asks what addresses the machine has", () => {
    expect(files.filter((f) => testFile(f) && !heldByThisTest.has(f) && /\bnetworkInterfaces\b/.test(codeOf(f, read(f))))).toEqual([]);
  });

  // A test that asserts nothing fails as it runs: vitest.config.ts `requireAssertions`.
  it("are none left focused or switched off", () => {
    expect(tests.filter((f) => !heldByThisTest.has(f)).flatMap((f) => [...codeOf(f, read(f)).matchAll(/\b(?:it|test|describe)\.(only|skip|todo|fails)\s*\(/g)].map((m) => `${f}: .${m[1]}`))).toEqual([]);
  });
});

it("a fault is marked intended by the person's page alone: no tool of a model's does it", () => {
  const marks = files.filter((f) => /^src\/.*\.tsx?$/.test(f) && !testFile(f) && !heldByThisTest.has(f) && /\b(?:un)?markIntended\b/.test(codeOf(f, read(f))));
  expect(marks.sort()).toEqual(["src/document/session.ts", "src/document/store.ts", "src/routes/api/session/$id/intended.ts"]);
});

it("browser code calls randomUuid() from @platform/shared/uuid.ts, never crypto.randomUUID directly (plain HTTP pages lack randomUUID)", () => {
  const browser = files.filter((f) => /^(?:src\/(?:ui|routes|shared|agent\/ui)\/|packages\/(?:ui|chat|shared)\/).*\.tsx?$|^packages\/(?:agent\/protocol\.ts|desktop\/.*\.tsx)$/.test(f) && f !== "packages/shared/uuid.ts" && !testFile(f));
  expect(browser.filter((f) => /\bcrypto\.randomUUID\b/.test(codeOf(f, read(f))))).toEqual([]);
});

describe("words", () => {
  it("are American, in code and comments alike", () => {
    const british = /\b(?:colou?red?(?<!colored?)(?<!color)|colour\w*|grey\w*|centre\w*|(?:milli|centi)?metres?|licence\w*|behaviour\w*|favourite\w*|neighbour\w*|(?:organ|real|custom|initial|normal|optim|serial|util|recogn|author|synchron|minim|maxim)is(?:e|es|ed|ing|ation)\b)/i;
    /** A name of someone else's that is spelled so: a slicer's key, a STEP entity, a CSS color, OpenCascade's call, what a person may type. */
    const theirs = /filament_colou?r\w*|COLOUR_RGB|\w*_colour\w*|\b(?:dark|light|dim|slate)?(?:slate)?grey\b|CentreOfMass|\.METRE\.|multi-?colou?r\w*/gi;
    const found = ours.flatMap((f) => {
      if (/\.snap\.txt$/.test(f)) return [];
      return read(f)
        .split("\n")
        .flatMap((line, i) => {
          const word = british.exec(line.replace(theirs, ""))?.[0];
          return word ? [`${f}:${i + 1}: ${word}`] : [];
        });
    });
    expect(found).toEqual([]);
  });

  it("hold no key or secret: a machine's go in .env, which git ignores", () => {
    const secret = /AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{30,}|\bsk-[A-Za-z0-9_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|AIza[0-9A-Za-z_-]{35}/;
    expect(files.filter((f) => !heldByThisTest.has(f) && secret.test(read(f)))).toEqual([]);
    expect(files.filter((f) => /(^|\/)\.env$/.test(f))).toEqual([]);
  });
});
