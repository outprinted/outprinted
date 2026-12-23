import { createHash } from "node:crypto";
import { isProject } from "../document/projects";
import type { Verdict } from "@platform/agent/turn/gate.ts";
import { announce, type Session, standingOf } from "../document/session";
import { completionUnmet } from "../engine/checks/verify";

/**
 * Completion gate checked when an agent turn finishes (@platform/agent/turn/gate.ts):
 * passes if the turn neither changed nor built the project; otherwise requires
 * no unbuilt edits and no unmet handover checks (`engine/checks/verify.ts` `completionUnmet`).
 */

/** A short hash of what it is made of. */
const hashed = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("base64url").slice(0, 22);

/** Whether the workspace holds changes past the build: a failed build is kept as the draft too, and is the build. */
const unbuilt = (s: Session) => !!s.draft && (s.draft.code !== s.code || (s.draft.filesId ?? null) !== (s.filesId ?? null));

/**
 * A mark of the project as it stands (session.ts standingOf): its program
 * and files, the unbuilt changes' where there are any, and whether they are
 * built. Another mark is another project, or one built since: changes an
 * earlier turn left, which this one built, are this one's to answer for. The
 * same mark, the project as it was. Cheap: nothing is built or read but the
 * document in memory.
 */
export const projectMark = (s: Session): string => {
  const { code, filesId } = standingOf(s);
  return hashed([code, filesId ?? null, unbuilt(s)]);
};

/** What is said of changes written and not built, which no check can see. */
const UNBUILT = "the project holds changes that are not built yet";

/** Initial status shown in the chat rail while handover validation runs before a check names itself. */
const CHECKING = "Checking the part…";

/**
 * What the gate finds unmet in a project that changed, the advice `asked`
 * held to, and the state its verdict belongs to (a verdict is given once
 * per state: the harness's `unmetOnce`). Changes
 * not built come first and alone: the checks would read the version
 * before them. What the checks worked out is the view's, kept with it, and
 * the pages are told: nothing else moves the document as a
 * turn ends, and the panel went on saying the ranges were not checked.
 */
export async function unmetIn(
  s: Session,
  asked: ReadonlySet<string>,
  scope: object = s,
  onCheck?: (label: string) => void,
): Promise<Verdict> {
  // With no program there is nothing to build, and a turn held to a build shows a stand-in: one that wrote a page or notes before any part, or a lead's that plans the parts and asks for sizes, its assembly waiting for their builds. A program the turn emptied is one it took away.
  if (!standingOf(s).code.trim() && (isProject(s) || !s.code.trim())) return { state: JSON.stringify(["no program", projectMark(s)]), unmet: [], unchecked: [] };
  if (unbuilt(s)) return { state: JSON.stringify(["unbuilt", projectMark(s)]), unmet: [UNBUILT], unchecked: [] };
  onCheck?.(CHECKING);
  return completionUnmet(s, asked, scope, () => announce(s), onCheck);
}
