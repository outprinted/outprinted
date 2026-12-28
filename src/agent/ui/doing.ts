import { getToolName, isToolUIPart, type PermissionResolution, type QuestionSettled, type ToolUIPart } from "@platform/agent/protocol.ts";
import type { Doing } from "../../ui/workbench/rail";
import type { ChatMessage } from "./cards";
import { runningWords } from "./ToolCard";

/**
 * What the agent is at, from the answer as it streams (rail.ts `Doing`): a
 * few words for the stage, where the person looks at the part and not at the
 * conversation, and the text of its edits since it last built.
 */

/** Between steps, and at a step whose name says nothing of the part. */
export const STILL = "Still working…";

/** The coding agents' own tools that write a file, as each names them, where the agent does not say the kind. */
const WRITES = /^(write|edit|multi_?edit|create|replace|apply_patch|str_replace)/i;
/** Those that look something up or run something: that a file is read says nothing to a person watching the part. */
const HOUSEKEEPING = /^(read|glob|grep|bash|search|list|ls|find|run_command|shell|view_file|todo|task|toolsearch)/i;

const running = (p: ToolUIPart) => p.state === "input-streaming" || p.state === "input-available";

const writes = (p: ToolUIPart) => p.kind === "edit" || (!p.kind && WRITES.test(getToolName(p)));

function saidOf(p: ToolUIPart): string {
  const name = getToolName(p);
  if (name === "build_project") return "Building";
  if (writes(p)) return "Working on the part";
  if (p.kind === "read" || p.kind === "search" || p.kind === "execute" || HOUSEKEEPING.test(name)) return STILL;
  return runningWords(p);
}

/** The text a call writes: the lines its diff leaves in place, or, before it has one, every word it was given but the ones it replaces. */
function textOf(p: ToolUIPart): string {
  const diffs = (p.output as { diffs?: Array<{ hunks?: Array<{ lines?: string[] }> }> } | null | undefined)?.diffs;
  if (Array.isArray(diffs)) return diffs.flatMap((d) => d.hunks ?? []).map((h) => (h.lines ?? []).filter((l) => !l.startsWith("-")).map((l) => l.slice(1)).join("\n")).join("\n\n");
  const given = (v: unknown): string[] => (typeof v === "string" ? [v] : Array.isArray(v) ? v.flatMap(given) : v && typeof v === "object" ? Object.entries(v).flatMap(([k, x]) => (/^old|^target|path|description/i.test(k) ? [] : given(x))) : []);
  return given(p.input).join("\n");
}

export function doingOf(answer: ChatMessage | undefined): Doing {
  const parts = answer?.role === "assistant" ? answer.parts : [];
  const settled = new Set(parts.flatMap((p) => (p.type === "data-permission-resolved" || p.type === "data-question-settled" ? [(p.data as PermissionResolution | QuestionSettled).id] : [])));
  const asks = parts.some((p) => (p.type === "data-permission" || p.type === "data-question") && !settled.has((p.data as { id: string }).id));
  const calls = parts.filter(isToolUIPart);
  const built = calls.map((p) => getToolName(p) === "build_project" && p.state === "output-available" && (p.output as { ok?: boolean } | null)?.ok !== false).lastIndexOf(true);
  const now = calls.filter(running).at(-1);
  return {
    said: asks ? "Waiting for your answer" : now ? saidOf(now) : STILL,
    writing: calls.slice(built + 1).filter(writes).map(textOf).join("\n\n"),
  };
}
