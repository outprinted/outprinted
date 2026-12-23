import { memo, perProcess } from "@platform/shared/process.ts";
import { cannotSlice } from "../../cad/print/slice";
import { type RenderResult, renderProgram } from "../../engine/build/runner";
import { json } from "@platform/shared/response.ts";
import { documentStore } from "../../store/store";

/**
 * Health check: verifies document storage and renders a minimal build123d
 * probe (cached for 60s), plus slicer availability. Returns 200 when healthy,
 * 503 with errors otherwise.
 */
const KEPT = 60_000;
const PROBE = "from build123d import *\nfrom ocp_vscode import show\n\nshow(Box(1, 1, 1))\n";

/** One that failed, or threw, is asked again by the next request. */
const probes = perProcess("health-probe", () => memo<string, Promise<RenderResult>>({ keep: (r) => (r.ok && r.output.length ? KEPT : 0) }));

const rendered = (): Promise<RenderResult> => probes.get("build123d", () => renderProgram(PROBE, { format: "objects", now: true }));

export const HANDLERS = {
  GET: async () => {
    const problem = documentStore.problem();
    if (problem) return json({ ok: false, errors: [problem] }, 503);
    const run = await rendered();
    if (!(run.ok && run.output.length)) return json({ ok: false, errors: run.errors }, 503);
    const why = cannotSlice();
    return json({ ok: true, ms: run.ms, cannot: why === null ? [] : [why] });
  },
};
