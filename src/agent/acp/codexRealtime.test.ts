import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ACP_HEADER, acpSession } from "@platform/agent/acp/binding.ts";
import { readVoiceEvents, type VoiceEvent, type VoiceStartResponse } from "@platform/agent/protocol.ts";
import { workspaceDir } from "../../commands/draft";
import { getSession, persist } from "../../document/session";
import { createAgent } from "../agent";
import { agentDoc } from "../document";
import { openCodexVoiceStream, startCodexVoice, stopCodexVoice, voiceInUse } from "./codexRealtime";

vi.mock("@platform/agent/acp/agents.ts", async (original) => {
  const real = await original<typeof import("@platform/agent/acp/agents.ts")>();
  const script = fileURLToPath(new URL("../fixtures/codex-realtime.mjs", import.meta.url));
  return { ...real, AGENTS: real.AGENTS.map((a) => (a.id === "codex" ? { ...a, find: () => script } : a)) };
});

const SDP = "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n";
const MODEL = "acp/codex/gpt-6.1-sol";
const post = (body: unknown) => new Request("http://127.0.0.1:47123/", {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
});

describe("Codex WebRTC voice routes", () => {
  let harness: ReturnType<typeof createAgent>;
  let seq = 0;
  const createdDocs: string[] = [];
  beforeAll(() => {
    harness = createAgent({ dataDir: mkdtempSync(join(tmpdir(), "codex-voice-test-")) });
  });
  afterEach(async () => {
    await Promise.all(createdDocs.splice(0).map((id) => stopCodexVoice(id)));
    vi.unstubAllEnvs();
  });

  const makeDoc = async () => {
    const doc = agentDoc(await getSession(`voice-test-${Date.now()}-${seq++}`));
    createdDocs.push(doc.id);
    return doc;
  };
  const fixture = (mode: string) => {
    const record = join(mkdtempSync(join(tmpdir(), "codex-voice-rec-")), "record.json");
    vi.stubEnv("FAKE_CODEX_VOICE_MODE", mode);
    vi.stubEnv("FAKE_CODEX_VOICE_RECORD", record);
    return () => JSON.parse(readFileSync(record, "utf8"));
  };
  const start = (id: string, options: object = {}) => harness.routes.voiceStart.POST(post({ model: MODEL, sdp: SDP, ...options }), id);
  const stop = (id: string, sessionId: string) => harness.routes.voiceStop.POST(post({ sessionId }), id);

  it("negotiates with ChatGPT sign-in, preserves CAD binding, streams transcripts once, and lets a voice-only conversation be archived", async () => {
    const recorded = fixture("dual");
    vi.stubEnv("CODEX_CONFIG", "{}");
    const doc = await makeDoc();
    const response = await start(doc.id, { effort: "medium" });
    expect(response.status).toBe(200);
    const call = await response.json() as VoiceStartResponse;
    expect(call.sdp).toContain("s=fake-answer");
    expect(doc.acp).toMatchObject({ agent: "codex", session: call.threadId });
    expect(doc.effort).toBe("medium");

    expect((await start(doc.id)).status).toBe(409);
    expect((await harness.routes.chat.POST(post({ sessionId: doc.id, model: MODEL, messages: [] }))).status).toBe(409);
    expect((await harness.routes.conversations.POST(post({ do: "new" }), doc.id)).status).toBe(409);

    const signal = new AbortController().signal;
    const stream = harness.routes.voiceStream.GET(new Request(`http://127.0.0.1:47123/?voice=${call.sessionId}`, { signal }), doc.id);
    expect(stream.headers.get("content-type")).toBe("text/event-stream");
    const events: VoiceEvent[] = [];
    const reading = readVoiceEvents(stream.body!, signal, (event) => events.push(event));
    await expect.poll(() => events.filter((event) => event.type === "transcript-done")).toHaveLength(2);
    expect(await (await stop(doc.id, "old-session")).json()).toEqual({ ok: true, stopped: false });
    expect(await (await stop(doc.id, call.sessionId)).json()).toEqual({ ok: true, stopped: true });
    await reading;

    expect(events.filter((event) => event.type === "transcript-done")).toEqual([
      { type: "transcript-done", itemId: "item-user", role: "user", text: "Make a mounting bracket" },
      { type: "transcript-done", itemId: "item-assistant", role: "assistant", text: "Got it, building a bracket now." },
    ]);
    expect(events.some((event) => event.type === "barge-in")).toBe(true);
    expect(events).toContainEqual({ type: "work", active: true });
    expect(events.at(-1)).toMatchObject({ type: "closed" });

    const rec = recorded();
    expect(rec.realtimeStarts[0]).toMatchObject({
      version: "v3",
      transport: { type: "webrtc", sdp: SDP },
      initialItems: [{ role: "developer", text: expect.stringContaining("open 3D model") }],
    });
    expect(rec.realtimeStarts[0].realtimeStartInstructions).toContain("build_project");
    expect(rec.threadStarts[0]).toMatchObject({ cwd: workspaceDir(doc.id), modelProvider: "openai" });
    expect(rec.threadStarts[0].config).not.toHaveProperty("projects");
    expect(rec.threadStarts[0].config.model_reasoning_effort).toBe("medium");
    const servers = rec.threadStarts[0].config.mcp_servers as Record<string, { url: string; http_headers: Record<string, string> }>;
    const app = Object.values(servers).find((v) => v.http_headers?.[ACP_HEADER]);
    expect(app?.url).toMatch(/\/api\/mcp$/);
    expect(acpSession(app?.http_headers[ACP_HEADER])).toBeUndefined();
    expect(rec.unsubscribed).toBe(true);
    expect(openCodexVoiceStream(doc.id, call.sessionId)).toBeNull();

    const switched = await harness.routes.conversations.POST(post({ do: "new" }), doc.id);
    expect(switched.status).toBe(200);
    expect(doc.acp).toBeUndefined();
    expect(doc.conversations?.[0]?.acp?.session).toBe(call.threadId);
  });

  it("reports a failed coding turn while keeping voice connected", async () => {
    fixture("work-fails");
    const doc = await makeDoc();
    const call = await (await start(doc.id)).json() as VoiceStartResponse;
    const signal = new AbortController().signal;
    const stream = harness.routes.voiceStream.GET(new Request(`http://127.0.0.1:47123/?voice=${call.sessionId}`, { signal }), doc.id);
    const events: VoiceEvent[] = [];
    const reading = readVoiceEvents(stream.body!, signal, (event) => events.push(event));
    await expect.poll(() => events).toContainEqual({ type: "work", active: false, error: "Build service unavailable" });
    expect(voiceInUse(doc.id)).toBe(true);
    await stop(doc.id, call.sessionId);
    await reading;
  });

  it("resumes the existing thread and marks lost history if its rollout is missing", async () => {
    const recorded = fixture("resume");
    const doc = await makeDoc();
    doc.acp = { agent: "codex", session: "existing-thread" };
    await persist(doc);

    const resumed = await (await start(doc.id)).json() as VoiceStartResponse;
    expect(resumed.threadId).toBe("existing-thread");
    expect(recorded().threadResumes[0].threadId).toBe("existing-thread");
    await stop(doc.id, resumed.sessionId);

    fixture("missing_rollout");
    const replacement = await (await start(doc.id)).json() as VoiceStartResponse;
    expect(replacement.threadId).not.toBe("existing-thread");
    expect(doc.acp).toMatchObject({ session: replacement.threadId, lostAt: expect.any(Number) });
  });

  it("keeps the original thread if another Codex process still holds its writer", async () => {
    const recorded = fixture("active_writer");
    const doc = await makeDoc();
    doc.acp = { agent: "codex", session: "busy-thread" };
    await persist(doc);

    const response = await start(doc.id);
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: expect.stringContaining("still using this conversation") });
    expect(recorded().threadStarts).toHaveLength(0);
    expect(doc.acp.session).toBe("busy-thread");
    expect(voiceInUse(doc.id)).toBe(false);
  });

  it("accepts approval requests for the bound CAD server and keeps external escalations closed in ask mode", async () => {
    const recorded = fixture("approval");
    const doc = await makeDoc();
    expect((await start(doc.id, { permissionMode: "ask" })).status).toBe(200);
    await expect.poll(() => recorded().approvals).toEqual([
      { decision: "decline" },
      { action: "accept", content: null, _meta: null },
      { action: "cancel", content: null, _meta: null },
    ]);
  });

  it.each(["never connects", "disconnects"])("reaps the session when the event stream %s", async (when) => {
    fixture("connect");
    const doc = await makeDoc();
    const call = await startCodexVoice(doc, { model: MODEL, sdp: SDP, disconnectGraceMs: 60 });
    if (when === "disconnects") {
      const abort = new AbortController();
      expect(openCodexVoiceStream(doc.id, call.sessionId, abort.signal)).not.toBeNull();
      abort.abort();
    }
    await expect.poll(() => voiceInUse(doc.id)).toBe(false);
  });

  it("rejects malformed offers, other builders and API-key accounts without creating a thread", async () => {
    const doc = await makeDoc();
    expect((await start(doc.id, { sdp: "wrong" })).status).toBe(400);
    expect((await start(doc.id, { model: "acp/claude/opus" })).status).toBe(400);
    expect((await start("no-such-doc-xyz")).status).toBe(404);

    fixture("api_key_account");
    const response = await start(doc.id);
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: expect.stringContaining("ChatGPT account") });
    expect(voiceInUse(doc.id)).toBe(false);
    expect(doc.acp).toBeUndefined();
  });
});
