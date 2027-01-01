import { join } from "node:path";
import { MOST_SPEECH_SECONDS } from "@platform/agent/protocol.ts";
import { prepareSpeech, speechState, transcribe } from "@platform/agent/speech.ts";
import type { Answered } from "../document/driver";
import { actingFor } from "../document/session";
import type { ForAgent } from "../mcp/http";
import { json } from "@platform/shared/response.ts";
import { setup as readSetup, changeSetup } from "../store/setup";
import { DOCS } from "../store/store";
import { ACP_HEADER, acpBinding, acpSession, acpToolMeta, acpToolsOff, theHarness, withRun } from "./turns";

/**
 * The agent's server HTTP routes and hooks, lazily importing the ACP harness
 * on first request so server startup stays lightweight.
 */

const agentOff = () => (readSetup().agent === false ? json({ ok: false, error: "agent is off" }, 404) : null);

/** What the person added to the built-in coding agents, in the acp registry, as it was last set. */
let customKey = "";
async function syncCustomAgents(): Promise<void> {
  const specs = readSetup().customAgents ?? [];
  const key = JSON.stringify(specs);
  if (key === customKey) return;
  const { setCustomAgents } = await import("@platform/agent/acp/agents.ts");
  setCustomAgents(specs);
  customKey = key;
}

async function harness() {
  await syncCustomAgents();
  return theHarness();
}

type Asked = { request: Request };
type OnDocument = Asked & { params: { id: string } & Record<string, string> };

export const chat = async ({ request }: Asked) => agentOff() ?? (await harness()).routes.chat.POST(request);

export const busy = async () => agentOff() ?? (await harness()).routes.busy.GET();

export const codingAgents = {
  GET: async () => {
    const off = agentOff();
    if (off) return off;
    return json({ agents: await (await harness()).agentModels() });
  },
};

type AgentBody = { do?: unknown; id?: unknown; name?: unknown; command?: unknown } | null;

