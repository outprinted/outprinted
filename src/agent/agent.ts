import { join } from "node:path";
import { json } from "@platform/shared/response.ts";
import { once } from "@platform/shared/process.ts";
import { BUILD123D } from "../cad/build123d/names";
import { DOCUMENT_ID, documentExists, getSession, inUse, persist, type Session } from "../document/session";
import { DOCS } from "../store/store";
import { answerQuestion, keepAgentsIn, resolvePermission } from "@platform/agent/acp/session.ts";
import { conversationRoutes } from "@platform/agent/conversationRoutes.ts";
import { acpTurns, onAgent } from "./acp/turn";
import { voiceInUse } from "./acp/codexRealtime";
import { openVoiceStream, startVoice, stopVoice } from "./acp/voice";
import { AGENT_WORDS, agentBlobs, agentsKept, forModel, prepareMessage, type TurnAsked } from "./cad";
import { type AgentDoc, agentDoc } from "./document";
import { agentsPython } from "./python";
import { landed, mediaKey } from "@platform/agent/media.ts";
import type { Received, TurnSettings, UIMessage } from "@platform/agent/protocol.ts";
import { admission } from "@platform/agent/turn/admit.ts";
import { bookkeeping } from "@platform/agent/turn/bookkeeping.ts";
import type { TurnInput, TurnResult } from "@platform/agent/turn/types.ts";

export { forModel, type TurnAsked };

/** Create the ACP-only agent harness bound directly to `Session` / `AgentDoc` and `src/cad/`. */
export function createAgent(opts: { dataDir?: string } = {}) {
  const dataDir = opts.dataDir ?? DOCS;
  const book = bookkeeping<AgentDoc>(persist);
  const agents = join(dataDir, "agents");
  keepAgentsIn({ ...agentsKept, dir: agents, environment: (base) => agentsPython(join(agents, "python"), base) });

  const acp = acpTurns({ book });

  const messages = async (id: string): Promise<UIMessage[]> => {
    const doc = await getSession(id).then(agentDoc, () => undefined);
    return doc && !voiceInUse(id) ? acp.messages(doc) : [];
  };

  const media = async (id: string, hash: string): Promise<Uint8Array | null> => {
    if (!DOCUMENT_ID.test(id)) return null;
    const key = mediaKey(id, hash);
    if (!key) return null;
    await landed(key);
    return agentBlobs.get(key);
  };

  const run = async (input: TurnInput<AgentDoc>): Promise<TurnResult> => {
    if (!onAgent(input.model ?? input.doc.model)) {
      throw new Error("No coding agent model selected. Install or sign in to a coding agent in Settings → Coding agents, then pick a model.");
    }
    return acp.run(input);
  };

  const open = async (id: string): Promise<AgentDoc> => agentDoc(await getSession(id));
  const admit = admission({ book, open, inUse, blobs: agentBlobs, words: AGENT_WORDS.outcome, prepare: prepareMessage, messages, runTurn: run, noun: "part", blocked: (id) => voiceInUse(id) ? json({ error: "End live voice mode before sending a message on this document." }, 409) : undefined });

  return {
    runTurn: run,
    send: admit.send,
    /** Queue `text` as the document's next message, which its model reads after the step it is on where a turn runs; else, unless `send` is false, it starts one (src/agent/lead.ts). `received`: as the chat shows it, another document's. */
    async tell(id: string, text: string, settings: TurnSettings, { send = true, received }: { send?: boolean; received?: Received } = {}): Promise<void> {
      book.queueMessage(await open(id), text, received);
      if (send) await admit.sendQueued(id, settings);
    },
    /** Start a turn on the document's queued messages where none runs: those a turn could not start on before, as when the app ran as many as it runs at once. */
    sendQueued: (id: string, settings: TurnSettings): Promise<void> => admit.sendQueued(id, settings),
    messages,
    routes: conversationRoutes({
      book,
      open,
      exists: documentExists,
      validId: DOCUMENT_ID,
      words: AGENT_WORDS.outcome,
      noun: "part",
      messages,
      media,
      admission: admit,
      rest: acp.rest,
      resolvePermission,
      answerQuestion,
      voice: {
        inUse: voiceInUse,
        start: startVoice,
        stream: openVoiceStream,
        stop: stopVoice,
      },
    }),
    agentModels: acp.models,
  };
}

type Harness = ReturnType<typeof createAgent>;

/** Lazily initialized agent singleton so importing this module opens no store or background work. */
export const harness = once(async (): Promise<Harness> => createAgent());

/** Run one turn on `doc`, also counting in-place edits vs full main-file rewrites for the bench. */
export async function runTurn(input: Omit<TurnInput<AgentDoc>, "doc"> & { doc: Session }): Promise<TurnResult & { edits: number; rewrites: number }> {
  const counts = { edits: 0, rewrites: 0 };
  const hadCode = !!input.doc.code;
  const { main } = BUILD123D;
  const result = await (await harness()).runTurn({
    ...input,
    doc: agentDoc(input.doc),
    onChunk: (chunk) => {
      if (chunk.type === "tool-input-available") {
        // The file a call is on, as each builder names it: the app's `path`, Claude Code's `file_path`, Antigravity's `Path`.
        const arg = chunk.input as { path?: unknown; file_path?: unknown; Path?: unknown } | undefined;
        const path = [arg?.path, arg?.file_path, arg?.Path].find((p): p is string => typeof p === "string");
        const tool = chunk.toolName.toLowerCase();
        if (tool === "edit_file" || tool === "edit") counts.edits++;
        if ((tool === "write_file" || tool === "write") && path && (path === main || path.endsWith(`/${main}`) || path.endsWith(`\\${main}`)) && hadCode) counts.rewrites++;
      }
      input.onChunk?.(chunk);
    },
  });
  return { ...result, ...counts };
}
