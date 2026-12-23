import { describe, expect, it, vi } from "vitest";
import { cube } from "../cad/build123d/programs.testing";
import type { Doc } from "../commands/commands";
import { restart } from "../testing/restart";
import { agentDoc, type AgentDoc } from "./document";
import { wireAgent } from "./server";
import { bookkeeping } from "@platform/agent/turn/bookkeeping.ts";

/**
 * The document while a turn runs on it, the agent its driver (`document.ts`):
 * a document is not deleted under an active turn, renders inside a turn are
 * timed onto its record, a measuring sheet or tool card a coding agent asks
 * for over MCP during its turn is bound to the turn, and a version it made
 * keeps its turn and author through a restart.
 */

wireAgent();

const current = () => import("../document/session");

describe("the document under a turn", () => {
  it("times renders onto the active turn record, guards deletion while held, broadcasts turn state, and keeps the version author across restart", async () => {
    const { deleteDocument, getSession, historyIndex, listDocuments, mutateCode, persist } = await current();
    const { listen } = await import("../document/listen");
    const book = bookkeeping<AgentDoc>(persist);
    const id = `doc-turn-${Date.now()}`;
    const s = agentDoc(await getSession(id));
    await mutateCode(s, () => cube(2), "initial");

    const other = await getSession(`${id}-other`);
    await mutateCode(other, () => cube(4), "initial");
    const told: string[] = [];
    const peer = { send: (line: string) => void told.push(line), close: () => {} };
    const socket = listen(other.id, "{}", peer);
    const said = () => told.map((line) => JSON.parse(line) as { doc?: { id: string; state: string | null } }).flatMap((m) => (m.doc?.id === id ? [m.doc.state] : []));

    const record = book.startTurn(s, "turn-1", "acp/claude/opus", { effort: "high", asked: "grow it" });
    record.agent = "Claude Code";
    expect(await deleteDocument(id)).toEqual({ refused: expect.any(String) });
    expect((await listDocuments("")).find((d) => d.id === id)?.state).toBe("turn");
    expect(said().at(-1)).toBe("turn");

    await mutateCode(s, () => cube(3), "write main.py", { work: "turn-1" });
    book.finishTurn(s, "turn-1", { state: "completed", answered: "Grew to 3 mm." });
    socket.close();

    expect(s.turns[0]).toMatchObject({ state: "completed", renderMs: expect.any(Number) });
    expect(s.turns[0].renderMs).toBeGreaterThan(0);
    expect((await listDocuments("")).find((d) => d.id === id)?.state).toBeUndefined();
    expect(said().at(-1)).toBe(null);

    const before = historyIndex(s);
    expect(before.at(-1)).toMatchObject({ label: "write main.py", turn: "turn-1", author: { harness: "Claude Code", model: "acp/claude/opus", effort: "high" } });

    await restart();
    const again = await current();
    expect(again.historyIndex(await again.getSession(id))).toEqual(before);
    expect(await again.deleteDocument(id)).toBeUndefined();
  }, 60_000);

  it("stays in memory while a message's turn is admitted, however many other documents are read meanwhile, so the turn is on the record of the document held", async () => {
    const [{ getSession, mutateCode }, { requestNamed }, { harness }] = await Promise.all([current(), import("../commands/requests"), import("./agent")]);
    const id = `admitted-in-memory-${Date.now()}`;
    const s = await getSession(id);
    await mutateCode(s, () => cube(3), "write program");
    let arrived = () => {};
    const preparing = new Promise<void>((resolve) => (arrived = resolve));
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const fix = requestNamed("fix")!;
    const slow = vi.spyOn(fix, "words").mockImplementation(async () => (arrived(), await held, { text: "make a cube" }));
    try {
      const sent = (await harness()).send({ sessionId: id, model: "acp/nobody/m", asked: { fix: true }, messages: [{ id: "admitted", role: "user", parts: [{ type: "text", text: "make a cube" }] }] });
      await preparing;
      for (let i = 0; i < 64; i++) await getSession(`${id}-other-${i}`);
      release();
      await (await sent).text();
    } finally {
      slow.mockRestore();
    }
    expect(await getSession(id)).toBe(s);
    expect(agentDoc(s).turns.at(-1)).toMatchObject({ state: "error", error: "nobody is not installed on this machine." });
  }, 60_000);

  it("refuses a tool a coding agent calls between its turns, stopped or done, and still answers it listing them", async () => {
    const [{ fromCodingAgent }, { ACP_HEADER, holdSecret }] = await Promise.all([import("./routes"), import("@platform/agent/acp/binding.ts")]);
    holdSecret("between-turns", `acp-between-${Date.now()}`);
    const asked = (method: string) => new Request("http://app.test/api/mcp", { method: "POST", headers: { [ACP_HEADER]: "between-turns", "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 7, method, params: {} }) });
    const answered: string[] = [];
    const answer = async () => (answered.push("answered"), new Response("{}"));
    expect(await (await fromCodingAgent(asked("tools/call"), answer)).json()).toMatchObject({ id: 7, result: { isError: true } });
    expect(answered).toEqual([]);
    await fromCodingAgent(asked("tools/list"), answer);
    expect(answered).toEqual(["answered"]);
  });

  it("marks only core tools as alwaysLoad for Claude Code, omits open_document/add_file in-app, and adds no _meta for other agents", async () => {
    const [{ fromCodingAgent }, { ACP_HEADER, holdSecret }, { handleMcpRequest }, { AGENTS }] = await Promise.all([import("./routes"), import("@platform/agent/acp/binding.ts"), import("../mcp/http"), import("@platform/agent/acp/agents.ts")]);
    const listed = async (agent: string) => {
      const secret = `listing-${agent}`;
      holdSecret(secret, `acp-listing-${agent}`, AGENTS.find((a) => a.id === agent)!.toolMeta);
      const request = new Request("http://127.0.0.1:3301/api/mcp", { method: "POST", headers: { [ACP_HEADER]: secret, "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-11-25" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }) });
      const body = await (await fromCodingAgent(request, (a) => handleMcpRequest(request, a))).text();
      return (JSON.parse(/^data: (.*)$/m.exec(body)?.[1] ?? body) as { result: { tools: Array<{ name: string; _meta?: unknown }> } }).result.tools;
    };
    const claude = await listed("claude");
    const claudeNames = claude.map((t) => t.name);
    expect(claudeNames).toEqual(expect.arrayContaining(["build_project", "look", "check_params", "check_motion", "check_print", "set_title", "read_guide", "library_docs"]));
    expect(claudeNames).not.toContain("open_document");
    expect(claudeNames).not.toContain("add_file");
    const eager = claude.filter((t) => (t._meta as Record<string, unknown> | undefined)?.["anthropic/alwaysLoad"] === true).map((t) => t.name).sort();
    expect(eager).toEqual(["build_project", "inspect_file", "library_docs", "look", "read_guide", "set_param"]);
    expect((await listed("codex")).filter((t) => t._meta)).toEqual([]);
  });

  it("opens a measuring sheet a coding agent asks for over MCP during its turn as the chat's, on that turn's model", async () => {
    const [{ actingFor, getSession, withSession }, { allCommands }, { resultText }, { sheetOf }] = await Promise.all([current(), import("../commands/table"), import("../commands/commands"), import("../cad/measure/measurements")]);
    const s = agentDoc(await getSession(`acp-measure-${Date.now()}`));
    s.turns.push({ turn: "acp-turn", model: "acp/claude/opus", agent: "Claude Code", effort: "high", startedAt: Date.now(), state: "running" });
    const mcp: Doc = { id: () => s.id, current: async () => s, link: (path) => `http://app.test${path}`, bring: async () => ({ error: "nothing is fetched here" }), asked: new Set(["printing"]) };
    const steps = [{ id: "rim", title: "Across the rim", how: "Close the big jaws across the rim." }];
    const opened = resultText(await actingFor(s.id, "acp-turn", () => withSession(s, () => allCommands().measure.run(mcp, { title: "Rim", steps }))));
    expect(sheetOf(s)).toMatchObject({ door: "app", model: "acp/claude/opus", effort: "high" });
    expect(opened).toContain("the turn ends here: the person answers on the sheet, and their answers are the next message");
  });

  it("files a report a coding agent sends over MCP during its turn as the chat's, by that turn's agent and model, whatever its MCP client calls itself", async () => {
    const [{ actingFor, getSession, withAuthor, withSession }, { allCommands }, { resultText }, { listReports }] = await Promise.all([current(), import("../commands/table"), import("../commands/commands"), import("../store/reports")]);
    const s = agentDoc(await getSession(`acp-report-${Date.now()}`));
    s.turns.push({ turn: "acp-turn", model: "acp/agy/gemini-4-neon", agent: "Antigravity", effort: "high", startedAt: Date.now(), state: "running" });
    const mcp: Doc = { id: () => s.id, current: async () => s, link: (path) => `http://app.test${path}`, bring: async () => ({ error: "nothing is fetched here" }), asked: new Set(["printing"]) };
    const words = { kind: "missing", title: `3MF parts a print-in-place hinge (${s.id})`, happened: "The export laid the two halves apart.", said: '"a lid on a print-in-place hinge"', repro: "Build a hinged box, export 3mf." };
    // Antigravity's MCP client gives no name: the server knows its calls as "a client"'s (mcp/context.ts `authored`).
    const sent = resultText(await actingFor(s.id, "acp-turn", () => withAuthor({ harness: "a client" }, () => withSession(s, () => allCommands().report_issue.run(mcp, words)))));
    expect((await listReports()).find((r) => r.title === words.title)).toMatchObject({ door: "app", turn: "acp-turn", outgoing: "draft", by: { harness: "Antigravity", model: "acp/agy/gemini-4-neon", effort: "high" } });
    expect(sent).toContain("next: carry on with the request: the person sees the draft report as a card, and can review, send, or dismiss it");
  });

  it("tells the turn a coding agent's call over MCP acts for what the command answered besides its words, by the words its agent reads first, for the call's card", async () => {
    const [{ fromCodingAgent }, { ACP_HEADER, bindTurn, holdSecret }, { startRun }, { handleMcpRequest }, { getSession, mutateCode }] = await Promise.all([
      import("./routes"),
      import("@platform/agent/acp/binding.ts"),
      import("@platform/agent/turn/run.ts"),
      import("../mcp/http"),
      current(),
    ]);
    const s = agentDoc(await getSession(`acp-card-${Date.now()}`));
    await mutateCode(s, () => cube(3), "write program");
    s.turns.push({ turn: "acp-turn", model: "acp/claude/opus", agent: "Claude Code", effort: "high", startedAt: Date.now(), state: "running" });
    const secret = `card-${s.id}`;
    holdSecret(secret, s.id);
    const told: Array<[string, unknown]> = [];
    const run = startRun();
    bindTurn(secret, { turn: "acp-turn", run, answered: (words, card) => told.push([words, card]) });
    try {
      const steps = [{ id: "rim", title: "Across the rim", how: "Close the big jaws across the rim." }];
      const call = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "measure", arguments: { document: s.id, title: "Rim", steps } } };
      const request = new Request("http://127.0.0.1:3301/api/mcp", { method: "POST", headers: { [ACP_HEADER]: secret, "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-11-25" }, body: JSON.stringify(call) });
      const body = await (await fromCodingAgent(request, (agent) => handleMcpRequest(request, agent))).text();
      const { result } = JSON.parse(/^data: (.*)$/m.exec(body)?.[1] ?? body) as { result: { content: Array<{ type: string; text?: string }> } };
      expect(told).toEqual([[result.content[0].text, { ok: true, waits: true }]]);
    } finally {
      bindTurn(secret, undefined);
      run.dispose();
    }
  });
});
