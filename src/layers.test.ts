import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
// Repository paths, with `/` between their names on every system, as git names them.
import { dirname, join } from "node:path/posix";
import { describe, expect, it } from "vitest";
import { repoFiles, ROOT } from "./testing/source";

/**
 * Architectural boundaries enforced mechanically:
 * - Case-insensitive import safety (macOS/Windows).
 * - UI (`src/ui/`, `src/routes/` except `/api/`, `src/main.tsx`, `src/router.tsx`, `src/agent/ui/`,
 *   `src/agent/page.tsx`, and the pages' packages, `packages/ui/` and `packages/chat/`)
 *   never imports Node built-ins or server-only modules.
 * - `src/agent/` stays cleanly above lower layers (`src/cad`, `src/document`,
 *   `src/engine`, `src/commands`, `src/mcp`, `src/store`, `src/account`,
 *   `src/shared`): only top-level API/UI wiring files import it.
 * - Native C++ layers in `engine/`, plus strict
 *   AGPL-3.0 isolation in top-level `agpl/`.
 * - The code never names retired hosting vendors.
 * - The packages (`packages/`) import their own files, and anything else by
 *   name alone (Node's, their dependencies', another package's), and name no app.
 */

const LAYERS: Array<[layer: string, rank: number, owns: (file: string) => boolean]> = [
  ["apps", 8, (f) => f.startsWith("apps/")],
  [
    "ui",
    7,
    (f) =>
      f.startsWith("src/ui/") ||
      (f.startsWith("src/routes/") && !f.startsWith("src/routes/api/")) ||
      f === "src/main.tsx" ||
      f === "src/router.tsx" ||
      f === "src/agent/page.tsx" ||
      f.startsWith("src/agent/ui/"),
  ],
  ["api", 6, (f) => f.startsWith("src/routes/api/") || f === "src/server.ts"],
  ["agent", 5.5, (f) => f.startsWith("src/agent/")],
  ["mcp", 5, (f) => f.startsWith("src/mcp/")],
  // CAD domain, commands, document, engine, account, store sit together as the server core over shared.
  ["core", 3, (f) => f.startsWith("src/cad/") || f.startsWith("src/commands/") || f.startsWith("src/document/") || f.startsWith("src/engine/") || f.startsWith("src/account/") || f.startsWith("src/store/")],
  ["shared", 0, (f) => f.startsWith("src/shared/")],
];

/** Top-level entry points allowed to wire `src/agent/` into the app. */
const AGENT_WIRING = new Set([
  "src/server.ts",
  "src/routes/api/router.ts",
  "src/routes/index.tsx",
  "src/ui/account/Settings.tsx",
]);

/** Browser-safe modules under `src/agent/` that UI files may value-import. */
const AGENT_BROWSER_SAFE = new Set([
  "src/agent/turns.ts",
]);

/** Imports against the rank order that are intentional lazy UI/page hooks. */
const EXCEPTIONS: Record<string, string> = {
  "src/cad/mcpapp/stage.ts → src/ui/cad/mcpapp/view.tsx?page": "MCP App HTML bundle imported lazily as text",
};

const layerOf = (file: string) => LAYERS.find(([, , owns]) => owns(file));
const present = (path: string) => existsSync(join(ROOT, path));

function resolve(from: string, spec: string): string | undefined {
  const clean = spec.split("?")[0]!;
  if (!clean.startsWith(".")) return undefined;
  const base = join(dirname(from), clean);
  const isFile = (f: string) => existsSync(join(ROOT, f)) && statSync(join(ROOT, f)).isFile();
  return [base, `${base}.ts`, `${base}.tsx`, join(base, "index.ts")].find(isFile) ?? base;
}

const sources = repoFiles("src", "apps").filter((f) => /\.tsx?$/.test(f) && !/\.(test|testing|setup)\.tsx?$/.test(f) && !f.startsWith("src/testing/"));

