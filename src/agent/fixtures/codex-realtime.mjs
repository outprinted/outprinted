#!/usr/bin/env node
import { renameSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
if (args[0] === "--version") {
  console.log("codex-cli 0.177.3");
  process.exit(0);
}
if (args[0] === "login" && args[1] === "status") {
  console.log("Logged in using ChatGPT");
  process.exit(0);
}
if (args[0] !== "app-server") process.exit(1);

const mode = process.env.FAKE_CODEX_VOICE_MODE;
const stateFile = process.env.FAKE_CODEX_VOICE_RECORD;
const record = { threadStarts: [], threadResumes: [], realtimeStarts: [], approvals: [], stopped: false, unsubscribed: false };

function save() {
  if (!stateFile) return;
  const tmp = `${stateFile}.tmp`;
  writeFileSync(tmp, JSON.stringify(record));
  renameSync(tmp, stateFile);
}
const write = (body) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...body })}\n`);
const event = (name, threadId, params = {}) => write({ method: `thread/realtime/${name}`, params: { threadId, ...params } });
let serverRequest = 1000;

function say(threadId, role, text) {
  const item = { id: `item-${role}`, type: "transcriptSegment", role };
  if (mode === "dual") {
    event("item/started", threadId, { item });
    event("item/transcript/delta", threadId, { itemId: item.id, delta: text });
  }
  event("transcript/delta", threadId, { role, delta: text });
  if (mode === "dual") event("item/completed", threadId, { item: { ...item, text } });
  event("transcript/done", threadId, { role, text });
}

createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params, result, error } = JSON.parse(line);
  const reply = (value) => write({ id, result: value });
  if (result || error) {
    record.approvals.push(result ?? error);
    save();
    return;
  }

  switch (method) {
    case "initialize":
      reply({ userAgent: "fake-codex/0.177.3", codexHome: "/tmp/fake-codex", platformFamily: "unix", platformOs: "linux" });
      break;
    case "initialized":
      break;
    case "account/read":
      reply({ account: mode === "api_key_account" ? { type: "apiKey" } : { type: "chatgpt", planType: "plus" } });
      break;
    case "thread/start": {
      const threadId = `fake-thread-${Date.now()}`;
      record.threadStarts.push({ threadId, ...params });
      save();
      reply({ thread: { id: threadId } });
      break;
    }
    case "thread/resume": {
      record.threadResumes.push(params);
      save();
      if (mode === "missing_rollout") write({ id, error: { code: -32600, message: `no rollout found for thread id ${params.threadId}` } });
      else if (mode === "active_writer") write({ id, error: { code: -32600, message: `thread ${params.threadId} already has an active writer` } });
      else reply({ thread: { id: params.threadId } });
      break;
    }
    case "thread/realtime/start": {
      const { threadId, transport, version } = params;
      record.realtimeStarts.push(params);
      save();
      if (transport?.type !== "webrtc" || version !== "v3" || !transport.sdp) {
        write({ id, error: { code: -32602, message: "Expected WebRTC v3" } });
        break;
      }
      reply({});
      event("started", threadId, { realtimeSessionId: `rt_${threadId}`, version });
      event("sdp", threadId, { sdp: "v=0\r\ns=fake-answer\r\n" });
      event("itemAdded", threadId, { item: { type: "input_audio_buffer.speech_started" } });
      say(threadId, "user", "Make a mounting bracket");
      say(threadId, "assistant", "Got it, building a bracket now.");
      if (!mode || mode === "dual" || mode === "work-fails") {
        write({ method: "turn/started", params: { threadId, turn: { id: "bracket", status: "inProgress" } } });
        event("itemAdded", threadId, { item: { type: "response.done" } });
      }
      if (mode === "work-fails") {
        write({ method: "turn/completed", params: { threadId, turn: { id: "bracket", status: "failed", error: { message: "Build service unavailable" } } } });
      }
      if (mode === "approval") {
        const config = record.threadStarts.at(-1)?.config.mcp_servers;
        const serverName = Object.keys(config).at(-1);
        write({ id: serverRequest++, method: "item/commandExecution/requestApproval", params: { threadId } });
        write({ id: serverRequest++, method: "mcpServer/elicitation/request", params: { threadId, mode: "form", serverName, _meta: { codex_approval_kind: "mcp_tool_call" } } });
        write({ id: serverRequest++, method: "mcpServer/elicitation/request", params: { threadId, mode: "form", serverName: "another_server", _meta: { codex_approval_kind: "mcp_tool_call" } } });
      }
      break;
    }
    case "thread/realtime/stop":
      record.stopped = true;
      save();
      reply({});
      event("closed", params.threadId, { reason: "requested" });
      break;
    case "thread/unsubscribe":
      record.unsubscribed = true;
      save();
      reply({});
      break;
    default:
      if (id !== undefined) write({ id, error: { code: -32601, message: `Unknown method: ${method}` } });
  }
});
