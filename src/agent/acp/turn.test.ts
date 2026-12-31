import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type * as acp from "@agentclientprotocol/sdk";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentDoc } from "../document";
import type { UIMessageChunk } from "@platform/agent/protocol.ts";
import { bookkeeping } from "@platform/agent/turn/bookkeeping.ts";
import { acpBinding, holdSecret } from "@platform/agent/acp/binding.ts";
import { type Keep, Transcript } from "@platform/agent/acp/history.ts";

const SERVER = "cad_app";

const state = vi.hoisted(() => ({
  promptImpl: null as null | ((params: { sessionId: string; prompt: acp.ContentBlock[] }, sink: (u: acp.SessionUpdate) => void, secret: string) => Promise<acp.PromptResponse>),
  unmetQueue: [] as Array<{ state: string; unmet: string[]; unchecked?: string[]; checks?: string[] }>,
  mark: "m0",
  workspace: "",
  opening: "",
  guide: "",
  instructions: "session" as "session" | "process" | "prompt",
}));

const tmp = mkdtempSync(join(tmpdir(), "cad-turn-test-"));
state.workspace = tmp;

const keep: Keep = (dataUrl) => {
  const m = /^data:([^;,]+);base64,(.*)$/.exec(dataUrl);
  if (!m) return null;
  return { hash: createHash("sha256").update(Buffer.from(m[2], "base64")).digest("hex"), mediaType: m[1] };
};

vi.mock("../../commands/draft", () => ({
  checkpoint: vi.fn(async () => undefined),
  watchWorkspace: vi.fn(() => () => {}),
  workspaceDir: () => state.workspace,
}));
vi.mock("../../commands/gate", () => ({
  projectMark: () => state.mark,
  unmetIn: async (_doc: unknown, _asked: unknown, _scope: unknown, onCheck?: (label: string) => void) => {
    const next = state.unmetQueue.shift() ?? { state: "ok", unmet: [] };
    for (const check of next.checks ?? []) onCheck?.(check);
    return { state: next.state, unmet: next.unmet, unchecked: next.unchecked ?? [] };
  },
}));
vi.mock("../../document/session", () => ({
  persist: vi.fn(async () => undefined),
  withDocument: async <T>(_doc: unknown, fn: () => Promise<T>) => fn(),
  withSession: async <T>(_doc: unknown, fn: () => Promise<T>) => fn(),
}));
vi.mock("../look", () => ({
  observer: () => async () => ({ notes: [] }),
}));
vi.mock("../cad", () => ({
  acpConfig: { server: () => ({ name: SERVER, url: "http://127.0.0.1:0/api/mcp" }), opening: () => state.opening, guide: () => state.guide },
  AGENT_WORDS: {
    gate: { again: "Repair these and build again." },
    outcome: { stopped: "stopped", timeout: () => "timeout", incomplete: () => "incomplete" },
  },
  askedForTurn: () => [],
}));
vi.mock("@platform/agent/acp/session.ts", async (original) => {
  const real = await original<typeof import("@platform/agent/acp/session.ts")>();
  const makeSession = (doc: AgentDoc) => {
    const sinks = new Map<string, (u: acp.SessionUpdate) => void>();
    const secret = `sec-${crypto.randomUUID()}`;
    holdSecret(secret, doc.id);
    const proc = {
      agent: { id: "agy", name: "Antigravity", instructions: state.instructions, find: () => "agy", launch: () => ({ command: "agy", args: [], env: {} }) },
      bin: "agy",
      init: { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true } } },
      sinks,
      exited: new Promise<never>(() => {}),
      said: () => "",
      stop: () => {},
      conn: {
        prompt: async (params: { sessionId: string; prompt: acp.ContentBlock[] }) => {
          const sink = sinks.get(params.sessionId)!;
          return state.promptImpl!(params, sink, secret);
        },
        cancel: async () => {},
        extMethod: async () => null,
      },
    };
    return {
      proc,
      session: {
        agent: "agy",
        doc: doc.id,
        process: proc,
        id: "sess-1",
        secret,
        server: SERVER,
        mode: "full-access" as const,
        allowedKinds: new Set<string>(),
        transcript: new Transcript(SERVER, keep, undefined, undefined, state.workspace),
        config: { model: "m1", models: [{ value: "m1", name: "M1" }], efforts: [], modes: [] },
      },
    };
  };
  let current: ReturnType<typeof makeSession> | undefined;
  return {
    ...real,
    agentProcess: async () => {
      current = makeSession({ id: "pending", turns: [] } as unknown as AgentDoc);
      return current.proc;
    },
    sessionFor: async (doc: AgentDoc) => {
      current = makeSession(doc);
      return { session: current.session };
    },
    cancelPending: vi.fn(),
    setOption: vi.fn(async () => undefined),
  };
});

