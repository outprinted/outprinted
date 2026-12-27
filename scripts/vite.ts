import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { Server } from "node:http";
import { createRequire } from "node:module";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { packageFolder } from "@platform/shared/bundled.ts";
import { answeredHosts } from "@platform/shared/hosts.ts";
import tailwindcss from "@tailwindcss/vite";
import viteReact from "@vitejs/plugin-react";
import { build as rolldownBuild, type Plugin as RolldownPlugin } from "rolldown";
import { defineConfig, type Plugin } from "vite";
import { builtConstants, configuration, pageMade } from "./imports.ts";

/** The checkout: Vite's root, where src/ and packages/ live, whichever app is built. */
const ROOT = resolve(import.meta.dirname, "..");

/** This machine's variables, .env's beside the environment's, as the server loads them (src/shared/env.ts): the config reads APP_HOSTS. */
function ownEnv(): NodeJS.ProcessEnv {
  try {
    process.loadEnvFile(join(ROOT, ".env"));
  } catch {
    // No .env: the environment's alone.
  }
  return process.env;
}

/** Server-only SDKs excluded from Vite's browser dependency optimizer. */
const SERVER_ONLY = ["@modelcontextprotocol/server"];

/**
 * Under the browser tests the server leaves an idle connection open: who
 * opened it closes it. Node's server closes one 6 s after its last answer
 * (`keepAliveTimeout`, 5 s, and `keepAliveTimeoutBuffer`, a second on top),
 * and a test's `page.request` is one connection, kept for the whole test and
 * asked on again whenever the test next asks: Playwright's request context
 * is an agent with `keepAlive` and no timeout, which takes no notice of the
 * answer's "Keep-Alive: timeout=5" and does not ask a second time. A request
 * that goes out as the server closes is lost, "read ECONNRESET" or "socket
 * hang up": a test that seeded a document, worked the page for six seconds
 * and then read a file back failed there now and then, with nothing wrong
 * in it. The server's other clients are not caught: a browser asks again on
 * a new connection, and Node's fetch closes its own after 3 s. A context
 * closes its connection when its test ends. e2e/server.spec.ts holds both
 * of the tests' servers to it.
 */
const idleConnectionsStay: Plugin = {
  name: "app:idle-connections-stay",
  apply: "serve",
  configureServer(server) {
    if (server.httpServer instanceof Server) server.httpServer.keepAliveTimeout = 0;
  },
};

/**
 * Mounts `/api/*` HTTP and SSE requests on Vite's dev server through
 * `ssrLoadModule("/src/server.ts")` so server edits take effect on the next
 * request without restarting Vite or interfering with HMR sockets.
 */
const devApiServer: Plugin = {
  name: "app:dev-api-server",
  apply: "serve",
  configureServer(server) {
    server.middlewares.use((req, res, next) => {
      const path = (req.url ?? "/").split("?")[0]!;
      if (path !== "/api" && !path.startsWith("/api/")) return next();
      void server.ssrLoadModule("/src/server.ts").then(
        (mod) => (mod as typeof import("../src/server.ts")).handleApiRequest(req, res),
        (err) => next(err),
      );
    });
  },
};

/**
 * The commit a build is made from, written into it (`__APP_COMMIT__`)
 * where the build is told it via `APP_COMMIT`.
 * A built server says it with no checkout beside it (src/shared/env.ts appCommit);
 * the dev server, which runs across commits, is given none and reads its checkout's as it is asked.
 */
const commit = (command: string) => (command === "build" && process.env.APP_COMMIT ? { __APP_COMMIT__: JSON.stringify(process.env.APP_COMMIT) } : {});

/**
 * Records npm packages inlined into the client bundle (`<app>/.output/packages/client.json`)
 * so desktop notice generation (`apps/product/runtime/notices.ts`) covers every shipped package.
 */
function shippedPackages(app: string): Plugin {
  const seen = new Set<string>();
  return {
    name: "app:shipped-packages",
    apply: "build",
    generateBundle(_options, bundle) {
      for (const chunk of Object.values(bundle)) {
        if (chunk.type !== "chunk") continue;
        for (const id of chunk.moduleIds) {
          const folder = packageFolder(id);
          if (folder) seen.add(folder);
        }
      }
    },
    closeBundle() {
      const dir = join(app, ".output", "packages");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "client.json"), `${JSON.stringify([...seen].sort(), null, 1)}\n`);
    },
  };
}

/**
 * Open-source ACP adapter entrypoints spawned at runtime via `require.resolve` (`packages/agent/acp/agents.ts`).
 * `@agentclientprotocol/claude-agent-acp` (which pulls in Anthropic's proprietary `@anthropic-ai/claude-agent-sdk`)
 * is intentionally NOT bundled into release packs and is fetched on demand (`packages/agent/acp/claudeAdapter.ts`).
 */