function importsOf(file: string) {
  const text = readFileSync(join(ROOT, file), "utf8");
  const statement = (at: number) => text.slice(Math.max(text.lastIndexOf("\nimport ", at), text.lastIndexOf("\nexport ", at), 0), at);
  return [...text.matchAll(/(?:\bfrom\s+|\bimport\s*\(\s*|\bimport\s+)["']([^"']+)["']/g)].map((m) => ({ spec: m[1], typeOnly: /^\s*(?:import|export)\s+type\b/.test(statement(m.index)) }));
}

const agentFile = (file: string) => file.startsWith("src/agent/");

const appNames = (): Record<string, RegExp> => {
  const { id } = JSON.parse(readFileSync(join(ROOT, "apps/product/brand.json"), "utf8")) as { id: string };
  return { [id]: new RegExp(id) };
};

const resolvePlatform = (spec: string): string | undefined => {
  const m = /^@platform\/([^/]+)\/(.+)$/.exec(spec);
  return m ? `packages/${m[1]}/${m[2]}` : undefined;
};

const nodeMemo = new Map<string, string | null>();
/** First `node:` module reachable by value imports from a package file (directly or through other package files). */
function reachesNode(file: string, seen = new Set<string>()): string | null {
  if (nodeMemo.has(file)) return nodeMemo.get(file)!;
  if (seen.has(file) || !present(file)) return null;
  seen.add(file);
  for (const { spec, typeOnly } of importsOf(file)) {
    if (typeOnly) continue;
    if (spec.startsWith("node:")) {
      nodeMemo.set(file, spec);
      return spec;
    }
    const next = resolve(file, spec) ?? resolvePlatform(spec);
    if (next && next.startsWith("packages/")) {
      const hit = reachesNode(next, seen);
      if (hit) {
        nodeMemo.set(file, hit);
        return hit;
      }
    }
  }
  nodeMemo.set(file, null);
  return null;
}

describe("the layers", () => {
  it("an import names the same file on every system", () => {
    const modules = repoFiles().filter((f) => /\.(tsx?|mts|jsx?|mjs|cjs)$/.test(f));
    const byName = new Map<string, Set<string>>();
    for (const f of modules) {
      const name = f.replace(/\.(tsx?|mts|jsx?|mjs|cjs)$/, "");
      const named = byName.get(name.toLowerCase()) ?? new Set<string>();
      byName.set(name.toLowerCase(), named.add(name));
    }
    expect([...byName.values()].filter((names) => names.size > 1).map((names) => [...names].sort())).toEqual([]);
  });

  it("every source file is in a layer", () => {
    expect(sources.filter((f) => !layerOf(f))).toEqual([]);
  });

  it("imports go down, apart from the named exceptions", () => {
    const against = new Set<string>();
    for (const file of sources) {
      const from = layerOf(file);
      if (!from) continue;
      for (const { spec } of importsOf(file)) {
        if (spec.endsWith("?page")) {
          const edge = `${file} → ${resolve(file, spec)}?page`;
          if (!(edge in EXCEPTIONS)) against.add(edge);
          continue;
        }
        const target = resolve(file, spec);
        const to = target && layerOf(target);
        if (to && to[0] !== from[0] && to[1] >= from[1]) against.add(`${file} → ${target}`);
      }
    }
    const found = [...against].sort();
    expect({ new: found.filter((e) => !(e in EXCEPTIONS)), gone: Object.keys(EXCEPTIONS).filter((e) => !against.has(e) && !e.endsWith("?page")) }).toEqual({ new: [], gone: [] });
  });

  it("lower server layers never import the agent; only top-level entry points wire it", () => {
    const into = sources
      .filter((f) => !agentFile(f) && !f.startsWith("apps/"))
      .flatMap((file) =>
        importsOf(file).flatMap(({ spec }) => {
          const target = resolve(file, spec) ?? "";
          if (!agentFile(target) || AGENT_WIRING.has(file)) return [];
          return [`${file} → ${target}`];
        }),
      );
    expect(into.sort()).toEqual([]);
  });

  it("the page takes nothing that runs on the server (no node:, no server route/store/document/engine/agent modules)", () => {
    const pageFiles = sources.filter((f) => layerOf(f)?.[0] === "ui");
    const wrong: string[] = [];
    for (const file of pageFiles) {
      for (const { spec, typeOnly } of importsOf(file)) {
        if (typeOnly) continue;
        if (spec.startsWith("node:")) wrong.push(`${file} → ${spec}`);
        const pkg = resolvePlatform(spec);
        if (pkg) {
          const hit = reachesNode(pkg);
          if (hit) wrong.push(`${file} → ${spec} (${hit})`);
          continue;
        }
        const target = resolve(file, spec);
        if (!target) continue;
        if (
          target.startsWith("src/routes/api/") ||
          target.startsWith("src/store/") ||
          target.startsWith("src/document/") ||
          target.startsWith("src/engine/") ||
          target.startsWith("src/commands/") ||
          target.startsWith("src/mcp/") ||
          (target.startsWith("src/agent/") && layerOf(target)?.[0] !== "ui" && !AGENT_BROWSER_SAFE.has(target))
        ) {
          wrong.push(`${file} → ${target}`);
        }
      }
    }
    expect(wrong).toEqual([]);
  });
});

describe("the packages", () => {
  const packaged = repoFiles("packages").filter((f) => /\.(tsx?|mjs)$/.test(f));
  /** The package a file is of, `packages/<name>/`. */
  const packageOf = (file: string) => `${file.split("/").slice(0, 2).join("/")}/`;
  /** Allowed `@platform/*` dependencies per package, keeping the package graph acyclic. */
  const PACKAGE_DEPS: Record<string, readonly string[]> = {
    shared: [],
    ui: ["shared"],
    desktop: ["shared"],
    command: ["shared", "desktop"],
    agent: ["shared"],
    chat: ["shared", "ui", "agent"],
  };

  it("import their own files by path and anything else by its name alone, never an app's file or another package's", () => {
    expect(packaged.length).toBeGreaterThan(0);
    const wrong = packaged.flatMap((file) => importsOf(file).flatMap(({ spec }) => {
      const target = resolve(file, spec);
      return target === undefined || target.startsWith(packageOf(file)) ? [] : [`${file} → ${target}`];
    }));
    expect(wrong).toEqual([]);
  });

  it("depend only on lower packages in the workspace DAG", () => {
    const wrong = packaged
      .filter((f) => !f.endsWith(".test.ts"))
      .flatMap((file) => {
        const own = file.split("/")[1]!;
        const allowed = PACKAGE_DEPS[own];
        if (!allowed) return [`${file}: package ${own} not in PACKAGE_DEPS`];
        return importsOf(file).flatMap(({ spec }) => {
          const m = /^@platform\/([^/]+)\//.exec(spec);
          return m && !allowed.includes(m[1]!) ? [`${file} → ${spec}`] : [];
        });
      });
    expect(wrong).toEqual([]);
  });

  it("of the page (packages/ui, packages/chat, and packages/desktop/*.tsx) take nothing of Node's, directly or through another package", () => {
    const wrong = packaged
      .filter((f) => (/^packages\/(ui|chat)\//.test(f) || /^packages\/desktop\/.*\.tsx$/.test(f)) && !f.endsWith(".test.ts"))
      .flatMap((file) => {
        const hit = reachesNode(file);
        return hit ? [`${file} → ${hit}`] : [];
      });
    expect(wrong).toEqual([]);
  });

  it("name no app, in code, comments and tests alike: an app tells them what is its own", () => {
    const names = appNames();
    const naming = packaged.flatMap((file) => {
      const text = readFileSync(join(ROOT, file), "utf8").toLowerCase();
      return Object.entries(names).flatMap(([app, re]) => (re.test(text) ? [`${file} names ${app}`] : []));
    });
    expect(naming).toEqual([]);
  });
});

const ENGINE = "engine/";
const ENGINE_LAYERS: Record<string, number> = { "platform/": 0, "compute/": 1, "core/": 2, "cad/": 3, "exports/": 3, "bambu/": 3, "testing/": 3, "import/": 4, "print/": 4, "": 5 };
const LOCKED = ["oneapi/tbb/", "rapidjson/", "png.h", "jpeglib.h", "jerror.h", "zlib.h"];
const DOMAIN_LOCKED: Record<string, string[]> = { "cad/": ["manifold/"] };

const cxx = repoFiles("engine").filter((f) => /\.(cpp|hpp)$/.test(f));

const cxxCode = (f: string) => readFileSync(join(ROOT, f), "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
const engineLayer = (f: string) => Object.keys(ENGINE_LAYERS).find((dir) => dir && f.startsWith(`${ENGINE}${dir}`)) ?? (f.slice(ENGINE.length).includes("/") ? undefined : "");

describe("the engine's C++", () => {
  const includes = (f: string) => [...readFileSync(join(ROOT, f), "utf8").matchAll(/^\s*#\s*include\s*([<"])([^>"]+)[>"]/gm)].map((m) => ({ angle: m[1] === "<", spec: m[2] }));
  const included = (f: string, spec: string) => [join(dirname(f), spec), join("engine", spec)].find((p) => existsSync(join(ROOT, p)));

  const allowed = (f: string, to: string): boolean => {
    if (!to.startsWith(ENGINE)) return false;
    if (f === `${ENGINE}main.cpp`) return true;
    const [from, into] = [engineLayer(f)!, engineLayer(to)];
    if (into === undefined) return false;
    if (into === from) return true;
    if (ENGINE_LAYERS[from] <= 2) return ENGINE_LAYERS[into] < ENGINE_LAYERS[from];
    if (ENGINE_LAYERS[from] === 3) return ENGINE_LAYERS[into] <= 2;
    if (from === "import/") return ENGINE_LAYERS[into] <= 2 || into === "cad/";
    if (from === "print/") return ENGINE_LAYERS[into] <= 2 || into === "cad/" || into === "bambu/";
    return false;
  };

  it("is in a layer or the root, and includes its own folder, the layers under it, and what is there", () => {
    expect(cxx.length).toBeGreaterThan(0);
    const wrong: string[] = [];
    for (const f of cxx) {
      if (engineLayer(f) === undefined) wrong.push(`${f}: in no layer`);
      for (const { angle, spec } of includes(f)) {
        if (angle) continue;
        const to = included(f, spec);
        if (!to) wrong.push(`${f} → ${spec}: no such file`);
        else if (!allowed(f, to)) wrong.push(`${f} → ${to}`);
      }
    }
    expect(wrong).toEqual([]);
  });

  it("includes a system's headers in its folder of platform/ alone, and elsewhere in the core the C++ library's and its lock's", () => {
    const system = (f: string) => /^engine\/platform\/[^/]+\//.test(f) || f.startsWith(`${ENGINE}testing/`);
    const allowedLibs = (f: string) => [...LOCKED, ...(DOMAIN_LOCKED[engineLayer(f) ?? ""] ?? [])];
    const wrong = cxx.filter((f) => f.startsWith(ENGINE) && !system(f)).flatMap((f) => includes(f).filter(({ angle, spec }) => angle && /[./]/.test(spec) && !allowedLibs(f).some((lib) => spec === lib || spec.startsWith(lib))).map(({ spec }) => `${f} → <${spec}>`));
    expect(wrong).toEqual([]);
  });

  it("names a GPU's vendor or a system in the core's code only in its own folder of compute/ or platform/", () => {
    const own = (f: string) => /^engine\/(compute|platform)\/[^/]+\//.test(f) || f.startsWith(`${ENGINE}testing/`);
    const coreWords = /\b(cuda|optix|nvidia|metal|vulkan|linux|darwin|macos|windows)\b/i;
    const domainWords = /\b(cuda|optix|nvidia|vulkan|linux|darwin|macos|windows)\b/i;
    expect(
      cxx.filter((f) => {
        if (!f.startsWith(ENGINE) || own(f)) return false;
        const layer = engineLayer(f);
        const re = layer !== undefined && ENGINE_LAYERS[layer] >= 3 && ENGINE_LAYERS[layer] <= 4 ? domainWords : coreWords;
        return re.test(cxxCode(f));
      }),
    ).toEqual([]);
  });

  // Top-level agpl/ is a program published apart under AGPL-3.0 (print-agpl, ported from OrcaSlicer), whose source alone builds it.
  it("keeps the AGPL-3.0 program in agpl/ isolated: its files include each other and libraries, nothing of engine/, and name no app nor the core", () => {
    const dir = "agpl";
    expect(existsSync(join(ROOT, dir, "LICENSE"))).toBe(true);
    const agpl = repoFiles(dir).filter((f) => /\.(cpp|hpp)$/.test(f));
    expect(agpl.length).toBeGreaterThan(0);
    const engineFolders = /^(compute|core|platform|testing|cad|exports|import|print|bambu)\//;
    const wrong = agpl.flatMap((f) =>
      includes(f).flatMap(({ angle, spec }) => {
        if (angle) return engineFolders.test(spec) ? [`${f} → <${spec}>`] : [];
        const to = join(dirname(f), spec);
        return to.startsWith(`${dir}/`) && existsSync(join(ROOT, to)) ? [] : [`${f} → ${spec}`];
      }),
    );
    expect(wrong).toEqual([]);
    const names = { ...appNames(), cadeng: /cadeng/ };
    const naming = readdirSync(join(ROOT, dir))
      .filter((name) => name !== "LICENSE")
      .flatMap((name) => {
        const text = readFileSync(join(ROOT, dir, name), "utf8").toLowerCase();
        return Object.entries(names).flatMap(([app, re]) => (re.test(text) ? [`${dir}/${name} names ${app}`] : []));
      });
    expect(naming).toEqual([]);
  });

  it("includes nothing of apps/", () => {
    const inEngine = cxx.filter((f) => f.startsWith(ENGINE));
    expect(inEngine.flatMap((f) => includes(f).filter(({ spec }) => /(^|\/)apps\//.test(spec)).map(({ spec }) => `${f} → ${spec}`))).toEqual([]);
  });
});

it("the code names no retired hosting vendor", () => {
  const words = /cloudflare/i;
  const code = repoFiles().filter((f) => /\.(m|c)?[jt]sx?$|\.css$|\.sh$/.test(f));
  expect(code.filter((f) => f !== "src/layers.test.ts" && words.test(readFileSync(join(ROOT, f), "utf8")))).toEqual([]);
});
