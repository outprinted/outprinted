import { join } from "node:path";
import { defineConfig } from "vitest/config";
import { configuration } from "./scripts/imports.ts";

/**
 * Unit tests run under plain Node: the build's runner, the 3MF reader, the
 * program parser, the measure geometry, the document layer. None of them needs
 * the app's Vite plugins (React, Tailwind, server bundling), so this config
 * stands apart from vite.config.ts on purpose, with what every test file takes
 * as the app does (scripts/imports.ts): the app's brand and what names the
 * geometry code (src/engine/build/box.ts).
 */

/** The product app the tests run the core in, as its own build would: its lists and brand. */
const APP = join(import.meta.dirname, "apps", "product");

export default defineConfig({
  plugins: [configuration(APP)],
  test: {
    include: ["src/**/*.test.ts", "engine/**/*.test.ts", "scripts/**/*.test.ts", "apps/**/*.test.ts", "packages/**/*.test.ts"],
    environment: "node",
    // Nothing is made ahead of an ask (session.ts workAhead): every version a
    // test makes would start a sweep of its own, whose renders and change events
    // land in the tests after it; a test of work made ahead turns it on. Each
    // test file's documents go to a scratch folder of its own (src/testing/docs.setup.ts).
    // No test reaches the site the brand names, which library_docs asks for its kits:
    // one that wants a site stands one in (src/commands/site.testing.ts), any other
    // asks a port nothing answers on.
    env: { APP_AHEAD: "off", APP_SITE: "http://127.0.0.1:9" },
    globalSetup: ["src/cad/print/tools.setup.ts"],
    setupFiles: ["src/testing/docs.setup.ts", "src/testing/agent.setup.ts"],
    // A build is fast, but a program's first compile is not.
    testTimeout: 60_000,
    expect: { requireAssertions: true },
    hookTimeout: 60_000,
    // On Windows, half its threads: as many workers as it has leave none of the processor to the engine's work nobody waits on,
    // which the system gives what nothing else takes, and the engine's tests of that work ended past their time
    // (7 of 9 whole passes there, none of 9 on half, which are faster).
    ...(process.platform === "win32" ? { maxWorkers: "50%" } : {}),
  },
});
