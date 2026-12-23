import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { setTimeout as wait } from "node:timers/promises";
import { checkpoint, openWorkspace, watchWorkspace, workspaceDir } from "../../commands/draft";
import { persist, withDocument, withSession } from "../../document/session";
import { brand } from "../../shared/built";
import { onStop, perProcess } from "@platform/shared/process.ts";
import { acpConfig } from "../cad";
import type { AgentDoc } from "../document";
import {
  DEFAULT_PERMISSION_MODE,
  type PermissionMode,
  type TurnSettings,
  type VoiceEvent,
  type VoiceRole,
  type VoiceStartResponse,
  type VoiceStatus,
} from "@platform/agent/protocol.ts";
import { turnPending } from "@platform/agent/turn/admit.ts";
import { runningTurn } from "@platform/agent/turn/bookkeeping.ts";
import { conversationBuilder } from "@platform/agent/turn/conversations.ts";
import { startRun } from "@platform/agent/turn/run.ts";
import { AGENTS, envJsonObject } from "@platform/agent/acp/agents.ts";
import { ACP_HEADER, bindTurn, dropSecret, holdSecret } from "@platform/agent/acp/binding.ts";
import { plainEntry } from "@platform/agent/connect.ts";
import { acpModelId, agentChildEnv, releaseCodexSession, restartIdleCodex } from "@platform/agent/acp/session.ts";

const START_MS = 20_000;
const RPC_MS = 15_000;
const STOP_RPC_MS = 2_000;
const IDLE_VOICE_MS = 10 * 60_000;
const IDLE_SWEEP_MS = 60_000;
const DISCONNECT_GRACE_MS = 5_000;
const FIRST_STREAM_MS = 15_000;
const MAX_PENDING_EVENTS = 256;

const VOICE_PROMPT = [
  "The user is looking at an open 3D model in a parametric CAD editor.",
  "When the user asks to make an object, they mean build its 3D CAD model here. For example, 'Can you make a screw?' means build a screw in the open part.",
  "Immediately hand requests to make, change, or inspect a part to Codex. Use reasonable defaults for a straightforward build. Ask only when a missing detail prevents progress.",
  "Tell the user briefly when work starts, and report the result after Codex finishes.",
].join(" ");

const VOICE_WORK_INSTRUCTIONS =
  "For a spoken request to make or change a part, act on it in the open CAD document. For simple requests, use reasonable defaults and build an initial version promptly. Look up the specific API or use a known modeling approach, then edit the workspace and call build_project. Report what actually built, or what prevented the build, in a short reply suitable for speech.";

/** User-facing voice failure with an HTTP status code for conversation routes. */
export class VoiceError extends Error {
  readonly status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.name = "VoiceError";
    this.status = status;
  }
}

export interface StartVoiceOptions extends TurnSettings {
  sdp: string;
  /** Override disconnect grace period (ms); tests set this short. */
  disconnectGraceMs?: number;
}

