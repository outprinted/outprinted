// A coding agent over ACP, for the harness's tests of turns on one (acp/acp.test.ts),
// of asking Antigravity whether it is signed in (acp/status.test.ts), and as
// opencode in the browser tests (e2e/fixtures/agents):
// it keeps its sessions in files under FAKE_ACP_STATE, so a session outlives
// the process and a load replays it, and answers what it was asked with what
// it was given. A session opens showing as its effort the person's own
// setting, "high", and runs on "low" until one is set. Words the person said
// in a session (each message's last paragraph: a hand-over before it quotes
// others' words) choose how it loads: "slow to load" writes a file `loading`
// under FAKE_ACP_STATE as it starts, then waits 1.5 s before it replays;
// "lost" answers, 50 ms on as an agent looking for it would, that there is
// no such session; "stops while loading" writes `loading` too, then exits
// 0.5 s on, the first time only (while a file `stopped` is not there). A file
// `deaf` under FAKE_ACP_STATE holding "initialize", "new", "load" or "set"
// leaves that request unanswered while it is there, as an agent stuck
// starting, opening or replaying a conversation or taking an option does, and writes a file `unanswered` naming the request as it begins
// to wait. Words in the message choose what it does:
//   "slow"  (not "slow to load") says how much of its 1M window it holds, and the secret its MCP server's header carries,
//           then waits for the turn to be cancelled;
//   "deaf"  says the same, then never ends its prompt, cancelled or not;
//   "ask"   asks permission for a command of its own, for another tool, and for a
//           tool of the turn's server filed under "execute";
//   "exit"  at the end exits mid-turn (a hand-over before the message may quote an earlier one);
//   "login" refuses, as an agent not signed in does;
//   "told"  says the instructions its session was opened with and the guide it was started with;
//   "recall" at the end says everything it was handed with it;
//   "own tools" says the own tools its session was opened or last loaded with (`_meta.on`);
//   "long answer" says four megabytes, then twenty thousand pieces of one character;
//   "open sessions" says the sessions it holds open, opened or loaded and not closed since;
//   "queue" says it is waiting, then answers the first message put into its turn
//           (`_session/steering`, which it takes with FAKE_ACP_STEERS set), or, after 3 s, that none came;
//           "queue early" says nothing until then, only how much of its window it holds;
//   "gate <folder>" writes a broken a.txt in the folder, builds nothing, and ends; told it is
//           not done, it stands by it, or with "fix" in the first message takes a.txt away again;
//   "stop me" says "checking", starts a call of the turn's server's check_params and waits for the
//           turn to be cancelled; cancelled, it ends the call as Claude Code does, refused by the person,
//           and keeps the stop in its history as Claude Code does, as a message from the person;
//   "own command" starts a command of its own, asks permission for it, and ends it refused;
//   "question" asks the person which keyboard, as opencode's question tool does (a form of a pick
//           and words of their own), and says what it heard, or that the client offered no form;
//   "blocked" fetches a Printables page as opencode's webfetch does, refused 403, then waits up to
//           3 s for a word put into its turn (FAKE_ACP_STEERS) and says what it heard; sent to a
//           browser tool after its turn (no FAKE_ACP_STEERS), it opens the page in Chrome DevTools,
//           which Akamai turns away, and told so, says it looks elsewhere;
//   "cards" calls the turn's server's measure, set_title and check_print, and reports each
//           result as Claude Code's adapter does, a block of content for each of the result's;
//           started with FAKE_ACP_STDIO, it takes its MCP server over stdio alone, starting the
//           program it is handed as Antigravity does, and names each call as Antigravity does;
// anything else is a build: thinking, a call of the turn's server's build
// tool, and a reply saying what it was given, with what it used as opencode
// counts it, or, with "subagent" in the message, as Claude Code's adapter
// does, by the models that ran it.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";

