import { delimiter, join } from "node:path";
import { defineConfig } from "@playwright/test";
import { freePort } from "./scripts/port.ts";

/**
 * Browser tests drive the real app: the dev server on its own port, with its
 * documents in a scratch directory so test parts never land in .cad/.
 * No model is involved; documents are seeded through the document API.
 *
 * The port is a free one, picked for each run, so any number of checkouts run
 * the suite at once; a fixed one made a second worktree's run fail at once
 * while the first held it. Playwright loads this file again in each worker,
 * which inherits the environment and so the port picked here.
 *
 * A second server (`e2e/own.ts`) keeps ahead range checks enabled for the
 * runtime agent-off toggle and ahead range checks (`without-agent.spec.ts`),
 * and holds the printer the person picks, which is the server's, for every
 * page (`printer.spec.ts`), running serially under the `own` project.
 * Everything else runs on the first server under `chromium`, which no
 * printer is picked on. Its opencode is the fake ACP agent
 * (e2e/fixtures/agents), for a turn the page drives through the server to an
 * agent and back (agent-question.spec.ts). A third is a stand-in for the site
 * (`e2e/site.ts`), which the first server signs in to, publishes on, and opens
 * shared parts and installs kits from (`publish.spec.ts`).
 */
const free = () => freePort("localhost");
process.env.APP_E2E_PORT ??= String(await free());
process.env.APP_E2E_OWN_PORT ??= String(await free());
process.env.APP_E2E_SITE_PORT ??= String(await free());
const PORT = Number(process.env.APP_E2E_PORT);
const OWN_PORT = Number(process.env.APP_E2E_OWN_PORT);
const SITE = `http://127.0.0.1:${process.env.APP_E2E_SITE_PORT}`;
/** Specs running against the `own` server (serialized so runtime setup.agent toggling and the printer picked never race). */
const OWN = ["without-agent.spec.ts", "printer.spec.ts"];

export default defineConfig({
  testDir: "e2e",
  outputDir: ".cache/test-results",
  timeout: 60_000,
  expect: { timeout: 15_000 },
  // One retry in CI only: the dev server transforms each module on its first
  // request, and on a loaded runner a test now and then runs out of its
  // minute. A test that fails twice is a real failure; locally nothing is
  // retried, so a flake is visible.
  retries: process.env.CI ? 1 : 0,
  // The tests of a file are spread across the workers, as those of
  // different files are: chat.spec.ts's forty took three minutes on one
  // worker, which the others had finished long before. What a test costs
  // is Chromium's, drawing WebGL in software, not the servers' (Playwright's
  // own and the engine a few percent): on 16 cores the suite took 2.3 min on
  // 4 workers, 1.9 on 6 and 1.7 on 8, and WebGL on the GPU made it no faster.
  workers: 6,
  fullyParallel: true,
  reporter: [["list"]],
  use: {
    baseURL: `http://localhost:${PORT}`,
    viewport: { width: 1280, height: 800 },
    // Recorded for a test run again, CI's retry: kept for every test and
    // let go of once it passed, a trace took a fifth of the suite's processor
    // time. A failure here is run again with `--trace on`.
    trace: "on-first-retry",
  },
  webServer: [
    {
      // In the product app's folder, as `pnpm dev` starts it: its Vite config, its lists.
      // --bypass-lock lets this server run alongside e2e/own.ts (or a developer's `pnpm dev`) on Vite 8.4+.
      command: `pnpm vite dev --port ${PORT} --strictPort --bypass-lock`,
      cwd: "apps/product",
      // Wait for the dev server to answer before starting browser workers.
      url: `http://localhost:${PORT}/`,
      reuseExistingServer: false,
      timeout: 120_000,
      // Nothing made ahead of an ask (document/ahead.ts workAhead): every document a
      // spec seeds would have its ranges checked as it lands, where the specs
      // hold what the panel offers before it is asked; the `own` server keeps
      // ahead checks enabled (without-agent.spec.ts).
      env: {
        APP_DOCS: `/tmp/cad-e2e-docs-${process.pid}`,
        APP_E2E: "1",
        APP_AHEAD: "off",
        BAMBU_STUDIO: "/nonexistent/BambuStudio.conf",
        PATH: `${join(import.meta.dirname, "e2e", "fixtures", "agents")}${delimiter}${process.env.PATH}`,
        FAKE_ACP_STATE: `/tmp/cad-e2e-acp-${process.pid}`,
        APP_SITE: SITE,
      },
    },
    {
      command: `node e2e/own.ts ${OWN_PORT}`,
      url: `http://localhost:${OWN_PORT}/`,
      reuseExistingServer: false,
      timeout: 120_000,
    },
    {
      command: `node --import ./scripts/import-hooks.ts e2e/site.ts ${process.env.APP_E2E_SITE_PORT}`,
      url: `${SITE}/`,
      reuseExistingServer: false,
      timeout: 60_000,
    },
  ],
  projects: [
    {
      name: "chromium",
      testIgnore: OWN,
      use: {
        browserName: "chromium",
        // WebGL in headless Chromium: SwiftShader, no GPU required. A microphone that hums a tone, let in without asking, for dictation (dictate.spec.ts).
        launchOptions: { args: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist", "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] },
      },
    },
    {
      name: "own",
      testMatch: OWN,
      fullyParallel: false,
      use: {
        browserName: "chromium",
        baseURL: `http://localhost:${OWN_PORT}`,
        permissions: ["clipboard-read", "clipboard-write"],
      },
    },
  ],
});