/** A command line as a program and its arguments: quoted words kept together. */
const commandWords = (line: string): string[] => (line.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((w) => w.replace(/^(["'])(.*)\1$/, "$2"));

export const setup = {
  GET: async ({ request }: Asked) => {
    const off = agentOff();
    if (off) return off;
    await harness();
    const { setupStatus } = await import("@platform/agent/acp/status.ts");
    return json({ agents: await setupStatus(new URL(request.url).searchParams.has("fresh")) });
  },
  POST: async ({ request }: Asked) => {
    const off = agentOff();
    if (off) return off;
    const body = (await request.json().catch(() => null)) as AgentBody;
    if (body?.do === "remove") {
      if (typeof body.id !== "string") return json({ error: "remove expects the agent's id" }, 400);
      changeSetup((s) => ({ ...s, customAgents: (s.customAgents ?? []).filter((a) => a.id !== body.id) }));
    } else if (body?.do === "add") {
      const words = typeof body.command === "string" ? commandWords(body.command.trim()) : [];
      if (!words.length) return json({ error: "add expects a command line: the program and any arguments" }, 400);
      const name = typeof body.name === "string" && body.name.trim() ? body.name.trim() : words[0]!.split(/[\\/]/).pop()!;
      if (name.length > 60) return json({ error: "the name is too long" }, 400);
      const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "agent";
      await syncCustomAgents();
      const { AGENTS } = await import("@platform/agent/acp/agents.ts");
      const now = readSetup();
      const taken = new Set([...AGENTS.map((a) => a.id), ...(now.customAgents ?? []).map((a) => a.id)]);
      let id = `custom-${slug}`;
      for (let n = 2; taken.has(id); n += 1) id = `custom-${slug}-${n}`;
      changeSetup((s) => ({ ...s, customAgents: [...(s.customAgents ?? []), { id, name, command: words[0]!, ...(words.length > 1 ? { args: words.slice(1) } : {}) }] }));
    } else {
      return json({ error: "do is add with a command line (and an optional name), or remove with an id" }, 400);
    }
    await syncCustomAgents();
    const { setupStatus } = await import("@platform/agent/acp/status.ts");
    return json({ agents: await setupStatus(true) });
  },
};

/** Where voice input's engine and model are fetched to, the first time someone dictates. */
const SPEECH_FOLDER = join(DOCS, "speech");

/** `/api/speech`: how voice input stands (GET), and the words in a recording (POST, 16 kHz mono float samples). */
export const speech = {
  GET: () => json(speechState(SPEECH_FOLDER)),
  POST: async ({ request }: Asked) => {
    const now = speechState(SPEECH_FOLDER);
    if (now.state !== "ready") return json({ ok: false, error: "voice input is not set up yet", ...now }, 409);
    const body = await request.arrayBuffer();
    if (body.byteLength % 4 !== 0) return json({ ok: false, error: "the recording is not 32-bit float samples" }, 400);
    if (body.byteLength > MOST_SPEECH_SECONDS * 16000 * 4) return json({ ok: false, error: `the recording is longer than ${MOST_SPEECH_SECONDS / 60} minutes` }, 413);
    try {
      return json({ text: (await transcribe(SPEECH_FOLDER, new Float32Array(body))).trim() });
    } catch (error) {
      return json({ ok: false, error: error instanceof Error ? error.message : String(error) }, 500);
    }
  },
};

/** `/api/speech/ready`: get voice input ready as a recording starts (@platform/agent/speech.ts `prepareSpeech`). */
export const speechReady = { POST: () => json(prepareSpeech(SPEECH_FOLDER)) };

export const onDocument = {
  conversation: { GET: async ({ request, params }: OnDocument) => agentOff() ?? (await harness()).routes.conversation.GET(request, params.id) },
  queue: {
    POST: async ({ request, params }: OnDocument) => agentOff() ?? (await harness()).routes.queue.POST(request, params.id),
    DELETE: async ({ request, params }: OnDocument) => agentOff() ?? (await harness()).routes.queue.DELETE(request, params.id),
  },
  stream: { GET: async ({ request, params }: OnDocument) => agentOff() ?? (await harness()).routes.stream.GET(request, params.id) },
  stop: { POST: async ({ request, params }: OnDocument) => agentOff() ?? (await harness()).routes.stop.POST(request, params.id) },
  permission: { POST: async ({ request, params }: OnDocument) => agentOff() ?? (await harness()).routes.permission.POST(request, params.id) },
  question: { POST: async ({ request, params }: OnDocument) => agentOff() ?? (await harness()).routes.question.POST(request, params.id) },
  messages: { GET: async ({ request, params }: OnDocument) => agentOff() ?? (await harness()).routes.messages.GET(request, params.id) },
  media: { GET: async ({ request, params }: OnDocument) => agentOff() ?? (await harness()).routes.media.GET(request, params.id, params.hash) },
  turns: { GET: async ({ request, params }: OnDocument) => agentOff() ?? (await harness()).routes.turns.GET(request, params.id) },
  conversations: {
    GET: async ({ request, params }: OnDocument) => agentOff() ?? (await harness()).routes.conversations.GET(request, params.id),
    POST: async ({ request, params }: OnDocument) => agentOff() ?? (await harness()).routes.conversations.POST(request, params.id),
  },
  voiceStart: { POST: async ({ request, params }: OnDocument) => agentOff() ?? (await harness()).routes.voiceStart.POST(request, params.id) },
  voiceStream: { GET: async ({ request, params }: OnDocument) => agentOff() ?? (await harness()).routes.voiceStream.GET(request, params.id) },
  voiceStop: { POST: async ({ request, params }: OnDocument) => agentOff() ?? (await harness()).routes.voiceStop.POST(request, params.id) },
};

export async function sendAnswers({ doc, message, model, effort }: Answered): Promise<{ sent: boolean; error?: string }> {
  if (readSetup().agent === false) return { sent: false, error: "agent is off" };
  const turn = await (await harness()).send({
    sessionId: doc.id,
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    messages: [{ id: crypto.randomUUID(), role: "user", parts: [{ type: "text", text: message.text }, ...message.files.map(({ url, mediaType }) => ({ type: "file" as const, mediaType, url }))] }],
  });
  if (turn.ok) void turn.body?.cancel();
  const refused = turn.ok ? undefined : (((await turn.json().catch(() => ({}))) as { error?: string }).error ?? "The answers could not be sent.");
  return { sent: turn.ok, ...(refused ? { error: refused } : {}) };
}

const ENDED_TURN_RESULT = {
  isError: true,
  content: [{ type: "text", text: "The turn this was asked in has ended: nothing is done until the person asks again." }],
};

function blockedBetweenTurns(body: unknown): unknown | undefined {
  const isToolCall = (item: unknown): item is { id?: unknown; method?: unknown } =>
    !!item && typeof item === "object" && !Array.isArray(item) && (item as { method?: unknown }).method === "tools/call";
  if (Array.isArray(body)) {
    if (!body.some(isToolCall)) return undefined;
    return body
      .filter((item): item is { id?: unknown; method?: unknown } => !!item && typeof item === "object" && !Array.isArray(item) && "id" in item)
      .map((item) => ({ jsonrpc: "2.0", id: item.id ?? null, result: ENDED_TURN_RESULT }));
  }
  if (isToolCall(body)) return { jsonrpc: "2.0", id: body.id ?? null, result: ENDED_TURN_RESULT };
  return undefined;
}

export async function fromCodingAgent(request: Request, answer: (agent: ForAgent) => Promise<Response>): Promise<Response> {
  const secret = request.headers.get(ACP_HEADER);
  const docId = acpSession(secret);
  const ours = !!secret && !!docId;
  const bound = acpBinding(secret);
  if (ours && !bound) {
    const blocked = blockedBetweenTurns(await request.clone().json().catch(() => null));
    if (blocked !== undefined) return json(blocked);
  }
  const toolMeta = acpToolMeta(secret);
  const answered = () => answer({ off: acpToolsOff(secret), ...(toolMeta ? { toolMeta } : {}), ...(ours ? { inApp: true as const, docId, reader: secret } : {}), ...(bound?.page ? { appUrl: bound.page } : {}), ...(bound?.answered ? { answered: bound.answered } : {}) });
  return bound ? withRun(bound.run, () => actingFor(bound.doc, bound.turn, answered)) : answered();
}