const runtimeAcpEntries = () => [
  { spec: "@agentclientprotocol/codex-acp", file: fileURLToPath(import.meta.resolve("@agentclientprotocol/codex-acp")) },
];

/** Locate the nearest package directory containing a named `package.json`. */
function packageRootOf(file: string): string {
  let dir = dirname(file);
  for (let up = dirname(dir); up !== dir; dir = up, up = dirname(dir)) {
    const manifest = join(dir, "package.json");
    if (!existsSync(manifest)) continue;
    const { name } = JSON.parse(readFileSync(manifest, "utf8")) as { name?: string };
    if (name) return realpathSync(dir);
  }
  throw new Error(`packageRootOf: no package.json found above ${file}`);
}

/**
 * Copy the transitive dependency closure of runtime-spawned ACP adapter
 * packages into `<serverDir>/node_modules` with zero symlinks so Windows tar
 * extracts without administrator privileges and `require.resolve` resolves
 * identically from the bundled `index.mjs`.
 */
function copyRuntimePackages(serverDir: string) {
  const outModules = join(serverDir, "node_modules");
  mkdirSync(outModules, { recursive: true });
  const placed = new Map<string, string>();
  const visited = new Set<string>();

  const copyPkg = (srcDir: string, destDir: string) => {
    mkdirSync(dirname(destDir), { recursive: true });
    cpSync(srcDir, destDir, {
      recursive: true,
      dereference: true,
      filter: (src) => src === srcDir || basename(src) !== "node_modules",
    });
  };

  const visit = (pkgDir: string, parentDest?: string) => {
    const manifest = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")) as {
      name: string;
      dependencies?: Record<string, string>;
      optionalDependencies?: Record<string, string>;
    };
    let dest: string;
    const existing = placed.get(manifest.name);
    if (!existing) {
      dest = join(outModules, ...manifest.name.split("/"));
      placed.set(manifest.name, pkgDir);
      copyPkg(pkgDir, dest);
    } else if (existing === pkgDir) {
      return;
    } else {
      if (!parentDest) throw new Error(`copyRuntimePackages: top-level conflict for ${manifest.name}`);
      dest = join(parentDest, "node_modules", ...manifest.name.split("/"));
      const visitKey = `${pkgDir} -> ${dest}`;
      if (visited.has(visitKey)) return;
      visited.add(visitKey);
      copyPkg(pkgDir, dest);
    }

    const pkgRequire = createRequire(join(pkgDir, "package.json"));
    const deps = [...Object.keys(manifest.dependencies ?? {}), ...Object.keys(manifest.optionalDependencies ?? {})];
    for (const dep of deps) {
      let resolved: string | undefined;
      try {
        resolved = pkgRequire.resolve(`${dep}/package.json`);
      } catch {
        try {
          resolved = pkgRequire.resolve(dep);
        } catch {
          // Ignored optional platform dependency (pnpm-workspace.yaml).
          continue;
        }
      }
      visit(packageRootOf(resolved), dest);
    }
  };

  const entries = runtimeAcpEntries();
  for (const { file } of entries) {
    visit(packageRootOf(file));
  }

  // Verify bundled `index.mjs` will resolve each runtime ACP entrypoint inside `<serverDir>/node_modules`.
  const bundledRequire = createRequire(join(serverDir, "index.mjs"));
  const expectedPrefix = `${realpathSync(outModules)}/`;
  for (const { spec } of entries) {
    const resolved = realpathSync(bundledRequire.resolve(spec)).replaceAll("\\", "/");
    if (!resolved.startsWith(expectedPrefix.replaceAll("\\", "/"))) {
      throw new Error(`copyRuntimePackages: ${spec} resolved outside server node_modules (${resolved})`);
    }
  }
}

/**
 * Bundles `src/server.ts` into `<app>/.output/server/index.mjs` via Rolldown, with its solver's threads beside it,
 * records inlined server packages in `<app>/.output/packages/server.json`, and
 * stages runtime-spawned ACP adapter packages in `<app>/.output/server/node_modules`.
 */
