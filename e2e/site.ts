import { fileURLToPath } from "node:url";
import { cube, py } from "../src/cad/build123d/programs.testing";
import { standInSite } from "../src/commands/site.testing";

/**
 * The site the browser tests' app publishes to and opens parts and kits
 * from (playwright.config.ts `APP_SITE`): the unit tests' stand-in
 * (src/commands/site.testing.ts) on a port of its own, holding a part
 * someone shared whose code only draws, one whose code reaches files, and
 * a kit; its own page to Allow a sign-in at is what a spec's popup opens.
 *
 *   node --import ./scripts/import-hooks.ts e2e/site.ts 3230
 */

/** A part shared with a program that only draws. */
export const DRAWS = { id: "Cube2share", name: "Shared cube", author: "Grace" };
/** A part shared with a program that reads files. */
export const FURTHER = { id: "Reads2disk", name: "Cube from a file", author: "Mallory" };
/** A kit whose code only draws. */
export const KIT = { slug: "rounded", name: "Rounded blocks", author: "Grace" };

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.argv[2]);
  if (!port) throw new Error("usage: node --import ./scripts/import-hooks.ts e2e/site.ts <port>");
  const site = await standInSite({ port });
  site.seedPart({ ...DRAWS, program: { format: 1, files: [{ path: "main.py", text: cube(12) }] } });
  site.seedPart({ ...FURTHER, program: { format: 1, files: [{ path: "main.py", text: py("import os\n\nshow(Box(1, 1, 1))") }] } });
  site.seedKit({
    ...KIT,
    files: [
      { path: "__init__.py", text: 'from build123d import *\n\n\ndef rounded(size: float = 10) -> Part:\n    """A cube with its edges rounded."""\n    return fillet(Box(size, size, size).edges(), size / 10)\n' },
      { path: "README.md", text: "# Rounded blocks\n\n`rounded(size)` makes a cube with its edges rounded.\n" },
    ],
    summary: "Cubes with their edges rounded.",
    asks: ["a rounded cube"],
  });
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => void site.close().then(() => process.exit(0)));
}