interface PendingRpc {
  resolve: (result: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface RpcClient {
  request: (method: string, params?: unknown, timeoutMs?: number) => Promise<unknown>;
  notify: (method: string, params?: unknown) => void;
  closeAll: (err: Error) => void;
}

interface Subscriber {
  push: (event: VoiceEvent) => void;
  close: () => void;
}

interface LiveVoiceSession {
  id: string;
  doc: AgentDoc;
  threadId: string;
  version?: string;
  status: VoiceStatus;
  child: ChildProcess;
  rpc: RpcClient;
  secret: string;
  stopRun: AbortController;
  disposeRun: () => void;
  stopWatch: () => void;
  unStop: () => void;
  listeners: Set<Subscriber>;
  /** Events emitted before the first SSE stream attaches, replayed once on connect. */
  preAttachQueue: VoiceEvent[];
  everSubscribed: boolean;
  disconnectTimer?: ReturnType<typeof setTimeout>;
  disconnectGraceMs: number;
  lastActive: number;
  working: boolean;
  workError?: string;
  closing: boolean;
  closed: Promise<void>;
  markClosed: () => void;
  usedItemTranscript: boolean;
  itemRoles: Map<string, VoiceRole>;
}

const activeSessions = perProcess("codexRealtimeSessions", () => new Map<string, LiveVoiceSession>());
const startingDocs = perProcess("codexRealtimeStarting", () => new Set<string>());

export const voiceInUse = (id: string) => startingDocs.has(id) || activeSessions.has(id);

// Reap idle voice sessions so forgotten tabs never keep a live audio session or child process open indefinitely.
perProcess("codexRealtimeIdleSweep", () => {
  const timer = setInterval(() => {
    const cutoff = Date.now() - IDLE_VOICE_MS;
    for (const [docId, session] of [...activeSessions]) {
      if (!session.working && session.lastActive < cutoff) void stopCodexVoice(docId, "idle timeout");
    }
  }, IDLE_SWEEP_MS);
  timer.unref();
  onStop(() => clearInterval(timer));
  return timer;
});

function spawnSpec(bin: string): { command: string; args: string[] } {
  const appArgs = ["app-server", "--stdio"];
  return /\.(js|mjs|cjs)$/i.test(bin) ? { command: process.execPath, args: [bin, ...appArgs] } : { command: bin, args: appArgs };
}

function normalizeRole(raw: unknown): VoiceRole {
  return raw === "user" ? "user" : "assistant";
}

/** Rewrite raw Codex realtime errors into direct user-actionable messages. */
function friendlyCodexVoiceError(raw: string): string {
  const clean = raw.trim();
  if (/not (logged|signed) in|auth(entication)? required|unauthorized|requires api key auth/i.test(clean)) {
    return "Sign in to Codex with your ChatGPT account to start live voice.";
  }
  if (/already has an active writer/i.test(clean)) {
    return "Codex is still using this conversation. Wait for its other work to finish, then start voice again.";
  }
  if (/quicksilver|realtime call.*404|unknown variant.*webrtc|unknown method.*thread\/realtime/i.test(clean)) {
    return "This Codex installation could not start subscription voice. Update Codex and try again.";
  }
  return clean.split("\n")[0]?.slice(0, 400) || "Codex realtime voice encountered an error.";
}

/** Decide how to answer Codex server approval requests during a voice session. */
function approvalResponse(method: string, params: Record<string, unknown>, permissionMode: PermissionMode, serverName?: string): unknown {
  // Escalations are outside the workspace sandbox. Voice has no approval card for them.
  const allow = permissionMode === "full-access";
  switch (method) {
    case "item/commandExecution/requestApproval":
    case "item/fileChange/requestApproval":
      return { decision: allow ? "accept" : "decline" };
    case "applyPatchApproval":
    case "execCommandApproval":
      return { decision: allow ? "approved" : "denied" };
    case "item/permissions/requestApproval":
      return { permissions: {}, scope: "turn", strictAutoReview: false };
    case "mcpServer/elicitation/request": {
      const meta = params._meta as { codex_approval_kind?: unknown } | null | undefined;
      const appTool = !!serverName && params.serverName === serverName && params.mode === "form" && meta?.codex_approval_kind === "mcp_tool_call";
      return { action: appTool ? "accept" : "cancel", content: null, _meta: null };
    }
    case "item/tool/requestUserInput":
      return { answers: {} };
    default:
      return undefined;
  }
}

/** Line-delimited JSON-RPC 2.0 client over `codex app-server --stdio`. */
function createRpcClient(
  child: ChildProcess,
  onNotification: (method: string, params: Record<string, unknown>) => void,
  onServerRequest: (method: string, params: Record<string, unknown>) => unknown,
): RpcClient {
  let nextId = 1;
  const pending = new Map<number, PendingRpc>();
  let buffer = "";

  const writeLine = (payload: unknown) => {
    if (!child.stdin || child.stdin.destroyed || !child.stdin.writable) return;
    child.stdin.write(`${JSON.stringify(payload)}\n`);
  };

  const handleLine = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return;
    }
    const hasId = msg.id !== undefined && msg.id !== null;
    if (hasId && ("result" in msg || "error" in msg)) {
      const entry = pending.get(Number(msg.id));
      if (!entry) return;
      pending.delete(Number(msg.id));
      clearTimeout(entry.timer);
      if ("error" in msg && msg.error) {
        const err = msg.error as { message?: unknown; code?: unknown };
        entry.reject(new Error(typeof err.message === "string" ? err.message : JSON.stringify(msg.error)));
      } else {
        entry.resolve(msg.result);
      }
      return;
    }
    if (hasId && typeof msg.method === "string") {
      const params = msg.params && typeof msg.params === "object" ? (msg.params as Record<string, unknown>) : {};
      const result = onServerRequest(msg.method, params);
      if (result !== undefined) {
        writeLine({ jsonrpc: "2.0", id: msg.id, result });
      } else {
        writeLine({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `Unsupported server request: ${msg.method}` } });
      }
      return;
    }
    if (typeof msg.method === "string") {
      const params = msg.params && typeof msg.params === "object" ? (msg.params as Record<string, unknown>) : {};
      onNotification(msg.method, params);
    }
  };

  child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
    buffer += chunk;
    let nl = buffer.indexOf("\n");
    while (nl >= 0) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      handleLine(line);
      nl = buffer.indexOf("\n");
    }
  });

  const closeAll = (err: Error) => {
    for (const [id, entry] of [...pending]) {
      pending.delete(id);
      clearTimeout(entry.timer);
      entry.reject(err);
    }
  };

  return {
    request(method, params, timeoutMs = RPC_MS) {
      return new Promise((resolve, reject) => {
        if (!child.stdin || child.stdin.destroyed || !child.stdin.writable) {
          reject(new Error(`Codex voice process is closed (${method}).`));
          return;
        }
        const id = nextId++;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`Codex did not answer ${method} within ${Math.round(timeoutMs / 1000)} s.`));
        }, timeoutMs);
        pending.set(id, { resolve, reject, timer });
        writeLine({ jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) });
      });
    },
    notify(method, params) {
      writeLine({ jsonrpc: "2.0", method, ...(params !== undefined ? { params } : {}) });
    },
    closeAll,
  };
}