function serverBundle(app: string): Plugin {
  const RAW_ID = "\0app:raw:";
  const PAGE_ID = "\0app:page:";
  const rawAndPage: RolldownPlugin = {
    name: "app:raw-and-page",
    resolveId(source, importer) {
      if (!importer) return null;
      if (source.endsWith("?raw")) return RAW_ID + resolve(dirname(importer), source.slice(0, -4));
      if (source.endsWith("?page")) return PAGE_ID + resolve(dirname(importer), source.slice(0, -5));
      return null;
    },
    async load(id) {
      if (id.startsWith(RAW_ID)) {
        const file = id.slice(RAW_ID.length);
        const text = readFileSync(file, "utf8");
        return { code: `export default ${JSON.stringify(text)};`, moduleType: "js" };
      }
      if (id.startsWith(PAGE_ID)) {
        const { html } = await pageMade(id.slice(PAGE_ID.length), app);
        return { code: `export default ${JSON.stringify(html)};`, moduleType: "js" };
      }
      return null;
    },
  };

  return {
    name: "app:server-bundle",
    apply: "build",
    async closeBundle() {
      const serverDir = join(app, ".output", "server");
      rmSync(serverDir, { recursive: true, force: true });
      mkdirSync(serverDir, { recursive: true });
      const { __APP_BRAND__: brand, __APP_ENGINE__: engine } = builtConstants(app);
      const bundled = (entry: string, file: string) => rolldownBuild({
        cwd: ROOT,
        input: join(ROOT, "src", entry),
        platform: "node",
        // Prefer ESM entrypoints (e.g. jsonc-parser's lib/esm over UMD's dynamic require).
        resolve: { mainFields: ["module", "main"] },
        transform: {
          target: "node22",
          define: {
            __APP_BRAND__: JSON.stringify(brand),
            __APP_ENGINE__: JSON.stringify(engine),
            ...(process.env.APP_COMMIT ? { __APP_COMMIT__: JSON.stringify(process.env.APP_COMMIT) } : {}),
          },
        },
        plugins: [rawAndPage],
        output: {
          file: join(serverDir, file),
          format: "esm",
          codeSplitting: false,
          minify: true,
          sourcemap: true,
        },
      });

      // The physics solver's threads are started from a file of their own, and MuJoCo + QuickJS look for their WASM binaries beside it.
      const results = [await bundled("server.ts", "index.mjs"), await bundled("cad/physics/headless.ts", "headless.mjs")];
      cpSync(fileURLToPath(import.meta.resolve("@mujoco/mujoco/mujoco.wasm")), join(serverDir, "mujoco.wasm"));
      cpSync(
        fileURLToPath(import.meta.resolve("@jitl/quickjs-ng-wasmfile-release-sync/wasm")),
        join(serverDir, "emscripten-module.wasm"),
      );

      const serverPackages = new Set<string>();
      for (const chunk of results.flatMap((r) => r.output)) {
        if (chunk.type !== "chunk") continue;
        for (const id of chunk.moduleIds) {
          const folder = packageFolder(id.replaceAll("\\", "/"));
          if (folder) serverPackages.add(folder);
        }
      }
      const packagesDir = join(app, ".output", "packages");
      mkdirSync(packagesDir, { recursive: true });
      writeFileSync(join(packagesDir, "server.json"), `${JSON.stringify([...serverPackages].sort(), null, 1)}\n`);
      copyRuntimePackages(serverDir);
    },
  };
}

/**
 * The framework's Vite config, for the app whose folder it is handed: an
 * app's own config is this called with its folder
 * (apps/product/vite.config.ts), so you run, build and deploy the app from
 * its folder. Vite's root is the checkout (`src/` and `packages/`); what is
 * the app's is its folder's: its brand (`scripts/imports.ts`), its build
 * output (`<app>/.output`), and the dependency cache its dev server keeps
 * (`<app>/node_modules/.vite`).
 */
export const workbench = (app: string) =>
  defineConfig(({ command }) => ({
    root: ROOT,
    cacheDir: join(app, "node_modules", ".vite"),
    define: { ...commit(command) },
    // Ignore generated build caches, local document state, and nested worktree
    // folders so Vite does not reload the page mid-turn when tool caches change.
    server: {
      headers: {
        "X-Frame-Options": "DENY",
        "Content-Security-Policy": "frame-ancestors 'none'",
      },
      watch: { ignored: [`${ROOT}/.cache/**`, `${ROOT}/.cad/**`, `${ROOT}/apps/*/.output/**`] },
      // The names a server of the person's own answers, the production server's
      // too (@platform/shared/hosts.ts): this machine's, and those .env's APP_HOSTS
      // lists, as a VPN that forwards other devices here names it.
      allowedHosts: answeredHosts(ownEnv().APP_HOSTS),
      // Under the browser tests, a request that fails once on the server —
      // "aborted", its page closed under it on a loaded CI runner — must not
      // put Vite's full-screen error overlay over the app: it swallows the
      // next click and the test fails as "element intercepts pointer events"
      // instead of saying what broke. A real failure still shows as a failed
      // assertion.
      ...(process.env.APP_E2E ? { hmr: { overlay: false } } : {}),
    },
    build: {
      outDir: join(app, ".output", "public"),
      emptyOutDir: true,
      sourcemap: false,
    },
    optimizeDeps: { exclude: SERVER_ONLY, entries: ["index.html", "src/routes/**/*.tsx"] },
    plugins: [
      devApiServer,
      shippedPackages(app),
      serverBundle(app),
      ...(process.env.APP_E2E ? [idleConnectionsStay] : []),
      // The brand and engine hash the build carries, its icon and manifest, and its `?page` bundles (scripts/imports.ts).
      configuration(app),
      tailwindcss(),
      viteReact(),
    ],
  }));
