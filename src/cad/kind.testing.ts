import type { Build } from "../engine/build/state";
import { renderProject } from "../engine/build/render";
import type { CadReport } from "./shared";

/** Build a project as a part without a document, for tests. */
export function buildPart(project: { code: string; filesId?: string }, signal?: AbortSignal): Promise<{ report: CadReport; build?: Build; unfinished?: true }> {
  return renderProject(project, signal) as Promise<{ report: CadReport; build?: Build; unfinished?: true }>;
}
