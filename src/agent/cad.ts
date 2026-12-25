import { mkdirSync } from "node:fs";
import type { AgentsKept } from "@platform/agent/acp/session.ts";
import { z } from "zod";
import { isOpen, unanswered } from "../cad/measure/sheet";
import { message as stageMessage } from "../cad/stage";
import { openWorkspace, workspaceDir } from "../commands/draft";
import { guide, guideTopic, reviewRequest } from "../commands/guide";
import { projectNote } from "../commands/project";
import { requests, type Worded } from "../commands/requests";
import { LABS_COMMANDS } from "../commands/table";
import { type Session, standingOf, withDocument } from "../document/session";
import { adviceAsked } from "../engine/output/advice";
import { brand } from "../shared/built";
import { json } from "@platform/shared/response.ts";
import { getBlob, putBlob } from "../store/blobs";
import { setup } from "../store/setup";
import { type ChatBody, type ChatMessage, messageText, withoutLabels } from "@platform/agent/protocol.ts";
import type { Blobs } from "@platform/agent/media.ts";
import type { AgentDoc } from "./document";
import type { OutcomeWords } from "@platform/agent/turn/outcome.ts";

/**
 * Concrete bindings between the ACP agent bridge (`src/agent/`) and the app's
 * CAD documents, checks, blobs, and MCP server.
 */

export const agentBlobs: Blobs = { get: getBlob, put: putBlob };

const ASKED = z.object({
  added: z.array(z.string()).optional(),
  resume: z.boolean().optional(),
  review: z.boolean().optional(),
  bug: z.boolean().optional(),
});
export type TurnAsked = z.infer<typeof ASKED> & { readonly [request: string]: unknown };

const askedRequest = (asked: Record<string, unknown>): Worded | undefined => requests().find((r) => asked[r.name] === true);

function countAttachments(mediaTypes: string[]): string {
  const videos = mediaTypes.filter((t) => t.startsWith("video/")).length;
  const photos = mediaTypes.length - videos;
  return [photos ? `${photos} photo${photos > 1 ? "s" : ""}` : "", videos ? `${videos} video${videos > 1 ? "s" : ""}` : ""].filter(Boolean).join(" and ");
}

/** The request as the document namer sees it (handling attachment-only first messages). */
function describeRequest(text: string, mediaTypes: string[]): string {
  const words = withoutLabels(text);
  if (!mediaTypes.length) return words;
  const what = countAttachments(mediaTypes);
  return words ? `${words}\n(with ${what} of the object attached)` : `(no text; ${what} of the object attached — name it from what was built)`;
}

/** Resolves `asked` flags and stage metadata into the turn's model text, or a 400/409 refusal. */
export async function prepareMessage(s: Session, body: ChatBody, { words, first }: { words: string; first?: ChatMessage }): Promise<{ text: string; request?: string; resumes?: boolean } | Response> {
  const asked = ASKED.safeParse(body.asked ?? {});
  const pointed = asked.success ? await stageMessage(s, body) : null;
  if (!asked.success || !pointed) return json({ error: "asked is not what the page sends" }, 400);
  const all = { ...(body.asked as Record<string, unknown> | undefined), ...asked.data };
  const request = askedRequest(all);
  const worded = request && (await request.words(s, words));
  if (worded && "refused" in worded) return json({ error: worded.refused }, 409);
  return {
    text: worded ? worded.text : await forModel(words, all, s, pointed),
    ...(asked.data.resume ? { resumes: true } : {}),
    ...(first ? { request: describeRequest(messageText(first), first.parts.flatMap((p) => (p.type === "file" ? [p.mediaType] : []))) } : {}),
  };
}