function emitEvent(session: LiveVoiceSession, event: VoiceEvent): void {
  session.lastActive = Date.now();
  if (event.type === "status") session.status = event.status;
  if (session.listeners.size > 0) {
    for (const sub of [...session.listeners]) sub.push(event);
    return;
  }
  if (!session.everSubscribed) {
    if (session.preAttachQueue.length >= MAX_PENDING_EVENTS) {
      session.preAttachQueue.shift();
    }
    session.preAttachQueue.push(event);
  }
}

function canFallbackToNewThread(message: string): boolean {
  return /no rollout found|thread .* not found|unknown thread/i.test(message);
}

/** Start a full-duplex Codex realtime voice session scoped to `doc`. */
export async function startCodexVoice(doc: AgentDoc, opts: StartVoiceOptions): Promise<VoiceStartResponse> {
  const agent = AGENTS.find((a) => a.id === "codex");
  if (!agent?.realtimeVoice) throw new VoiceError("Realtime voice is not available.", 400);
  const bin = agent.find();
  if (!bin) throw new VoiceError("Codex is not installed on this machine.", 503);
  if (runningTurn(doc) || turnPending(doc.id)) {
    throw new VoiceError("A turn is already running on this document. Wait for it to finish or stop it before starting voice mode.", 409);
  }
  if (voiceInUse(doc.id)) {
    throw new VoiceError("A voice session is already active on this document.", 409);
  }
  const builder = conversationBuilder(doc);
  if (builder && builder !== "codex") {
    throw new VoiceError("This conversation is on another coding agent. Start a new conversation to use voice mode.", 409);
  }
  startingDocs.add(doc.id);
  let sessionRef: LiveVoiceSession | undefined;
  let tearDownBeforeRegister = async () => {};

  try {
    const permissionMode = opts.permissionMode ?? doc.permissionMode ?? DEFAULT_PERMISSION_MODE;
    const voiceId = randomUUID();
    const server = acpConfig.server();
    const serverName = doc.acp?.server ?? agent.serverName?.(plainEntry(agent.id)) ?? server.name;

    const workspace = await withDocument(doc, () => openWorkspace(doc)).catch(() => {
      const dir = workspaceDir(doc.id);
      mkdirSync(dir, { recursive: true });
      return dir;
    });

    if (doc.acp?.agent === "codex" && doc.acp.session) {
      await releaseCodexSession(doc.acp.session);
    }

    const secret = randomBytes(24).toString("hex");
    const stopRun = new AbortController();
    const run = startRun(stopRun.signal);
    let stopWatch = () => {};
    let unStop = () => {};
    let stopChild = async () => {};

    holdSecret(secret, doc.id, agent.toolMeta);
    tearDownBeforeRegister = async () => {
      bindTurn(secret, undefined);
      stopRun.abort();
      try {
        await stopChild();
      } finally {
        stopWatch();
        dropSecret(secret);
        run.dispose();
        unStop();
      }
    };
    bindTurn(secret, { turn: voiceId, run, ...(opts.page ? { page: opts.page } : {}) });
    stopWatch = watchWorkspace(doc, { turn: voiceId, ahead: true });

    const spec = spawnSpec(bin);
    const env = await agentChildEnv(process.env);
    delete env.OPENAI_API_KEY;
    delete env.CODEX_API_KEY;
    delete env.OPENAI_REALTIME_API_KEY;
    const child = spawn(spec.command, spec.args, {
      cwd: workspace,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    stopChild = () => closeVoiceProcess(child);
    child.stdin?.on("error", () => undefined);
    let stderr = "";
    child.stderr?.on("data", (d: Buffer) => {
      stderr = `${stderr}${d}`.slice(-4000);
    });

    let markClosed!: () => void;
    const closed = new Promise<void>((resolve) => {
      markClosed = resolve;
    });

    let settleStart!: (sdp: string) => void;
    let rejectStart!: (err: VoiceError) => void;
    let startupSettled = false;
    const startupReady = new Promise<string>((resolve, reject) => {
      settleStart = (res) => {
        if (startupSettled) return;
        startupSettled = true;
        resolve(res);
      };
      rejectStart = (err) => {
        if (startupSettled) return;
        startupSettled = true;
        reject(err);
      };
    });

    // The process can exit before the first RPC settles.
    void startupReady.catch(() => undefined);

    const onNotification = (method: string, params: Record<string, unknown>) => {
      const session = sessionRef;
      if (session) session.lastActive = Date.now();
      switch (method) {
        case "thread/realtime/started": {
          const version = typeof params.version === "string" ? params.version : undefined;
          if (session) {
            session.version = version;
            emitEvent(session, { type: "status", status: "listening", sessionId: session.id, threadId: session.threadId, ...(version ? { version } : {}) });
          }
          return;
        }
        case "thread/realtime/sdp": {
          if (typeof params.sdp === "string" && params.sdp) settleStart(params.sdp);
          return;
        }
        case "thread/realtime/error": {
          const message = friendlyCodexVoiceError(typeof params.message === "string" ? params.message : "Codex realtime voice failed.");
          if (!startupSettled) {
            rejectStart(new VoiceError(message, 503));
            return;
          }
          if (session) emitEvent(session, { type: "error", message });
          return;
        }
        case "thread/realtime/closed": {
          const reason = typeof params.reason === "string" ? params.reason : undefined;
          if (!startupSettled) {
            rejectStart(new VoiceError(reason ? `Codex voice session closed: ${reason}` : "Codex voice session closed before starting.", 503));
          }
          if (session && !session.closing) void cleanupSession(session, reason ?? "closed");
          return;
        }
        case "thread/realtime/transcript/delta": {
          if (!session || session.usedItemTranscript) return;
          const delta = typeof params.delta === "string" ? params.delta : "";
          if (!delta) return;
          emitEvent(session, { type: "transcript-delta", role: normalizeRole(params.role), delta });
          return;
        }
        case "thread/realtime/transcript/done": {
          if (!session || session.usedItemTranscript) return;
          const text = typeof params.text === "string" ? params.text : "";
          if (!text) return;
          emitEvent(session, { type: "transcript-done", role: normalizeRole(params.role), text });
          return;
        }
        case "thread/realtime/item/started": {
          if (!session) return;
          const item = params.item && typeof params.item === "object" ? (params.item as Record<string, unknown>) : null;
          if (!item || typeof item.id !== "string") return;
          if (item.type === "transcriptSegment") {
            session.usedItemTranscript = true;
            session.itemRoles.set(item.id, normalizeRole(item.role));
          } else if (item.type === "frame") {
            const channels = item.channels as { voice_transcript?: { role?: unknown } } | undefined;
            if (channels?.voice_transcript) {
              session.usedItemTranscript = true;
              session.itemRoles.set(item.id, normalizeRole(channels.voice_transcript.role));
            }
          }
          return;
        }
        case "thread/realtime/item/transcript/delta": {
          if (!session) return;
          const itemId = typeof params.itemId === "string" ? params.itemId : undefined;
          const delta = typeof params.delta === "string" ? params.delta : "";
          if (!itemId || !delta) return;
          session.usedItemTranscript = true;
          const role = session.itemRoles.get(itemId) ?? "assistant";
          emitEvent(session, { type: "transcript-delta", role, delta, itemId });
          return;
        }
        case "thread/realtime/item/completed": {
          if (!session) return;
          const item = params.item && typeof params.item === "object" ? (params.item as Record<string, unknown>) : null;
          if (!item || typeof item.id !== "string") return;
          session.itemRoles.delete(item.id);
          if (item.type === "transcriptSegment" && typeof item.text === "string" && item.text) {
            session.usedItemTranscript = true;
            emitEvent(session, { type: "transcript-done", role: normalizeRole(item.role), text: item.text, itemId: item.id });
          } else if (item.type === "frame") {
            const vt = (item.channels as { voice_transcript?: { role?: unknown; text?: unknown } } | undefined)?.voice_transcript;
            if (vt && typeof vt.text === "string" && vt.text) {
              session.usedItemTranscript = true;
              emitEvent(session, { type: "transcript-done", role: normalizeRole(vt.role), text: vt.text, itemId: item.id });
            }
          }
          return;
        }
        case "thread/realtime/itemAdded": {
          if (!session) return;
          const item = params.item && typeof params.item === "object" ? (params.item as Record<string, unknown>) : null;
          const type = typeof item?.type === "string" ? item.type : "";
          if (type === "input_audio_buffer.speech_started" || type === "response.cancelled") {
            const itemId = typeof item?.item_id === "string" ? item.item_id : undefined;
            emitEvent(session, { type: "barge-in", ...(itemId ? { itemId } : {}) });
            if (session.status !== "listening") emitEvent(session, { type: "status", status: "listening" });
          } else if (type === "response.created") {
            if (session.status !== "thinking") emitEvent(session, { type: "status", status: "thinking" });
          } else if (type === "response.done") {
            if (session.status !== "listening") emitEvent(session, { type: "status", status: "listening" });
          }
          return;
        }
        case "turn/started":
        case "turn/completed": {
          if (!session || session.closing || params.threadId !== session.threadId) return;
          const turn = params.turn as { status?: unknown; error?: { message?: unknown } | null } | undefined;
          session.working = method === "turn/started";
          session.workError = turn?.status === "failed"
            ? typeof turn.error?.message === "string" ? turn.error.message : "Codex could not finish the request."
            : undefined;
          emitEvent(session, { type: "work", active: session.working, ...(session.workError ? { error: session.workError } : {}) });
          return;
        }
        default:
          return;
      }
    };

    const rpc = createRpcClient(child, onNotification, (method, params) => {
      if (sessionRef) sessionRef.lastActive = Date.now();
      return approvalResponse(method, params, sessionRef?.closing ? "ask" : permissionMode, sessionRef?.closing ? undefined : serverName);
    });

    unStop = onStop(() => {
      if (sessionRef) void cleanupSession(sessionRef, "server shutting down");
      else child.kill();
    });

    const handleExit = (why: string) => {
      unStop();
      rpc.closeAll(new Error(why));
      const detail = stderr.trim().split("\n").at(-1);
      const message = detail ? `${why}: ${detail}` : why;
      if (!startupSettled) rejectStart(new VoiceError(friendlyCodexVoiceError(message), 503));
      if (sessionRef && !sessionRef.closing) {
        emitEvent(sessionRef, { type: "error", message: friendlyCodexVoiceError(message) });
        void cleanupSession(sessionRef, why);
      }
    };

    child.once("error", (err) => handleExit(`Codex could not be started: ${err.message}`));
    child.once("exit", (code, signal) => handleExit(`Codex voice stopped (${signal ?? `exit ${code}`}).`));

    let threadId = "";
    await rpc.request("initialize", { clientInfo: { name: brand().id, version: "1.0.0" }, capabilities: { experimentalApi: true } }, START_MS);
    rpc.notify("initialized");
    const account = await rpc.request("account/read", { refreshToken: false }) as { account?: { type?: string } };
    if (account.account?.type !== "chatgpt") {
      throw new VoiceError("Sign in to Codex with your ChatGPT account to start live voice.", 503);
    }

    const prevConfig = envJsonObject("CODEX_CONFIG");
    const effort = opts.effort ?? doc.effort;
    const prevMcp = prevConfig.mcp_servers && typeof prevConfig.mcp_servers === "object" && !Array.isArray(prevConfig.mcp_servers) ? (prevConfig.mcp_servers as Record<string, unknown>) : {};
    const threadConfig: Record<string, unknown> = {
      ...prevConfig,
      ...(effort ? { model_reasoning_effort: effort } : {}),
      mcp_servers: {
        ...prevMcp,
        [serverName]: {
          url: server.url,
          http_headers: { [ACP_HEADER]: secret },
        },
      },
    };
    const opening = acpConfig.opening(doc.id, serverName);
    const developerInstructions = [opening, acpConfig.guide()].filter(Boolean).join("\n\n");
    const approvalPolicy = permissionMode === "full-access" ? "never" : "on-request";
    const sandbox = permissionMode === "full-access" ? "danger-full-access" : "workspace-write";
    const parsedModel = acpModelId(opts.model ?? doc.model);
    const model = parsedModel?.agent === "codex" ? parsedModel.model : undefined;
    const commonThreadParams = {
      cwd: workspace,
      approvalPolicy,
      sandbox,
      developerInstructions,
      modelProvider: "openai",
      config: threadConfig,
      ...(model ? { model } : {}),
    };

    const previousThread = doc.acp?.agent === "codex" ? doc.acp.session : undefined;
    if (previousThread) {
      const resume = async () => {
        const resumed = await rpc.request("thread/resume", { threadId: previousThread, excludeTurns: true, ...commonThreadParams }, START_MS) as { thread?: { id?: string } };
        return resumed.thread?.id ?? previousThread;
      };
      try {
        threadId = await resume().catch(async (error: unknown) => {
          if (!/already has an active writer/i.test(String(error)) || !await restartIdleCodex()) throw error;
          // The app-server child releases the writer after the ACP parent has exited.
          for (const delay of [100, 250, 500, 1000, 2000]) {
            await wait(delay);
            try {
              return await resume();
            } catch (retryError) {
              if (!/already has an active writer/i.test(String(retryError))) throw retryError;
            }
          }
          throw error;
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (!canFallbackToNewThread(message)) throw new VoiceError(friendlyCodexVoiceError(message), 503);
      }
    }

    if (!threadId) {
      const started = (await rpc.request("thread/start", commonThreadParams, START_MS)) as { thread?: { id?: string } };
      threadId = started?.thread?.id ?? "";
      if (!threadId) throw new VoiceError("Codex did not return a thread id for voice mode.", 503);
    }

    const session: LiveVoiceSession = {
      id: voiceId,
      doc,
      threadId,
      status: "connecting",
      child,
      rpc,
      secret,
      stopRun,
      disposeRun: () => run.dispose(),
      stopWatch,
      unStop,
      listeners: new Set(),
      preAttachQueue: [],
      everSubscribed: false,
      disconnectGraceMs: opts.disconnectGraceMs ?? DISCONNECT_GRACE_MS,
      lastActive: Date.now(),
      working: false,
      closing: false,
      closed,
      markClosed,
      usedItemTranscript: false,
      itemRoles: new Map(),
    };
    sessionRef = session;
    activeSessions.set(doc.id, session);

    await rpc.request(
      "thread/realtime/start",
      {
        threadId,
        outputModality: "audio",
        transport: { type: "webrtc", sdp: opts.sdp },
        version: "v3",
        initialItems: [{ role: "developer", text: VOICE_PROMPT }],
        realtimeStartInstructions: VOICE_WORK_INSTRUCTIONS,
      },
      START_MS,
    );

    const answer = await Promise.race([
      startupReady,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new VoiceError(`Codex voice did not become ready within ${START_MS / 1000} s.`, 503)), START_MS).unref(),
      ),
    ]);

    const picked = opts.model ?? doc.model;
    if (doc.acp?.agent !== "codex" || doc.acp.session !== threadId || doc.model !== picked || doc.effort !== effort) {
      const prior = doc.acp?.session;
      const lostAt = prior && prior !== threadId ? Date.now() : doc.acp?.lostAt;
      doc.acp = { agent: "codex", session: threadId, ...(serverName !== server.name ? { server: serverName } : {}), ...(lostAt ? { lostAt } : {}) };
      doc.model = picked;
      doc.effort = effort;
      await persist(doc);
    }

    reapDisconnected(session, opts.disconnectGraceMs ?? FIRST_STREAM_MS);
    return { ok: true, sessionId: voiceId, threadId, sdp: answer };
  } catch (err) {
    if (sessionRef) {
      await cleanupSession(sessionRef, "startup failed");
    } else {
      await tearDownBeforeRegister();
    }
    if (err instanceof VoiceError) throw err;
    throw new VoiceError(friendlyCodexVoiceError(err instanceof Error ? err.message : String(err)), 503);
  } finally {
    startingDocs.delete(doc.id);
  }
}

/** Let app-server flush on EOF, then wait for exit before releasing the workspace and MCP binding. */
async function closeVoiceProcess(child: ChildProcess): Promise<void> {
  child.stdin?.end();
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolve) => {
    const term = setTimeout(() => child.kill("SIGTERM"), 300);
    const kill = setTimeout(() => child.kill("SIGKILL"), 1500);
    term.unref();
    kill.unref();
    child.once("exit", () => {
      clearTimeout(term);
      clearTimeout(kill);
      resolve();
    });
  });
}