// Each session in a file of its own, which only the process it is open in
// writes: the harness asks every fake agent's process for its models at
// once, and in one file of them all, a process writing back what it had
// read dropped the session another had just opened, whose model the
// listing then could not set.
const sessions = join(process.env.FAKE_ACP_STATE, "sessions");
mkdirSync(sessions, { recursive: true });
const at = (id) => join(sessions, `${id}.json`);
/** A session as kept; undefined where there is none. */
const read = (id) => (existsSync(at(id)) ? JSON.parse(readFileSync(at(id), "utf8")) : undefined);
/** Keep a session, whole and then put in place, so a process ended as it writes leaves none half-written. */
const write = (id, s) => {
  const next = `${at(id)}.${process.pid}`;
  writeFileSync(next, JSON.stringify(s));
  renameSync(next, at(id));
  return s;
};
/** Waits while the file `deaf` names this request (`initialize`, `new`, `load`, `set`), having written a file `unanswered` that names it. */
const deaf = async (request) => {
  const at = join(process.env.FAKE_ACP_STATE, "deaf");
  const named = () => existsSync(at) && readFileSync(at, "utf8") === request;
  if (named()) writeFileSync(join(process.env.FAKE_ACP_STATE, "unanswered"), request);
  while (named()) await new Promise((r) => setTimeout(r, 20));
};
const cancelled = new Set();
/** Whether the client asks the person a form an agent sends it (ACP `elicitation.form`). */
let forms = false;
/** What Claude Code answers a call the person stopped or refused with, which its adapter fences as code. */
const REJECTED = "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). STOP what you are doing and wait for the user to tell you how to proceed.";
/** The sessions running a prompt, each with what was put into it since. */
const running = new Map();
/** The sessions this process holds open, opened or loaded and not closed since: each one a process of its own in Claude Code's adapter. */
const open = new Set();

