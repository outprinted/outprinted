import type { BuildState } from "../../engine/build/state";
import { keepMade, streamMade } from "../../engine/build/outputs";
import type { Exporter } from "../../engine/output/exporter";
import { renderProgram, timeoutFrom } from "../../engine/build/runner";
import { STEP, SVG } from "../../shared/exports";
import { refOf, withProject } from "../../store/project";

/**
 * On-demand build123d exporters (STEP and 2D blueprint SVG), reusing runner.py's
 * cached B-Rep operations and persisting each generated file beside the build.
 */
function rerunExporter(
  format: typeof STEP | typeof SVG,
  { contentType, what, refused = () => undefined }: { contentType: string; what: string; refused?: (shown: NonNullable<BuildState["shown"]>) => string | undefined },
): Exporter {
  return {
    id: format.id,
    ofBuild: format.ofBuild,
    asBuilt: format.asBuilt,
    async make(s) {
      const { shown } = s;
      if (!shown) return null;
      const why = refused(shown);
      if (why) return { refused: why };
      const name = `${shown.output}.${format.id}`;
      const kept = await streamMade(name);
      if (kept) return { body: kept, contentType };
      const ran = await withProject(refOf(shown), () => renderProgram(shown.code, { format: format.id, timeoutMs: timeoutFrom(shown.ms), now: true }));
      if (!ran.ok || !ran.output.length) return { refused: ran.errors[0] ?? `the build has no ${what}: build the part again` };
      const bytes = new Uint8Array(ran.output);
      keepMade(name, bytes);
      return { body: bytes, contentType };
    },
  };
}

/** The STEP export: the build's solids as they are built, with their assembly's tree, labels and colors. */
export const STEP_EXPORTER = rerunExporter(STEP, { contentType: "model/step", what: "STEP" });

/** The dimensioned 2D orthographic blueprint SVG, drawn from the exact B-Rep solids; none of a build with nothing in it to draw. */
export const SVG_EXPORTER = rerunExporter(SVG, {
  contentType: "image/svg+xml",
  what: "blueprint SVG",
  refused: (shown) => {
    const empty = shown.report.diagnostics.find((d) => d.code === "empty-geometry");
    return empty && `there is nothing to draw: ${empty.message}`;
  },
});