/** The message as the coding agent reads it, including pointed faces/drawings and slash/button modes. */
export async function forModel(text: string, a: TurnAsked, doc: Session, pointed: string[] = []): Promise<string> {
  if (a.resume) return "The previous turn ended before the part was finished. Check the current state with the tools — the workspace keeps any unbuilt work — then carry on from where it stopped and finish the part.";
  if (a.review) return reviewRequest(doc.history.length, text.trim());
  if (a.bug) return bugRequest(text.trim());
  const { added = [] } = a;
  const notes = [...pointed];
  if (added.length) notes.push(`The user added ${added.length === 1 ? "a file" : "files"} to the project with this message: ${added.join(", ")}.`);
  const place = await projectNote(doc);
  if (place) notes.push(place);
  if (doc.sheet && isOpen(doc.sheet)) {
    const answered = doc.sheet.steps.length - unanswered(doc.sheet).length;
    notes.push(`Measuring sheet ${doc.sheet.n} ("${doc.sheet.title}") is still open (${answered} of ${doc.sheet.steps.length} steps answered). If the user is declining to measure or giving sizes in chat instead, call measure({ dismiss: true }) so the sheet is no longer waiting.`);
  }
  return notes.length ? `${text}\n\n[${notes.join("\n")}]` : text;
}

function bugRequest(words: string): string {
  return [
    words ? `The user is reporting a problem with ${brand().name} itself, in their words: "${words}"` : `The user is reporting a problem with ${brand().name} itself, and added no words: find it in this conversation.`,
    `Write it up from their words and this conversation, and draft it once with report_issue: what ${brand().name} did and what it should have done, their words quoted as they wrote them, the fewest steps that show it again, and what was done in the program instead, if anything. Read what makes the report exact — the program, the last build's report, a look — but change nothing in the project.`,
    "Then say in one sentence that it is drafted: they review it on its card, and send it from there or dismiss it.",
  ].join("\n\n");
}

export const AGENT_WORDS: { gate: { again: string }; outcome: OutcomeWords } = {
  gate: { again: "Repair these and build again, or, if they cannot be resolved, say so in your reply." },
  outcome: {
    stopped: "Stopped here. What was built stays in the document, and any unfinished work is kept in the workspace; Resume carries on from it.",
    timeout: (limit) => `Stopped at the turn's ${limit} limit. What was built stays, and any unfinished work is kept; Resume carries on from it with a new limit.`,
    incomplete: (unmet) => `The turn ended with the part unfinished: ${unmet}.`,
    unchecked: "The part is built. Notes from the checks:",
  },
};

/** Advice keys a turn asks for, by its text, the conversation's first request and the project as it stands now: an agent says in the program that a part is to print, part way through the turn that makes it. */
export const askedForTurn = async (doc: Session, text: string, firstRequest?: string): Promise<ReadonlySet<string>> => new Set(await adviceAsked(`${firstRequest ?? ""}\n${text}`, standingOf(doc)));

/** ACP server endpoint and instructions for coding agents driven by this app. */
export const acpConfig = {
  server: () => ({ name: `${brand().id}_app`, url: `http://127.0.0.1:${process.env.PORT ?? 3000}/api/mcp` }),
  // Every agent reads the lean core guide beside this (@platform/agent/acp/session.ts), loading specialized topics on demand via read_guide.
  opening: (_doc: string, server = acpConfig.server().name) =>
    `You are building a part in ${brand().name}, inside its own app: the person sees the part beside this chat, and every version you build shows there at once. Its workspace is your working directory, and ${server} tools act on this document automatically. Reply to the person in plain words.`,
  guide: () => {
    const core = guideTopic(guide(setup().labs ? undefined : LABS_COMMANDS), "core");
    return "text" in core ? core.text : "";
  },
};

/** What the coding agents are given of the app, but for the folder they keep their files in, which the harness is made with, and the Python their commands run, which is kept in it (agent.ts). */
export const agentsKept: Omit<AgentsKept, "dir"> = {
  told: acpConfig,
  blobs: agentBlobs,
  // The document's workspace with its files written in, or the bare folder where they could not be.
  open: (doc: AgentDoc) =>
    withDocument(doc, () => openWorkspace(doc)).catch(() => {
      const dir = workspaceDir(doc.id);
      mkdirSync(dir, { recursive: true });
      return dir;
    }),
  // The desktop launcher's key to itself and where its reports and updates go (@platform/desktop/runtime.ts), and the printer's.
  hidden: ["APP_DESKTOP", `${brand().id.toUpperCase()}_REPORTS`, `${brand().id.toUpperCase()}_UPDATES`, "BAMBU_STUDIO", "BAMBU_LAN"],
};
