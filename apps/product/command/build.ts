import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { packageNotice, writeNotices } from "@platform/desktop/notices.ts";
import { packageFolder } from "@platform/shared/bundled.ts";
import { build } from "rolldown";

import { desktopVersion, ROOT } from "../runtime/pins.ts";
import { ABOUT } from "./about.ts";
import { brand, engines, homepage, icon, KEYWORDS, license, repo } from "./listed.ts";

/**
 * Builds the app's command as the npm package of the app's id, in
 * `.cache/command/` or the folder named, and packs it there as npm would
 * publish it (`<id>-<version>.tgz`): one program with all it runs (main.ts),
 * what the app's server of this version says of itself (listing.ts), and the
 * licenses of what it carries. Beside it goes `server.json`, which lists it in
 * the MCP registry (.github/workflows/publish.yml). `pnpm pack:command`; try
 * it as `npx -y <the .tgz> help`.
 */

const APP = resolve(import.meta.dirname, "..");
const OUT = process.argv[2] ? resolve(process.env.INIT_CWD ?? process.cwd(), process.argv[2]) : join(ROOT, ".cache", "command");
const version = desktopVersion();
const program = `${brand.id}.mjs`;
/** Its name in the MCP registry, which goes by the repository, and which the package has to give itself too. */
const mcpName = repo && `io.github.${new URL(repo).pathname.slice(1)}`;

rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });

// In an environment of its own: the server's words name where a machine's settings have its links.
const docs = mkdtempSync(join(tmpdir(), "listing-"));
try {
  const { PATH, HOME, SystemRoot } = process.env;
  execFileSync(process.execPath, ["--import", "../../scripts/import-hooks.ts", "command/listing.ts", join(OUT, "listing.json")], { cwd: APP, env: { PATH, HOME, SystemRoot, APP_DOCS: docs }, stdio: "inherit" });
} finally {
  rmSync(docs, { recursive: true, force: true });
}

const { output } = await build({
  cwd: ROOT,
  input: join(import.meta.dirname, "main.ts"),
  platform: "node",
  // ES modules where a package has them: jsonc-parser's other form requires its own files, which one program has not.
  resolve: { mainFields: ["module", "main"] },
  logLevel: "warn",
  transform: { target: "node22", define: { __APP_BRAND__: JSON.stringify(brand), __APP_VERSION__: JSON.stringify(version), __APP_ICON__: JSON.stringify(icon.toString("utf8")) } },
  output: { file: join(OUT, program), format: "esm", codeSplitting: false, banner: "#!/usr/bin/env node" },
});

const carried = new Set(output.flatMap((chunk) => (chunk.type === "chunk" ? chunk.moduleIds.flatMap((id) => packageFolder(id.replaceAll("\\", "/")) ?? []) : [])));
if (carried.size) writeNotices(OUT, "THIRD_PARTY_NOTICES", `What ${brand.name}'s command ${version} carries of others, and their licenses`, [...carried].map((dir) => packageNotice(resolve(ROOT, dir), "the command")));
for (const file of ["LICENSE", "README.md"]) copyFileSync(join(ROOT, file), join(OUT, file));
writeFileSync(
  join(OUT, "package.json"),
  `${JSON.stringify(
    {
      name: brand.id,
      version,
      description: `${brand.name}: ${ABOUT} — local parametric 3D CAD (build123d), printability checks, and OrcaSlicer over MCP.`,
      keywords: KEYWORDS,
      ...(homepage ? { homepage } : {}),
      // Where npm looks for the README's pictures, and what a package published by the repository's own workflow has to name.
      ...(repo ? { repository: { type: "git", url: `git+${repo}.git` }, bugs: `${repo}/issues`, mcpName } : {}),
      license,
      type: "module",
      engines,
      bin: { [brand.id]: program },
    },
    null,
    2,
  )}\n`,
);
execFileSync("npm", ["pack", "--silent"], { cwd: OUT, stdio: "inherit", shell: process.platform === "win32" });
if (repo)
  writeFileSync(
    join(OUT, "server.json"),
    `${JSON.stringify(
      {
        $schema: "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json",
        name: mcpName,
        title: brand.name,
        description: `${ABOUT[0]!.toUpperCase()}${ABOUT.slice(1)}: 3D CAD, checks and slicing, as MCP tools.`,
        ...(homepage ? { websiteUrl: homepage } : {}),
        repository: { url: repo, source: "github" },
        version,
        packages: [{ registryType: "npm", identifier: brand.id, version, runtimeHint: "npx", transport: { type: "stdio" }, packageArguments: [{ type: "positional", value: "mcp" }] }],
      },
      null,
      2,
    )}\n`,
  );