const { acpTurns } = await import("./turn");

afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe("ACP turn streaming and record bookkeeping", () => {
  beforeEach(() => {
    state.promptImpl = null;
    state.unmetQueue = [];
    state.mark = "m0";
    state.opening = "";
    state.guide = "";
    state.instructions = "session";
  });

  const runTurn = async (text = "build a box", more: { resumes?: boolean } = {}) => {
    const doc = { id: `doc-${crypto.randomUUID()}`, turns: [], model: "acp/agy/m1" } as unknown as AgentDoc;
    const book = bookkeeping<AgentDoc>(async () => undefined);
    const chunks: UIMessageChunk[] = [];
    const turns = acpTurns({ book });
    const res = await turns.run({ doc, text, model: "acp/agy/m1", onChunk: (c) => chunks.push(c), ...more });
    return { doc, chunks, res };
  };

  it("unwraps call_mcp_tool, strips [Resource offloaded] when matching MCP answers, and streams + records local pictures before the turn ends", async () => {
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 9, 8, 7, 6]);
    const imgPath = join(tmp, "sheet.png");
    writeFileSync(imgPath, pngBytes);
    const pngHash = createHash("sha256").update(pngBytes).digest("hex");

    state.promptImpl = async (_params, sink, secret) => {
      const mcpText = "Opened measuring sheet Rim";
      acpBinding(secret)?.answered?.(mcpText, { ok: true, waits: true });
      sink({
        sessionUpdate: "tool_call",
        toolCallId: "call-measure",
        name: "call_mcp_tool",
        title: "MCP Tool measure",
        kind: "execute",
        status: "in_progress",
        rawInput: { ServerName: `${SERVER}_6d49bae7`, ToolName: "measure", Arguments: { title: "Rim" } },
      } as never);
      sink({
        sessionUpdate: "tool_call_update",
        toolCallId: "call-measure",
        status: "completed",
        content: [{ type: "content", content: { type: "text", text: `${mcpText}\n[Resource offloaded to ${pathToFileURL(imgPath).href}]` } }],
      } as never);
      sink({
        sessionUpdate: "tool_call",
        toolCallId: "call-read-img",
        name: "read_file",
        title: "File sheet.png",
        kind: "read",
        status: "completed",
        locations: [{ path: imgPath }],
        rawInput: { Path: imgPath },
        rawOutput: "Showing binary file of type image/png",
      } as never);
      sink({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Please fill the sheet." } });
      return { stopReason: "end_turn" };
    };

    const { doc, chunks } = await runTurn();

    // Unwrapped measure tool carries both card metadata (waits: true) and the asynchronously loaded picture.
    expect(chunks).toContainEqual(expect.objectContaining({ type: "tool-input-available", toolCallId: "call-measure", toolName: "measure", input: { title: "Rim" } }));
    const measureOutputs = chunks.filter((c) => c.type === "tool-output-available" && c.toolCallId === "call-measure");
    expect(measureOutputs.at(-1)).toMatchObject({
      type: "tool-output-available",
      toolCallId: "call-measure",
      output: { text: "Opened measuring sheet Rim", ok: true, waits: true, pictures: [{ hash: pngHash, mediaType: "image/png" }] },
    });

    // Already-completed read_file on a PNG streams its picture and saves it on TurnRecord.calls.
    const readOutputs = chunks.filter((c) => c.type === "tool-output-available" && c.toolCallId === "call-read-img");
    expect(readOutputs.at(-1)).toMatchObject({
      type: "tool-output-available",
      toolCallId: "call-read-img",
      output: { pictures: [{ hash: pngHash, mediaType: "image/png" }] },
    });
    expect(doc.turns[0].calls).toMatchObject({
      "call-measure": { card: { ok: true, waits: true, pictures: [{ hash: pngHash, mediaType: "image/png" }] } },
      "call-read-img": { card: { pictures: [{ hash: pngHash, mediaType: "image/png" }] } },
    });
  });

  it("keeps the pictures a call answered with on its turn's record, as the agent's own record of the conversation may lose them", async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 1, 2, 3]);
    const pictures = [{ hash: createHash("sha256").update(png).digest("hex"), mediaType: "image/png" }];
    const said = "a look at the project as it stands, not a version — ok";
    state.promptImpl = async (_params, sink, secret) => {
      acpBinding(secret)?.answered?.(said, { ok: true });
      sink({ sessionUpdate: "tool_call", toolCallId: "look", title: `mcp.${SERVER}.look`, status: "in_progress", rawInput: { server: SERVER, tool: "look", arguments: {} } } as never);
      // A result as Codex's adapter hands it.
      const content = [{ type: "text", text: said }, { type: "image", data: png.toString("base64"), mimeType: "image/png" }];
      sink({ sessionUpdate: "tool_call_update", toolCallId: "look", status: "completed", rawOutput: { result: { content }, error: null } } as never);
      return { stopReason: "end_turn" };
    };
    const { doc, chunks } = await runTurn();
    expect(chunks.filter((c) => c.type === "tool-output-available")).toEqual([expect.objectContaining({ toolCallId: "look", output: { text: said, ok: true, pictures } })]);
    expect(doc.turns[0].calls).toEqual({ look: { card: { ok: true, pictures } } });
  });

  it("emits complete lifecycle chunks for already-completed and already-failed tool_call notifications", async () => {
    state.promptImpl = async (_params, sink) => {
      sink({
        sessionUpdate: "tool_call",
        toolCallId: "instant-ok",
        name: "read_file",
        title: "File main.py",
        kind: "read",
        status: "completed",
        rawInput: { Path: "main.py" },
        content: [{ type: "content", content: { type: "text", text: "1: show(Box(1,1,1))" } }],
      } as never);
      sink({
        sessionUpdate: "tool_call",
        toolCallId: "instant-fail",
        name: "run_command",
        title: "false",
        kind: "execute",
        status: "failed",
        rawInput: { CommandLine: "false" },
        content: [{ type: "content", content: { type: "text", text: "Command exited with code 1." } }],
      } as never);
      sink({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done." } });
      return { stopReason: "end_turn" };
    };

    const { doc, chunks } = await runTurn();
    expect(chunks).toContainEqual(expect.objectContaining({ type: "tool-input-start", toolCallId: "instant-ok", toolName: "read_file" }));
    expect(chunks).toContainEqual(expect.objectContaining({ type: "tool-input-available", toolCallId: "instant-ok", toolName: "read_file" }));
    expect(chunks).toContainEqual(expect.objectContaining({ type: "tool-output-available", toolCallId: "instant-ok", output: { text: "1: show(Box(1,1,1))" } }));
    expect(chunks).toContainEqual(expect.objectContaining({ type: "tool-output-error", toolCallId: "instant-fail", errorText: "Command exited with code 1." }));
    expect(doc.turns[0].calls?.["instant-ok"]?.interrupted).toBeUndefined();
  });

  it("preserves the substantive pre-gate answer across a completion-gate bounce while omitting pre-tool narration", async () => {
    let pass = 0;
    state.unmetQueue = [
      { state: "bad-params", unmet: ["parametric: s0 is unused"] },
      { state: "clean", unmet: [] },
    ];
    state.promptImpl = async (_params, sink) => {
      pass++;
      if (pass === 1) {
        state.mark = "m1";
        sink({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Let me check the workspace first." } });
        sink({ sessionUpdate: "tool_call", toolCallId: "t1", name: "run_command", title: "ls", kind: "execute", status: "completed", rawInput: {} } as never);
        sink({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Built a 272 mm modular lightsaber hilt in seven support-free pieces." },
        });
      } else {
        state.mark = "m2";
        sink({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Checking parameters now." } });
        sink({ sessionUpdate: "tool_call", toolCallId: "t2", name: "edit_file", title: "main.py", kind: "edit", status: "completed", rawInput: {} } as never);
        sink({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Removed unused s0 and aligned slider ranges." } });
      }
      return { stopReason: "end_turn" };
    };

    const { doc } = await runTurn("build a lightsaber");
    expect(pass).toBe(2);
    expect(doc.turns[0].answered).toBe("Built a 272 mm modular lightsaber hilt in seven support-free pieces. Removed unused s0 and aligned slider ranges.");
    expect(doc.turns[0].answered).not.toContain("Let me check");
    expect(doc.turns[0].answered).not.toContain("Checking parameters");
  });

  it("keeps only the final reply on a normal single-pass turn with pre-tool narration", async () => {
    state.promptImpl = async (_params, sink) => {
      sink({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Inspecting the file." } });
      sink({ sessionUpdate: "tool_call", toolCallId: "t1", name: "read_file", title: "main.py", kind: "read", status: "completed", rawInput: {} } as never);
      sink({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "The wall thickness is 2.4 mm." } });
      return { stopReason: "end_turn" };
    };

    const { doc, chunks } = await runTurn("how thick is the wall?");
    expect(doc.turns[0].answered).toBe("The wall thickness is 2.4 mm.");
    expect(chunks.filter((c) => c.type === "data-status")).toEqual([]);
  });

  it("ends completed where a check ran out of time, saying what was not checked, and sends the agent back for none of it", async () => {
    let pass = 0;
    state.unmetQueue = [{ state: "cut", unmet: [], unchecked: ["parametric: could not be checked — w was not swept"] }];
    state.promptImpl = async (_params, sink) => {
      state.mark = `m${++pass}`;
      sink({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Built the clamp." } });
      return { stopReason: "end_turn" };
    };
    const { doc, res } = await runTurn("build a clamp");
    expect(pass).toBe(1);
    expect(res.outcome).toEqual({ status: "completed", details: "parametric: could not be checked — w was not swept" });
    expect(doc.turns[0]).toMatchObject({ state: "completed", details: "parametric: could not be checked — w was not swept" });
  });

  it("holds a turn that resumes another to its checks though it changed nothing, and no other", async () => {
    const passes = async (more: { resumes?: boolean }) => {
      let pass = 0;
      state.unmetQueue = [{ state: "left", unmet: ["parametric: w is unused"] }];
      state.promptImpl = async (_params, sink) => {
        pass++;
        sink({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Nothing is left to do." } });
        return { stopReason: "end_turn" };
      };
      await runTurn("carry on", more);
      return pass;
    };
    expect(await passes({})).toBe(1);
    expect(await passes({ resumes: true })).toBe(2);
  });

  it("streams and clears handover check status across gate passes when the project changed", async () => {
    let pass = 0;
    state.unmetQueue = [
      { state: "s1", unmet: ["parametric: w is unused"], checks: ["Checking the part…", "Checking assembly…", "Checking parameters…"] },
      { state: "s2", unmet: [], checks: ["Checking the part…", "Checking assembly…", "Checking parameters…", "Checking motion…"] },
    ];
    state.promptImpl = async (_params, sink) => {
      pass++;
      state.mark = `m${pass}`;
      sink({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `Pass ${pass}.` } });
      return { stopReason: "end_turn" };
    };

    const { chunks } = await runTurn("build a clamp");
    expect(pass).toBe(2);
    expect(chunks.filter((c) => c.type === "data-status")).toEqual([
      { type: "data-status", id: "gate-0", data: { text: "Checking the part…" } },
      { type: "data-status", id: "gate-0", data: { text: "Checking assembly…" } },
      { type: "data-status", id: "gate-0", data: { text: "Checking parameters…" } },
      { type: "data-status", id: "gate-0", data: { text: "" } },
      { type: "data-status", id: "gate-1", data: { text: "Checking the part…" } },
      { type: "data-status", id: "gate-1", data: { text: "Checking assembly…" } },
      { type: "data-status", id: "gate-1", data: { text: "Checking parameters…" } },
      { type: "data-status", id: "gate-1", data: { text: "Checking motion…" } },
      { type: "data-status", id: "gate-1", data: { text: "" } },
    ]);
  });

  it("hands a prompt agent the opening and the guide in its first message, and a process agent only its opening", async () => {
    state.opening = "OPENING WORDS";
    state.guide = "THE GUIDE";
    state.instructions = "prompt";
    let sent = "";
    state.promptImpl = async (params, sink) => {
      sent = params.prompt.map((b) => (b.type === "text" ? b.text : "")).join("");
      sink({ sessionUpdate: "user_message_chunk", content: { type: "text", text: sent } } as never);
      sink({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "built" } });
      return { stopReason: "end_turn" };
    };
    await runTurn("build a box");
    expect(sent).toBe("OPENING WORDS\n\nTHE GUIDE\n\nbuild a box");

    state.instructions = "process";
    await runTurn("build a box");
    expect(sent).toBe("OPENING WORDS\n\nbuild a box");
  });
});
