import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * The second E2E dev server, with a scratch `APP_DOCS` folder and ahead range
 * checks enabled, for the specs playwright.config.ts runs on it (`OWN`):
 *
 *   node e2e/own.ts 3220
 */
const port = Number(process.argv[2]);
if (!port) throw new Error("usage: node e2e/own.ts <port>");

const env: NodeJS.ProcessEnv = { ...process.env, APP_DOCS: mkdtempSync(join(tmpdir(), "cad-own-docs-")), APP_E2E: "1", BAMBU_STUDIO: "/nonexistent/BambuStudio.conf" };
// Started in apps/product, as `pnpm dev` starts it: its Vite config, its lists, its brand.
// --bypass-lock lets this second Vite dev server run beside playwright.config.ts's primary server on Vite 8.4+.
const app = spawn("pnpm", ["vite", "dev", "--port", String(port), "--strictPort", "--bypass-lock"], { cwd: fileURLToPath(new URL("../apps/product", import.meta.url)), stdio: "inherit", env });

let ending = false;
function end(code = 0) {
  if (ending) return;
  ending = true;
  app.kill("SIGTERM");
  process.exit(code);
}
app.on("exit", (code) => end(code ?? 1));
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => end());