async function cleanupSession(session: LiveVoiceSession, reason?: string): Promise<void> {
  if (session.closing) return session.closed;
  session.closing = true;
  clearTimeout(session.disconnectTimer);
  session.disconnectTimer = undefined;
  // Keep the secret registered, but unbound, until the child can no longer send MCP calls.
  bindTurn(session.secret, undefined);
  session.stopRun.abort();
  try {
    await session.rpc.request("thread/realtime/stop", { threadId: session.threadId }, STOP_RPC_MS).catch(() => undefined);
    await session.rpc.request("thread/unsubscribe", { threadId: session.threadId }, 1_000).catch(() => undefined);
    session.rpc.closeAll(new Error(reason ?? "voice session closed"));
    await closeVoiceProcess(session.child);
    session.stopWatch();
    if (existsSync(workspaceDir(session.doc.id))) {
      await withSession(session.doc, () => withDocument(session.doc, () => checkpoint(session.doc)), session.id).catch(() => undefined);
    }
  } finally {
    dropSecret(session.secret);
    session.disposeRun();
    session.unStop();

    const closedEvent: VoiceEvent = { type: "closed", ...(reason ? { reason } : {}) };
    for (const sub of [...session.listeners]) {
      sub.push(closedEvent);
      sub.close();
    }
    session.listeners.clear();
    session.preAttachQueue.length = 0;
    if (activeSessions.get(session.doc.id) === session) activeSessions.delete(session.doc.id);
    session.markClosed();
  }
}

