import { execFile, execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import type { Plugin } from "vite";
import { sourcesOf } from "../src/engine/build/sources.ts";
import { type Brand, brandOf } from "@platform/shared/brand.ts";


/**
 * Build-time imports so server assets travel inside the bundle: `?raw` text
 * and `?page` single-file HTML bundles. Shared by Vite (`configuration`),
 * Vitest (`vitest.config.ts`), and Node (`import-hooks.ts`).
 */
const RAW = "?raw";
const PAGE = "?page";
const ROOT = resolve(import.meta.dirname, "..");

/** Whether a folder is an app's: it holds a brand.json. */
export const isApp = (dir: string): boolean => existsSync(join(dir, "brand.json"));

type As = "raw" | "page";

/** What an import of the build's own file names: the file and how it is taken; undefined for any other import. */
export function builtFile(id: string): { file: string; as: As } | undefined {
  if (id.endsWith(RAW)) return { file: id.slice(0, -RAW.length), as: "raw" };
  if (id.endsWith(PAGE)) return { file: id.slice(0, -PAGE.length), as: "page" };
  return undefined;
}

/** A page as one HTML file (`?page`), and the files it was made of: page.ts's answer. */
type Page = { html: string; inputs: string[] };
const PAGE_BUILDER = (entry: string, app: string | undefined) => [join(import.meta.dirname, "page.ts"), entry, app ?? ""];
const PAGE_OPTIONS = { cwd: ROOT, encoding: "utf8", maxBuffer: 256 << 20 } as const;

/** The page whose module is `entry`, as one HTML file, for the app whose folder is `app`, built by page.ts in a process of its own: waited for, where an import cannot wait (import-hooks.ts). */
const pageOf = (entry: string, app: string | undefined): Page => JSON.parse(execFileSync(process.execPath, PAGE_BUILDER(entry, app), { ...PAGE_OPTIONS, stdio: ["ignore", "pipe", "inherit"] })) as Page;

/** The same, while the process goes on answering: Vite's, whose dev server serves the app meanwhile. */
export async function pageMade(entry: string, app: string | undefined): Promise<Page> {
  const { stdout, stderr } = await promisify(execFile)(process.execPath, PAGE_BUILDER(entry, app), PAGE_OPTIONS);
  if (stderr) process.stderr.write(stderr);
  return JSON.parse(stdout) as Page;
}

/** The module such an import is: a text file's text or a page as one HTML file, made for the app whose folder is `app` (page.ts). */
export const builtSource = (file: string, as: As = "raw", app?: string): string => `export default ${JSON.stringify(as === "page" ? pageOf(file, app).html : readFileSync(file, "utf8"))};`;

/** A page as one file (`?page`) as Vite's plugins name it, by its module's path, so no other plugin reads it as the module. */
const PAGE_ID = "\0app:page:";

/**
 * Build-time constants injected via Vite `define` or `globalThis` (import-hooks.ts)
 * and read through `src/shared/built.ts`:
 * - `__APP_BRAND__`: the app's brand from `brand.json` (`brandOf`)
 * - `__APP_ENGINE__`: engine sources hash (`sourcesOf`) for build cache keys
 */
export function builtConstants(app: string | undefined): { __APP_ENGINE__: string; __APP_BRAND__?: Brand } {
  return { __APP_ENGINE__: sourcesOf(ROOT), ...(app ? { __APP_BRAND__: brandOf(app).brand } : {}) };
}

const ICON = "favicon.svg";
const MANIFEST = "manifest.webmanifest";

/** The page's web manifest: the brand's name, its icon, which a browser draws at any size, and the workbench's dark. */
const webManifest = (app: string) => {
  const { name } = brandOf(app).brand;
  return JSON.stringify({ name, short_name: name, start_url: "/", scope: "/", display: "standalone", background_color: "#0b0c0e", theme_color: "#0b0c0e", icons: [{ src: `/${ICON}`, sizes: "any", type: "image/svg+xml", purpose: "any" }] });
};

/**
 * Vite plugin providing build constants (`builtConstants`), `/favicon.svg`
 * and `/manifest.webmanifest`, and `?page` single-file HTML bundles for `app`.
 */
export const configuration = (app: string): Plugin => ({
  name: "app:configuration",
  enforce: "pre",
  config: () => {
    const { __APP_BRAND__: brand, __APP_ENGINE__: engine } = builtConstants(app);
    return { define: { __APP_BRAND__: JSON.stringify(brand), __APP_ENGINE__: JSON.stringify(engine) } };
  },
  transformIndexHtml(html) {
    return html.replace("<title></title>", `<title>${brandOf(app).brand.name}</title>`);
  },
  configureServer(server) {
    server.middlewares.use((req, res, next) => {
      const path = req.url?.split("?")[0];
      if ((req.method !== "GET" && req.method !== "HEAD") || (path !== `/${ICON}` && path !== `/${MANIFEST}`)) return next();
      res.setHeader("Content-Type", path === `/${ICON}` ? "image/svg+xml" : "application/manifest+json");
      res.end(path === `/${ICON}` ? brandOf(app).icon : webManifest(app));
    });
  },
  generateBundle() {
    if (this.environment.name !== "client") return;
    this.emitFile({ type: "asset", fileName: ICON, source: brandOf(app).icon });
    this.emitFile({ type: "asset", fileName: MANIFEST, source: webManifest(app) });
  },
  resolveId(source, importer) {
    if (!importer) return null;
    if (source.endsWith(PAGE)) return PAGE_ID + resolve(dirname(importer), source.slice(0, -PAGE.length));
    return null;
  },
  async load(id) {
    if (!id.startsWith(PAGE_ID)) return null;
    const { html, inputs } = await pageMade(id.slice(PAGE_ID.length), app);
    for (const file of inputs) this.addWatchFile(file);
    return `export default ${JSON.stringify(html)};`;
  },
});
