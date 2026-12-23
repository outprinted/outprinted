import { resolve } from "node:path";
import { build as vite, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { configuration } from "./imports.ts";

/**
 * A page bundled into one HTML file (`./x.tsx?page`, imports.ts
 * `pageOf`): the module and everything it imports, its styles among them,
 * as the one <script> and the one <style> of a file that needs nothing
 * beside it. What a chat that draws MCP Apps is handed as a document's view
 * (the core's src/mcp/server.ts), which it draws in a frame of its own that
 * reaches no address, so nothing of the page can be fetched after it.
 *
 * Built by Vite as the app's page is, with React, Tailwind and the
 * configuration's constants, the app's whose folder the build is of, in a
 * process of its own: this file, run by Node with the page's module and
 * the app's folder, which writes out the page and the files it was made of
 * as JSON. What Node runs asks for the page in the middle of an import that
 * cannot wait (import-hooks.ts), so every build and runner asks for it the
 * same way; the dev server watches the files, so an edit of one makes the
 * page again at its next import.
 *
 * What its modules import only as they need it (`import()`: the
 * viewport's clip recorder) is left out: a page that reaches no address
 * cannot fetch it, and in the one file it would be carried for nothing. Such
 * an import fails, saying so.
 */

const ROOT = resolve(import.meta.dirname, "..");

/** An import a page makes as it needs it, left out of the one file: the module it gets fails as it is loaded. */
const LEFT_OUT = "\0app:page-left-out:";
const leftOut: Plugin = {
  name: "app:page-left-out",
  enforce: "pre",
  resolveDynamicImport: (specifier) => (typeof specifier === "string" ? LEFT_OUT + specifier : null),
  load: (id) => (id.startsWith(LEFT_OUT) ? `throw new Error(${JSON.stringify(`${id.slice(LEFT_OUT.length)} is not in this page: a page of one file reaches nothing it would load as it needs it`)});` : null),
};

/**
 * A script's text as it may stand inside <script>: the HTML parser ends
 * the element at the first `</script`, whatever the script means by it, so
 * that is written `<\/script`, which every string, regular expression and
 * comment reads the same. Past `<!--` and then `<script` (which React's
 * DOM says, making an element) the parser would no longer end it at all,
 * so a script that says `<!--` is refused, by name, rather than sent as a
 * page that breaks.
 */
function inline(code: string, tag: "script" | "style"): string {
  if (tag === "script" && code.includes("<!--")) throw new Error("the page's script says <!--, after which the HTML parser would not end it where it ends: change what bundles it");
  return code.replace(new RegExp(`</(${tag})`, "gi"), "<\\/$1");
}

async function build(entry: string, app: string | undefined): Promise<{ html: string; inputs: string[] }> {
  const built = await vite({
    configFile: false,
    root: ROOT,
    logLevel: "silent",
    mode: "production",
    // The configuration's constants, the app's brand among them, as the app's page is built with them.
    plugins: [leftOut, ...(app ? [configuration(app)] : []), tailwindcss(), react()],
    build: {
      write: false,
      minify: true,
      modulePreload: false,
      cssCodeSplit: false,
      assetsInlineLimit: () => true,
      rollupOptions: { input: entry, output: { format: "es", codeSplitting: false } },
    },
  });
  const outputs = (Array.isArray(built) ? built : [built]).flatMap((b) => ("output" in b ? b.output : []));
  const chunks = outputs.flatMap((o) => (o.type === "chunk" ? [o] : []));
  if (chunks.length !== 1) throw new Error(`${entry}: bundled into ${chunks.length} scripts, where a page of one file has one`);
  const css = outputs.flatMap((o) => (o.type === "asset" && o.fileName.endsWith(".css") ? [String(o.source)] : [])).join("\n");
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${css ? `<style>${inline(css, "style")}</style>` : ""}</head><body><div id="root"></div><script type="module">${inline(chunks[0].code, "script")}</script></body></html>`;
  return { html, inputs: chunks[0].moduleIds.filter((id) => id.startsWith("/")).map((id) => id.split("?")[0]) };
}

const [entry, app] = process.argv.slice(2);
// React's production build, as the page ships, whoever asks: Vite's dev server runs with NODE_ENV=development, which bundled React's development build, a sixth larger, whose owner stacks keep each element's first render's closures, a view's first mesh among them.
process.env.NODE_ENV = "production";
process.stdout.write(JSON.stringify(await build(entry, app || undefined)));
