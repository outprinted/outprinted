import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Regenerates `src/cad/build123d/examples/<id>.png` and `pictures.json` by
 * rendering each example from the isometric view. Run after changing an
 * example's program; `examples.test.ts` fails until pictures match:
 *
 *   cd apps/product && node --import ../../scripts/import-hooks.ts ../../scripts/example-pictures.ts
 */
const DIR = join(import.meta.dirname, "..", "src", "cad", "build123d", "examples");

// What the renders keep is this run's alone, not the checkout's documents.
process.env.APP_DOCS = mkdtempSync(join(tmpdir(), "cad-example-pictures-"));
const [{ keptRender }, { after }, { output }, { EXAMPLES }, { BUILD123D }] = await Promise.all([
  import("../src/engine/build/runner"),
  import("../src/cad/jobs"),
  import("../src/cad/mesh/names"),
  import("../src/cad/build123d/examples"),
  import("../src/cad/build123d/names"),
]);

const made: Record<string, string> = {};
for (const { id, program: code } of EXAMPLES) {
  if (readFileSync(join(DIR, `${id}${BUILD123D.sources[0]}`), "utf8") !== code) throw new Error(`${id}: the server's program is not examples/${id}${BUILD123D.sources[0]}`);
  const { run } = await keptRender(code, { format: "objects", after: (key) => [after("pictures", output(key), { views: ["isometric"], width: 480, height: 320 })] });
  const [shot] = run.ok && run.made ? run.made[0].result : [];
  if (!shot) throw new Error(`${id} did not render: ${run.errors.join("\n")}`);
  writeFileSync(join(DIR, `${id}.png`), Buffer.from(shot.dataUrl.slice(shot.dataUrl.indexOf(",") + 1), "base64"));
  made[id] = createHash("sha256").update(code).digest("hex");
  console.log(`src/cad/build123d/examples/${id}.png`);
}
writeFileSync(join(DIR, "pictures.json"), `${JSON.stringify(made, null, 2)}\n`);
process.exit(0);
