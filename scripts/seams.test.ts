import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { expect, it } from "vitest";

/** Exports no code but a test's takes: a seam made for a test. Those from before the rule, held both ways, so the list only shrinks. */
const STILL = `
packages/desktop/notices.ts NoticesMissing
packages/desktop/update.ts applyShellArchive
packages/agent/acp/agents.ts launched
packages/agent/acp/session.ts pickSessionMode
packages/agent/acp/status.ts installCommands
packages/agent/acp/status.ts loginCommands
src/cad/build123d/libdocs.ts searchDocs
src/cad/checks.ts surfaceCheck
src/cad/checks/loop.ts spread
src/cad/checks/sweep.ts sweepProgram
src/cad/drawings.ts STROKE
src/cad/import/convert.ts moduleName
src/cad/moves.ts between
src/cad/moves.ts movesAt
src/cad/print/bom/shop.ts NOTHING_TO_SHOP
src/cad/print/bom/shop.ts shopRequest
src/cad/print/requests.ts ONE_FILAMENT
src/cad/print/requests.ts amsRequest
src/cad/print/steps.ts valueText
src/cad/shapes.ts Printability
src/commands/guide.ts Door
src/commands/guide.ts SectionInputs
src/document/driver.ts NONE
src/engine/build/engine.ts startEngine
src/engine/build/outputs.ts readOutput
src/engine/build/runner.ts cannotRender
src/engine/build/runner.ts spawnProgram
src/store/project.ts RENDER
`
  .trim()
  .split("\n");

const ROOT = join(import.meta.dirname, "..");

it("the code exports nothing for a test alone: a test goes through what the code itself uses", () => {
  const { stdout } = spawnSync(process.execPath, [join(ROOT, "node_modules/knip/bin/knip.js"), "--production", "--include", "files,exports,types", "--reporter", "json", "--no-exit-code"], { cwd: ROOT, encoding: "utf8" });
  const { issues } = JSON.parse(stdout) as { issues: Array<{ file: string } & Record<"files" | "exports" | "types", Array<{ name: string }>>> };
  const found = issues.flatMap((i) => [...i.exports, ...i.types].map((e) => `${i.file} ${e.name}`).concat(i.files.map(() => i.file)));
  expect({ new: found.filter((f) => !STILL.includes(f)).sort(), gone: STILL.filter((f) => !found.includes(f)) }).toEqual({ new: [], gone: [] });
});