/** Each stdio MCP server a session was handed, started once, by its command line: the program, and its answers by request id. */
const started = new Map();
/** A request to a stdio MCP server, as an agent that takes MCP so makes one: the server started where it is not yet, as the agent starts it for the session. */
const overStdio = (server, method, params) => {
  const key = JSON.stringify([server.command, server.args, server.env]);
  let s = started.get(key);
  if (!s) {
    const child = spawn(server.command, server.args, { env: { ...process.env, ...Object.fromEntries(server.env.map((e) => [e.name, e.value])) }, stdio: ["pipe", "pipe", "inherit"] });
    s = { child, waiting: new Map(), next: 1, rest: "" };
    child.stdout.on("data", (d) => {
      const lines = (s.rest + d).split("\n");
      s.rest = lines.pop();
      for (const l of lines) if (l.trim()) {
        const m = JSON.parse(l);
        s.waiting.get(m.id)?.(m);
        s.waiting.delete(m.id);
      }
    });
    started.set(key, s);
  }
  const id = s.next++;
  return new Promise((resolve) => {
    s.waiting.set(id, (m) => resolve(m.result ?? null));
    s.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  });
};
/** A JSON-RPC request to the session's MCP server, with its header, as an agent makes one; null where nothing answers there. */
const rpc = async (server, method, params) => {
  if (server?.command) return overStdio(server, method, params);
  if (process.env.FAKE_ACP_STDIO) return null;
  try {
    const res = await fetch(server.url, { method: "POST", headers: { "content-type": "application/json", [server.headers[0].name]: server.headers[0].value }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    return (await res.json()).result;
  } catch {
    return null;
  }
};
/** What a tool of the session's server is called on its card: as Claude Code names it, or as Antigravity does (FAKE_ACP_STDIO). */
const calledAs = (server, name) => (process.env.FAKE_ACP_STDIO ? `Run mcp_${server.name}_${name}` : `mcp__${server.name}__${name}`);

/** Each model's own effort levels, which a session offers while it is on that model. */
const EFFORTS = { m1: ["low", "high"], "vendor/m2": ["low", "medium", "high", "max"] };

const options = (s) => [
  {
    id: "model",
    name: "Model",
    type: "select",
    currentValue: s.model,
    options: [
      { value: "default", name: "Default" },
      { value: "m1", name: "Model One" },
      { value: "vendor/m2", name: "vendor/Model Two" },
    ],
  },
  // Named by ACP's category for it alone where it takes MCP over stdio, as Antigravity's is.
  {
    ...(process.env.FAKE_ACP_STDIO ? { id: "thought_level", category: "thought_level" } : { id: "reasoning_effort" }),
    name: "Effort",
    type: "select",
    currentValue: s.shows,
    options: [{ value: "default", name: "Default" }, ...EFFORTS[s.model].map((value) => ({ value, name: value }))],
  },
  // A session opens in the mode the person's own settings say, here the default one.
  {
    id: "mode",
    name: "Mode",
    type: "select",
    currentValue: s.mode,
    options: [
      { value: "default", name: "Default" },
      { value: "acceptEdits", name: "Accept Edits" },
      { value: "bypassPermissions", name: "Bypass Permissions" },
      { value: "auto", name: "Auto" },
    ],
  },
];

const conn = new acp.AgentSideConnection(
  (client) => {
    /** Kept for a replay, and sent now unless it is what the client said. */
    const say = async (sessionId, update) => {
      const s = read(sessionId);
      s.history.push(update);
      write(sessionId, s);
      if (update.sessionUpdate !== "user_message_chunk") await client.sessionUpdate({ sessionId, update });
    };
    return {
      async initialize(params) {
        await deaf("initialize");
        forms = params.clientCapabilities?.elicitation?.form !== undefined;
        return {
          protocolVersion: acp.PROTOCOL_VERSION,
          // Started with FAKE_ACP_STDIO, it takes MCP servers over stdio alone, as Antigravity does.
          agentCapabilities: { loadSession: true, promptCapabilities: { image: true }, mcpCapabilities: process.env.FAKE_ACP_STDIO ? {} : { http: true }, sessionCapabilities: { close: {} } },
          ...(process.env.FAKE_ACP_STEERS ? { _meta: { steering: { supported: true } } } : {}),
        };
      },
      async extMethod(method, params) {
        if (method !== "_session/steering") throw acp.RequestError.methodNotFound(method);
        const steered = running.get(params.sessionId);
        if (!steered) return { outcome: "promptRequired", reason: "noRunningTurn" };
        const messageId = `steered-${Date.now()}`;
        for (const block of params.prompt) await say(params.sessionId, { sessionUpdate: "user_message_chunk", content: block, messageId });
        steered.push(params.prompt.find((b) => b.type === "text")?.text ?? "");
        return { outcome: "injected" };
      },
      async newSession(params) {
        await deaf("new");
        // Started signed out (FAKE_ACP_SIGNED_OUT), it refuses every session, as Codex does.
        if (process.env.FAKE_ACP_SIGNED_OUT) throw acp.RequestError.authRequired();
        const sessionId = `s${Date.now()}${Math.random().toString(36).slice(2, 6)}`;
        // An agent lists its servers' tools as a session opens, before any turn.
        const listed = (await rpc(params.mcpServers[0], "tools/list", {}))?.tools?.map((t) => t.name) ?? [];
        const s = write(sessionId, { model: "m1", effort: "low", shows: "high", mode: "default", cwd: params.cwd, mcpServers: params.mcpServers, listed, told: params._meta?.systemPrompt?.append ?? null, history: [] });
        open.add(sessionId);
        return { sessionId, configOptions: options(s) };
      },
      async loadSession(params) {
        await deaf("load");
        const s = read(params.sessionId);
        if (!s) throw acp.RequestError.resourceNotFound(params.sessionId);
        const said = s.history.flatMap((u) => (u.sessionUpdate === "user_message_chunk" && u.content.type === "text" ? [u.content.text.split("\n\n").at(-1)] : [])).join("\n");
        if (said.includes("lost")) {
          await new Promise((r) => setTimeout(r, 50));
          throw acp.RequestError.resourceNotFound(params.sessionId);
        }
        const stopped = join(process.env.FAKE_ACP_STATE, "stopped");
        if (said.includes("stops while loading") && !existsSync(stopped)) {
          writeFileSync(stopped, "");
          writeFileSync(join(process.env.FAKE_ACP_STATE, "loading"), "");
          await new Promise((r) => setTimeout(r, 500));
          process.exit(3);
        }
        if (said.includes("slow to load")) {
          writeFileSync(join(process.env.FAKE_ACP_STATE, "loading"), "");
          await new Promise((r) => setTimeout(r, 1500));
        }
        s.mcpServers = params.mcpServers;
        s.cwd = params.cwd;
        write(params.sessionId, s);
        for (const update of s.history) await client.sessionUpdate({ sessionId: params.sessionId, update });
        open.add(params.sessionId);
        return { configOptions: options(s) };
      },
      async setSessionConfigOption(params) {
        await deaf("set");
        const s = read(params.sessionId);
        if (params.configId === "model" || params.configId === "mode") s[params.configId] = params.value;
        else s.effort = s.shows = params.value;
        write(params.sessionId, s);
        return { configOptions: options(s) };
      },
      async closeSession(params) {
        open.delete(params.sessionId);
        return {};
      },
      // As Antigravity 1.5.20 answered on 30 November: signed out, a refusal; signed in, the plan it is on.
      async authenticate() {
        if (process.env.FAKE_ACP_SIGNED_OUT) throw acp.RequestError.internalError(undefined, "No browser is available here (this is a remote (SSH) session, so the browser's sign-in redirect can't reach this machine).");
        return { _meta: { antigravity: { tier: { name: "Google AI Pro" } } } };
      },
      async cancel(params) {
        cancelled.add(params.sessionId);
      },
      async prompt(params) {
        const id = params.sessionId;
        running.set(id, []);
        try {
          return await answer(params);
        } finally {
          running.delete(id);
        }
      },
    };

    async function answer(params) {
        const id = params.sessionId;
        // Each message its own id, as Claude Code's adapter stamps them.
        const messageId = `prompt-${Date.now()}`;
        for (const block of params.prompt) await say(id, { sessionUpdate: "user_message_chunk", content: block, messageId });
        const text = params.prompt.find((b) => b.type === "text")?.text ?? "";
        const s = read(id);
        const server = s.mcpServers[0];
        if (text.endsWith("recall")) {
          await say(id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `heard ${text}` } });
          return { stopReason: "end_turn" };
        }
        if (text.endsWith("exit")) process.exit(3);
        if (text.includes("login")) throw acp.RequestError.authRequired();
        if (text.includes("deaf")) {
          await say(id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `secret:${server.headers[0].value}` } });
          await new Promise(() => {});
        }
        if (text.includes("slow") && !text.includes("slow to load")) {
          await say(id, { sessionUpdate: "usage_update", used: 52_000, size: 1_000_000 });
          await say(id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `secret:${server.headers[0].value}` } });
          while (!cancelled.has(id)) await new Promise((r) => setTimeout(r, 20));
          cancelled.delete(id);
          return { stopReason: "cancelled" };
        }
        if (text.includes("told")) {
          await say(id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `instructions ${JSON.stringify(s.told)} guide ${process.env.FAKE_ACP_GUIDE} opened ${text.startsWith("OPENING") ? "yes" : "no"} guidein ${process.env.FAKE_ACP_GUIDE && text.includes(process.env.FAKE_ACP_GUIDE) ? "yes" : "no"}` } });
          return { stopReason: "end_turn" };
        }
        if (text.includes("long answer")) {
          // Four megabytes, then twenty thousand pieces of one character, as a model streams them; kept for a replay as one.
          const pieces = ["x".repeat(4_000_000), ...Array(20_000).fill("y")];
          for (const piece of pieces) await client.sessionUpdate({ sessionId: id, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: piece } } });
          write(id, { ...read(id), history: [...read(id).history, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: pieces.join("") } }] });
          return { stopReason: "end_turn" };
        }
        if (text.includes("open sessions")) {
          await say(id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `open ${[...open].join(" ")}` } });
          return { stopReason: "end_turn" };
        }
        if (text.includes("own tools")) {
          await say(id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `on ${JSON.stringify(s.on ?? [])}` } });
          return { stopReason: "end_turn" };
        }
        if (text.includes("question")) {
          if (!forms) {
            await say(id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "no form to ask with" } });
            return { stopReason: "end_turn" };
          }
          await say(id, { sessionUpdate: "tool_call", toolCallId: "asked", title: "question", kind: "other", status: "in_progress", rawInput: {} });
          const got = await client.createElicitation({
            mode: "form",
            sessionId: id,
            toolCallId: "asked",
            message: "Which keyboard?",
            requestedSchema: {
              type: "object",
              properties: {
                q0: { type: "string", title: "Donor keyboard", description: "Which Magic Keyboard is the board from?", oneOf: [{ const: "Standard", title: "Standard" }, { const: "Numpad", title: "Numpad", description: "A2520" }] },
                q0_custom: { type: "string", title: "Donor keyboard (other)", description: "Type your own answer" },
              },
            },
          });
          await say(id, { sessionUpdate: "tool_call_update", toolCallId: "asked", status: "completed", content: [{ type: "content", content: { type: "text", text: got.action } }] });
          await say(id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `heard ${JSON.stringify(got)}` } });
          return { stopReason: "end_turn" };
        }
        if (text.includes("blocked")) {
          const url = "https://www.printables.com/model/320000-standalone-touch-id-module-for-mac";
          await say(id, { sessionUpdate: "tool_call", toolCallId: "fetched", title: "webfetch", kind: "fetch", status: "pending", rawInput: { url } });
          await say(id, { sessionUpdate: "tool_call_update", toolCallId: "fetched", status: "failed", content: [{ type: "content", content: { type: "text", text: `StatusCode: non 2xx status code (403 GET ${url})` } }] });
          const steered = running.get(id);
          for (let i = 0; i < 150 && !steered.length; i++) await new Promise((r) => setTimeout(r, 20));
          await say(id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: steered.length ? `heard ${steered[0]}` : "heard nothing" } });
          return { stopReason: "end_turn" };
        }
        if (text.includes("open it in a browser tool you have")) {
          const url = "https://www.printables.com/model/320000-standalone-touch-id-module-for-mac";
          await say(id, { sessionUpdate: "tool_call", toolCallId: "browsed", title: "mcp__chrome-devtools__navigate_page", kind: "other", status: "pending", rawInput: { url } });
          await say(id, { sessionUpdate: "tool_call_update", toolCallId: "browsed", status: "completed", content: [{ type: "content", content: { type: "text", text: "<h1>Access Denied</h1>You don't have permission to access this server." } }] });
          await say(id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "turned away" } });
          return { stopReason: "end_turn" };
        }
        if (text.includes("turned the browser away")) {
          await say(id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "looking elsewhere" } });
          return { stopReason: "end_turn" };
        }
        if (text.includes("queue")) {
          if (text.includes("early")) await say(id, { sessionUpdate: "usage_update", used: 100, size: 200_000 });
          else await say(id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "waiting" } });
          const steered = running.get(id);
          for (let i = 0; i < 150 && !steered.length; i++) await new Promise((r) => setTimeout(r, 20));
          await say(id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: steered.length ? ` heard ${steered[0]}` : " heard nothing" } });
          return { stopReason: "end_turn" };
        }
        if (text.includes("Not done yet")) {
          const { folder, fix } = s.gate;
          if (fix) unlinkSync(join(folder, "a.txt"));
          await say(id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: fix ? "took it away" : "standing by it" } });
          return { stopReason: "end_turn", usage: { totalTokens: 15, inputTokens: 10, outputTokens: 5 } };
        }
        // A folder by its absolute path, Windows's from its drive.
        const gated = /\bgate (fix )?(\/\S+|[A-Za-z]:\\\S+)/.exec(text);
        if (gated) {
          const folder = gated[2];
          write(id, { ...read(id), gate: { folder, fix: !!gated[1] } });
          writeFileSync(join(folder, "a.txt"), "broken");
          await say(id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "wrote a.txt" } });
          return { stopReason: "end_turn", usage: { totalTokens: 30, inputTokens: 20, outputTokens: 10 } };
        }
        if (text.includes("stop me")) {
          await say(id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "checking" } });
          await say(id, { sessionUpdate: "tool_call", toolCallId: "cut", title: `mcp__${server.name}__check_params`, kind: "other", status: "pending", rawInput: { document: "d" } });
          while (!cancelled.has(id)) await new Promise((r) => setTimeout(r, 20));
          cancelled.delete(id);
          await say(id, { sessionUpdate: "tool_call_update", toolCallId: "cut", status: "failed", content: [{ type: "content", content: { type: "text", text: `\`\`\`\n${REJECTED}\n\`\`\`` } }] });
          await say(id, { sessionUpdate: "user_message_chunk", content: { type: "text", text: "[Request interrupted by user for tool use]" }, messageId: `interrupted-${Date.now()}` });
          return { stopReason: "cancelled" };
        }
        if (text.includes("own command")) {
          await say(id, { sessionUpdate: "tool_call", toolCallId: "own", title: "Bash", kind: "execute", status: "pending", rawInput: { command: "ls" }, _meta: { claudeCode: { toolName: "Bash" } } });
          await client.requestPermission({ sessionId: id, toolCall: { toolCallId: "own", title: "Bash", kind: "execute" }, options: [{ optionId: "yes", name: "Allow", kind: "allow_once" }, { optionId: "no", name: "Reject", kind: "reject_once" }] });
          await say(id, { sessionUpdate: "tool_call_update", toolCallId: "own", status: "failed", content: [{ type: "content", content: { type: "text", text: `\`\`\`\n${REJECTED}\n\`\`\`` } }] });
          await say(id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "could not run it" } });
          return { stopReason: "end_turn" };
        }
        if (text.includes("cards")) {
          for (const [i, name] of ["measure", "set_title", "check_print"].entries()) {
            const call = `card-${i}`;
            await say(id, { sessionUpdate: "tool_call", toolCallId: call, title: calledAs(server, name), kind: "other", status: "pending", rawInput: { document: "d" } });
            const got = await rpc(server, "tools/call", { name, arguments: { document: "d" } });
            await say(id, { sessionUpdate: "tool_call_update", toolCallId: call, status: got.isError ? "failed" : "completed", content: got.content.map((c) => ({ type: "content", content: c })) });
          }
          await say(id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "a sheet for you" } });
          return { stopReason: "end_turn" };
        }
        if (text.includes("agy-check")) {
          // Antigravity's calls: a tool of its own by `name`, with its kind, a title for a person and the file it is on, named from the folder its process runs in; and the turn's server's tool by the name it gives a server it holds one of that name of already.
          const file = join(s.cwd, "main.py");
          const calls = [
            { toolCallId: "agy-run", name: "run_command", kind: "execute", title: "ls -la", rawInput: { CommandLine: "ls -la" } },
            { toolCallId: "agy-read", name: "read_file", kind: "read", title: "File ../../workspaces/d/main.py", locations: [{ path: file }], rawInput: { Path: file } },
            { toolCallId: "agy-served", name: `mcp_${server.name}_1d5705d0_look`, kind: "other", title: `Run mcp_${server.name}_1d5705d0_look`, rawInput: {} },
          ];
          for (const call of calls) {
            await say(id, { sessionUpdate: "tool_call", status: "in_progress", ...call });
            await say(id, { sessionUpdate: "tool_call_update", status: "completed", ...call, content: [{ type: "content", content: { type: "text", text: "done" } }] });
          }
          return { stopReason: "end_turn" };
        }
        if (text.includes("cwd-check")) {
          await say(id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `cwd:${s.cwd}` } });
          return { stopReason: "end_turn" };
        }
        if (text.includes("env-check")) {
          const keys = text.split("env-check ")[1]?.trim().split(/\s+/).filter(Boolean) ?? [];
          const seen = Object.fromEntries(keys.map((k) => [k, process.env[k] ?? null]));
          await say(id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: JSON.stringify(seen) } });
          return { stopReason: "end_turn" };
        }
        const permMatch = /<<PERM_CASES>>([\s\S]*?)<<\/PERM_CASES>>/.exec(text);
        if (permMatch) {
          const { symlinks = [], calls } = JSON.parse(permMatch[1]);
          for (const [target, linkPath] of symlinks) symlinkSync(target, linkPath);
          const results = [];
          try {
            for (const tc of calls) {
              const resolved = JSON.parse(JSON.stringify(tc).replaceAll("__SERVER__", server.name).replaceAll("__CWD__", s.cwd));
              const res = await client.requestPermission({
                sessionId: id,
                toolCall: resolved,
                options: [
                  { optionId: "once", name: "Allow once", kind: "allow_once" },
                  { optionId: "always", name: "Allow always", kind: "allow_always" },
                  { optionId: "no", name: "Reject", kind: "reject_once" },
                ],
              });
              results.push([resolved.toolCallId, res.outcome.optionId ?? res.outcome.outcome]);
            }
          } finally {
            for (const [, linkPath] of symlinks) if (existsSync(linkPath)) unlinkSync(linkPath);
          }
          await say(id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: JSON.stringify(results) } });
          return { stopReason: "end_turn" };
        }
        if (text.includes("write-disk")) {
          writeFileSync(join(s.cwd, "main.py"), "# edited on disk\n");
          await new Promise((r) => setTimeout(r, 450));
          await say(id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "wrote disk" } });
          return { stopReason: "end_turn" };
        }
        if (text.includes("perm-check")) {
          const ask = async (toolCall) => {
            const res = await client.requestPermission({
              sessionId: id,
              toolCall,
              options: [
                { optionId: "once", name: "Allow once", kind: "allow_once" },
                { optionId: "always", name: "Allow always", kind: "allow_always" },
                { optionId: "no", name: "Reject", kind: "reject_once" },
              ],
            });
            return res.outcome.optionId ?? res.outcome.outcome;
          };
          await say(id, { sessionUpdate: "tool_call", toolCallId: "served", title: `mcp.${server.name}.build_project`, kind: "execute", status: "pending", rawInput: {} });
          const rRead = await ask({ toolCallId: "p-read", title: "Read", kind: "read", rawInput: { file_path: "main.py" } });
          const rEdit = await ask({ toolCallId: "p-edit", title: "Edit", kind: "edit", rawInput: { file_path: "main.py" } });
          const rExec1 = await ask({ toolCallId: "p-exec1", title: "Bash", kind: "execute", rawInput: { command: "echo first" } });
          const rExec2 = await ask({ toolCallId: "p-exec2", title: "Bash", kind: "execute", rawInput: { command: "echo second" } });
          const rServed = await ask({ toolCallId: "served", kind: "execute" });
          await say(id, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: `mode:${s.mode} read:${rRead} edit:${rEdit} exec1:${rExec1} exec2:${rExec2} server:${rServed}` },
          });
          return { stopReason: "end_turn" };
        }
        if (text.includes("perm-hang")) {
          await say(id, { sessionUpdate: "tool_call", toolCallId: "p-hang", title: "Bash", kind: "execute", status: "pending", rawInput: { command: "sleep 60" } });
          const res = await client.requestPermission({
            sessionId: id,
            toolCall: { toolCallId: "p-hang", title: "Bash", kind: "execute", rawInput: { command: "sleep 60" } },
            options: [
              { optionId: "once", name: "Allow once", kind: "allow_once" },
              { optionId: "no", name: "Reject", kind: "reject_once" },
            ],
          });
          await say(id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `outcome:${res.outcome.optionId ?? res.outcome.outcome}` } });
          return { stopReason: cancelled.has(id) ? "cancelled" : "end_turn" };
        }
        if (text.includes("video-check")) {
          const summary = params.prompt.map((b) => (b.type === "image" ? `img:${b.mimeType}` : `txt:${b.text}`)).join(" | ");
          await say(id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: summary } });
          return { stopReason: "end_turn" };
        }
        if (text.includes("ask")) {
          const ask = async (toolCall) =>
            (await client.requestPermission({ sessionId: id, toolCall, options: [{ optionId: "yes", name: "Allow", kind: "allow_once" }, { optionId: "no", name: "Reject", kind: "reject_once" }] })).outcome;
          // A call of the turn's server's own tool, as Codex asks for one: started, then asked for by its id alone, filed under "execute".
          await say(id, { sessionUpdate: "tool_call", toolCallId: "served", title: `mcp.${server.name}.delete`, kind: "execute", status: "pending", rawInput: {} });
          const [command, tool, served] = [await ask({ toolCallId: "execute", title: "execute", kind: "execute" }), await ask({ toolCallId: "other", title: "other", kind: "other" }), await ask({ toolCallId: "served", kind: "execute" })];
          await say(id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `execute:${command.optionId} other:${tool.optionId} server:${served.optionId}` } });
          return { stopReason: "end_turn" };
        }
        await say(id, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } });
        await say(id, { sessionUpdate: "tool_call", toolCallId: "t1", title: `mcp__${server.name}__build_project`, kind: "other", status: "pending", rawInput: {} });
        await say(id, { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed", rawInput: { document: "d" }, content: [{ type: "content", content: { type: "text", text: "built version 1" } }] });
        // The window it runs the model with: Claude Code's on its 1M lane, and else a 200k one.
        await say(id, { sessionUpdate: "usage_update", used: 1200, size: text.includes("subagent") ? 1_000_000 : 200_000 });
        if (text.includes("limit")) {
          // Claude Code's adapter's word of its subscription's windows: the SDK's rate_limit_event, one window an event, as `_claude/rateLimit` (SDKRateLimitInfo: epoch seconds, a share used).
          const hour = Math.floor(Date.now() / 1000) + 3600;
          await say(id, { sessionUpdate: "usage_update", used: 1200, size: 200_000, _meta: { "_claude/rateLimit": { status: "allowed_warning", resetsAt: hour, rateLimitType: "five_hour", utilization: 0.91, surpassedThreshold: 0.9, isUsingOverage: false, overageStatus: "rejected", overageDisabledReason: "org_level_disabled" } } });
          await say(id, { sessionUpdate: "usage_update", used: 1200, size: 200_000, _meta: { "_claude/rateLimit": { status: "allowed", resetsAt: hour + 3 * 86_400, rateLimitType: "seven_day", utilization: 0.34, isUsingOverage: false } } });
        }
        const images = params.prompt.filter((b) => b.type === "image").length;
        // Each picture by the words of the block right before it, as a model reads which one is which.
        const named = params.prompt.flatMap((b, i) => (b.type === "image" ? [params.prompt[i - 1]?.type === "text" && i > 1 ? params.prompt[i - 1].text : "unnamed"] : []));
        const reply = `model ${s.model} effort ${s.effort} mode ${s.mode} server ${server.name} header ${server.headers[0].name} images ${images}${images ? ` named ${named.join(",")}` : ""} opened ${text.startsWith("OPENING") ? "yes" : "no"}`;
        await say(id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply } });
        if (text.includes("subagent")) {
          // Claude Code's adapter's answer: the main loop's tokens, the input without the cache, and the models that ran the turn, a subagent's among them, in `_meta.quota`.
          const opus = { totalTokens: 1_706_905, inputTokens: 50, cachedInputTokens: 1_575_066, cachedWriteTokens: 96_272, outputTokens: 35_517, reasoningOutputTokens: 0 };
          const haiku = { totalTokens: 40_100, inputTokens: 1_200, cachedInputTokens: 30_000, cachedWriteTokens: 8_000, outputTokens: 900, reasoningOutputTokens: 0 };
          const usage = { totalTokens: 1_706_905, inputTokens: 50, outputTokens: 35_517, cachedReadTokens: 1_575_066, cachedWriteTokens: 96_272 };
          return { stopReason: "end_turn", usage, _meta: { quota: { token_count: opus, model_usage: [{ model: "claude-opus-5-5[1m]", token_count: opus }, { model: "claude-haiku-4-5-20251001", token_count: haiku }] } } };
        }
        // opencode's answer: each kind apart, the input without the cache and the output without the thinking, which its total adds to them; no models.
        return { stopReason: "end_turn", usage: { totalTokens: 1_037_069, inputTokens: 36, outputTokens: 7_141, thoughtTokens: 44_916, cachedReadTokens: 884_470, cachedWriteTokens: 100_506 } };
    }
  },
  acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)),
);
await conn.closed;