function reapDisconnected(session: LiveVoiceSession, delay: number) {
  if (session.closing || session.listeners.size || session.disconnectTimer) return;
  session.disconnectTimer = setTimeout(() => {
    session.disconnectTimer = undefined;
    if (!session.listeners.size) void cleanupSession(session, "disconnected");
  }, delay);
  session.disconnectTimer.unref();
}

/** Attach an SSE `ReadableStream<VoiceEvent>` to the active voice session of `docId`. */
export function openCodexVoiceStream(docId: string, requestedSessionId?: string, signal?: AbortSignal): ReadableStream<VoiceEvent> | null {
  const session = activeSessions.get(docId);
  if (!session || session.closing) return null;
  if (requestedSessionId && session.id !== requestedSessionId) return null;

  if (session.disconnectTimer) {
    clearTimeout(session.disconnectTimer);
    session.disconnectTimer = undefined;
  }

  let subscriber: Subscriber | undefined;
  let detached = false;

  const detach = () => {
    if (detached) return;
    detached = true;
    signal?.removeEventListener("abort", detach);
    if (subscriber) session.listeners.delete(subscriber);
    reapDisconnected(session, session.disconnectGraceMs);
  };

  return new ReadableStream<VoiceEvent>({
    start(controller) {
      let closedStream = false;
      subscriber = {
        push(event) {
          if (closedStream) return;
          try {
            controller.enqueue(event);
          } catch {
            closedStream = true;
            detach();
          }
        },
        close() {
          if (closedStream) return;
          closedStream = true;
          try {
            controller.close();
          } catch {
            // Already closed.
          }
        },
      };
      session.listeners.add(subscriber);
      session.everSubscribed = true;

      subscriber.push({
        type: "status",
        status: session.status,
        sessionId: session.id,
        threadId: session.threadId,
        ...(session.version ? { version: session.version } : {}),
      });

      if (session.preAttachQueue.length > 0) {
        const queued = session.preAttachQueue.splice(0);
        for (const ev of queued) {
          if (ev.type === "work" || ev.type === "status" && ev.status === session.status) continue;
          subscriber.push(ev);
        }
      }
      subscriber.push({ type: "work", active: session.working, ...(session.workError ? { error: session.workError } : {}) });

      if (signal?.aborted) detach();
      else signal?.addEventListener("abort", detach, { once: true });
    },
    cancel() {
      detach();
    },
  });
}

/** Stop the active voice session on `docId`, returning whether one was running. */
export async function stopCodexVoice(docId: string, reason = "stopped", requestedSessionId?: string): Promise<boolean> {
  const session = activeSessions.get(docId);
  if (!session) return false;
  if (requestedSessionId && session.id !== requestedSessionId) return false;
  await cleanupSession(session, reason);
  return true;
}
