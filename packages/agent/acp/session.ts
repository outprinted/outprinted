import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";
import { atomicWrite } from "@platform/shared/files.ts";
import { memo, onStop, perProcess } from "@platform/shared/process.ts";
import { plainEntry } from "../connect";
import { type Blobs, keepMediaNow } from "../media";
import { agentModelName } from "../models/effort";
import {
  type AcpState,
  type AgentInfo,
  DEFAULT_PERMISSION_MODE,
  type Effort,
  mediaLink,
  type PermissionDecision,
  type PermissionMode,
  type PermissionRequest,
  type PermissionResolution,
  type QuestionField,
  type QuestionOutcome,
  type QuestionRequest,
  type QuestionSettled,
  type TurnRecord,
  type UIMessage,
} from "../protocol";
import { turnRunsOn } from "../turn/bookkeeping";
import { AcpUnavailable, AGENTS, type AcpAgent, NotSignedIn, OF_A_SESSION, onAgentConfigChanged } from "./agents";
import { ACP_HEADER, dropSecret, holdSecret } from "./binding";
import { type Keep, ofServer, stamped, Transcript } from "./history";
import { answersTo, questionFields, wordsWithPick } from "./questions";
import { RELAY_HEADERS, RELAY_URL, relayFile } from "./relay";

/**
 * The coding agents' processes and their sessions with documents over the
 * Agent Client Protocol. Each session runs directly in the document's
 * workspace folder (the app's `open`), with the user's real home
 * directory, config, MCP servers, skills, rules, and full native tools,
 * alongside the document's MCP server bound via a per-session secret header.
 */

export interface AcpServer {
  name: string;
  url: string;
  headers?: Array<{ name: string; value: string }>;
}

/** What the app tells every coding agent: the opening of a document's conversation, naming the server its session has, and the guide. */
type Told = { opening: (doc: string, server: string) => string; guide: () => string };

/** A document as its sessions read it: its id, and the session its conversation keeps, which a session opened for it sets. */
export interface SessionDoc {
  readonly id: string;
  acp?: AcpState;
}

/** What the app gives its coding agents as it starts (`keepAgentsIn`). */
export interface AgentsKept {
  /** The folder the agents' own files are kept in: the models each offers, its windows (limits.ts), and the folders each runs in. */
  readonly dir: string;
  readonly told: Told;
  readonly blobs: Blobs;
  /** A document's folder made ready for its session, which works in it: as the session opens, and as each turn takes it up. */
  open(doc: SessionDoc): Promise<string>;
  /** What of the server's environment the agents are not given: the app's secrets. */
  readonly hidden: readonly string[];
  /** What the app adds to the environment it gives the agents (`hidden` taken out), for the commands they run: its own Python first, say. */
  environment?(base: NodeJS.ProcessEnv): Promise<Record<string, string>>;
}

/** Until the app keeps them: the system's scratch folder, nothing told, and no document's session. */
const homes = perProcess(
  "acpHomes",
  (): Partial<AgentsKept> & Pick<AgentsKept, "told" | "open"> => ({
    told: { opening: () => "", guide: () => "" },
    open: () => Promise.reject(new Error("no app keeps the coding agents yet (keepAgentsIn)")),
  }),
);

export const agentsDir = () => homes.dir ?? "";

export function keepAgentsIn(kept: AgentsKept): void {
  Object.assign(homes, kept);
}

/** Scratch folder for agent process cwd and non-document sessions (model listing, auth checks). */
function scratchDir(agentId?: string): string {
  const base = homes.dir || join(tmpdir(), "acp-agents");
  const dir = agentId ? join(base, agentId) : base;
  mkdirSync(dir, { recursive: true });
  return dir;
}

const keeper =
  (doc: string): Keep =>
  (dataUrl) =>
    homes.blobs ? keepMediaNow(homes.blobs, doc, dataUrl) : null;

const transcriptOf = (a: AgentProcess, doc: string, server: string, cwd: string) => new Transcript(server, keeper(doc), a.agent.stopped, mediaLink(doc), cwd, scratchDir());

const START_MS = 30_000;
const LOAD_MS = 2 * START_MS;
const IDLE_SESSION_MS = 30 * 60_000;
const IDLE_SWEEP_MS = 5 * 60_000;

const READ_ONLY_KINDS = new Set<string>(["read", "search", "fetch", "think"]);
const AUTO_EDIT_KINDS = new Set<string>(["edit", "delete", "move"]);
const FILE_INPUT_KEYS = ["path", "Path", "file_path", "filePath", "TargetFile", "target_file", "target", "filename", "file", "old_path", "new_path", "source", "destination", "from", "to", "src", "dest", "files", "paths"] as const;

/** Build the environment for a spawned ACP agent: without what the app hides of its own (`hidden`) and what is of another agent's session (`OF_A_SESSION`), with what it adds for the agent's commands (`environment`), then the agent's own `extra`. */
export async function agentChildEnv(base: NodeJS.ProcessEnv, extra: Record<string, string> = {}): Promise<NodeJS.ProcessEnv> {
  const hidden = new Set(homes.hidden);
  const given = Object.fromEntries(Object.entries(base).filter(([key]) => !hidden.has(key) && !OF_A_SESSION.test(key)));
  return { ...given, ...(await homes.environment?.(given)), ...extra };
}

/** Resolve symlinks up to the deepest existing ancestor so non-existent targets still defeat symlink escapes. */
function realTargetPath(target: string): string {
  const tail: string[] = [];
  let cur = resolve(target);
  for (;;) {
    try {
      return join(realpathSync(cur), ...tail.reverse());
    } catch {
      const parent = dirname(cur);
      if (parent === cur) return resolve(target);
      tail.push(cur.slice(parent.length).replace(/^[/\\]+/, ""));
      cur = parent;
    }
  }
}

function collectTargetPaths(call: { locations?: Array<{ path: string }> | null; rawInput?: unknown }): string[] {
  const found: string[] = [];
  const push = (value: unknown) => {
    if (typeof value === "string" && value.trim()) found.push(value);
    else if (Array.isArray(value)) for (const item of value) if (typeof item === "string" && item.trim()) found.push(item);
  };
  for (const loc of call.locations ?? []) push(loc?.path);
  const raw = call.rawInput;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const o = raw as Record<string, unknown>;
    for (const key of FILE_INPUT_KEYS) push(o[key]);
  }
  return found;
}

/** Whether every file target of an edit/delete/move call is known and resolves strictly inside the session's workspace `ws`. */
function targetsInWorkspace(call: { locations?: Array<{ path: string }> | null; rawInput?: unknown }, ws: string): boolean {
  const targets = collectTargetPaths(call);
  if (!targets.length) return false;
  const realWs = realTargetPath(ws);
  for (const raw of targets) {
    if (raw.includes("\0")) return false;
    const candidate = isAbsolute(raw) ? resolve(raw) : resolve(realWs, raw);
    const resolved = realTargetPath(candidate);
    const rel = relative(realWs, resolved);
    if (!rel || rel === "." || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return false;
  }
  return true;
}

/** Decide whether a tool permission request may be auto-approved without prompting the user. */
function autoPermission(
  session: { cwd: string; server: string; mode: PermissionMode; allowedKinds: ReadonlySet<string> },
  call: { title?: string | null; name?: string | null; kind?: string | null; locations?: Array<{ path: string }> | null; rawInput?: unknown; _meta?: unknown },
): "always" | "once" | undefined {
  const kind = call.kind ?? "other";
  // Always auto-approve calls to the app's own MCP server.
  if (ofServer(call, session.server)) return "always";
  // Full access auto-approves everything immediately.
  if (session.mode === "full-access") return "always";
  // Read-only kinds auto-approve in all modes.
  if (READ_ONLY_KINDS.has(kind)) return "once";
  // Kinds already approved for the session auto-approve immediately.
  if (session.allowedKinds.has(kind)) return "always";
  // Auto-edit mode auto-approves file edits/deletes/moves strictly inside this document's workspace.
  if (session.mode === "auto-edits" && AUTO_EDIT_KINDS.has(kind) && targetsInWorkspace(call, session.cwd)) return "once";
  return undefined;
}

export function acpModelId(model: string | undefined): { agent: string; model: string } | undefined {
  const m = model ? /^acp\/([^/]+)\/(.+)$/.exec(model) : null;
  return m ? { agent: m[1], model: m[2] } : undefined;
}

export interface AgentProcess {
  agent: AcpAgent;
  bin: string;
  conn: acp.ClientSideConnection;
  init: acp.InitializeResponse;
  sinks: Map<string, (u: acp.SessionUpdate) => void>;
  /** Running turn ids currently using this shared agent process. */
  activeTurns: Set<string>;
  /** Marked stale while other turns were running; stops once `activeTurns` drains. */
  retired?: boolean;
  exited: Promise<never>;
  said: () => string;
  stop: () => void;
}

/** What a turn streams of an agent waiting on the person: a permission it asks for or a question, and how each was settled. */
type AskEvent =
  | { type: "data-permission"; data: PermissionRequest }
  | { type: "data-permission-resolved"; data: PermissionResolution }
  | { type: "data-question"; data: QuestionRequest }
  | { type: "data-question-settled"; data: QuestionSettled };

export interface LiveSession {
  agent: string;
  doc: string;
  /** The document's folder it works in (the app's `open`). */
  cwd: string;
  process: AgentProcess;
  id: string;
  secret: string;
  server: string;
  mode: PermissionMode;
  allowedKinds: Set<string>;
  transcript: Transcript;
  config: SessionConfig;
  /** Last timestamp (ms) when this session was created, loaded, or used by a turn. */
  lastActive: number;
  /** Whether a prompt has already been sent and delivered in this session (tracks process-level opening delivery). */
  prompted: boolean;
  turn?: {
    signal: AbortSignal;
    onAsk: (event: AskEvent) => void;
  };
}

interface SessionConfig {
  model?: string;
  models: Array<{ value: string; name: string }>;
  effortId?: string;
  efforts: string[];
  mode?: string;
  /** The id of the config option that carries the session mode, where not ACP's own "mode". */
  modeId?: string;
  modes: string[];
}

/** Something an agent waits on the person for: a permission, or a question's answer to its fields. */
type Pending = { doc: string; sessionId: string } & (
  | { kind: "permission"; resolve: (decision: PermissionDecision | "cancelled") => void }
  | { kind: "question"; fields: QuestionField[]; resolve: (outcome: QuestionOutcome) => void }
);

const processes = perProcess("acpProcesses", () => new Map<string, Promise<AgentProcess>>());
const sessions = perProcess("acpSessions", () => new Map<string, LiveSession>());
const listingOnly = perProcess("acp-listing", () => new Set<Promise<AgentProcess>>());
const stale = perProcess("acp-stale", () => new Set<string>());
const pending = perProcess("acpPending", () => new Map<string, Pending>());

// Reap idle live sessions periodically so open documents do not hold one long-lived adapter session forever.
perProcess("acpIdleSweep", () => {
  const timer = setInterval(() => {
    const cutoff = Date.now() - IDLE_SESSION_MS;
    for (const [id, s] of [...sessions]) {
      if (!s.turn && s.lastActive < cutoff) dropSession(id);
    }
  }, IDLE_SWEEP_MS);
  timer.unref();
  onStop(() => clearInterval(timer));
  return timer;
});

function installed(): Array<{ agent: AcpAgent; bin: string }> {
  return AGENTS.flatMap((agent) => {
    const bin = agent.find();
    return bin ? [{ agent, bin }] : [];
  });
}

export const agentName = (id: string) => AGENTS.find((a) => a.id === id)?.name ?? id;

function within<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([p, new Promise<never>((_, no) => (timer = setTimeout(() => no(new AcpUnavailable(what)), ms)))]).finally(() => clearTimeout(timer));
}

function pickAllow(options: readonly acp.PermissionOption[], preferAlways: boolean): acp.PermissionOption | undefined {
  if (preferAlways) {
    return options.find((o) => o.kind === "allow_always") ?? options.find((o) => o.kind === "allow_once") ?? options.find((o) => o.kind.startsWith("allow"));
  }
  return options.find((o) => o.kind === "allow_once") ?? options.find((o) => o.kind.startsWith("allow"));
}

function pickReject(options: readonly acp.PermissionOption[]): acp.PermissionOption | undefined {
  return options.find((o) => o.kind === "reject_once") ?? options.find((o) => o.kind.startsWith("reject"));
}

function selected(option: acp.PermissionOption | undefined): acp.RequestPermissionResponse {
  return { outcome: option ? { outcome: "selected", optionId: option.optionId } : { outcome: "cancelled" } };
}

/** Resolve a pending interactive permission prompt for `docId`. Returns false if none matches. */
export function resolvePermission(docId: string, id: string, decision: PermissionDecision): boolean {
  const entry = pending.get(id);
  if (entry?.kind !== "permission" || entry.doc !== docId) return false;
  pending.delete(id);
  entry.resolve(decision);
  return true;
}

/** Answer, or skip, a question an agent of `docId` is waiting on: its answers held to its fields first (questions.ts). */
export function answerQuestion(docId: string, id: string, said: { answers: unknown } | { skipped: true }): { ok: true } | { missing: true } | { refused: string } {
  const entry = pending.get(id);
  if (entry?.kind !== "question" || entry.doc !== docId) return { missing: true };
  const outcome = "skipped" in said ? said : answersTo(entry.fields, said.answers);
  if ("refused" in outcome) return outcome;
  pending.delete(id);
  entry.resolve(outcome);
  return { ok: true };
}

const cancel = (entry: Pending) => (entry.kind === "permission" ? entry.resolve("cancelled") : entry.resolve({ cancelled: true }));

function cancelWhere(match: (entry: Pending) => boolean): void {
  for (const [id, entry] of [...pending]) {
    if (!match(entry)) continue;
    pending.delete(id);
    cancel(entry);
  }
}

/** Cancel everything a document's agent waits on the person for (e.g. when a turn stops or exits). */
export const cancelPending = (docId: string): void => cancelWhere((entry) => entry.doc === docId);

/** Wait for the person's answer to what `session`'s turn asks under `id`, cancelled when the turn stops or the agent exits. */
function waitForPerson<T>(session: LiveSession, turn: NonNullable<LiveSession["turn"]>, id: string, asked: (finish: (answer: T) => void) => Pending, cancelled: T): Promise<T> {
  return new Promise<T>((resolve) => {
    let done = false;
    const finish = (answer: T) => {
      if (done) return;
      done = true;
      pending.delete(id);
      turn.signal.removeEventListener("abort", onAbort);
      resolve(answer);
    };
    const onAbort = () => finish(cancelled);
    pending.set(id, asked(finish));
    turn.signal.addEventListener("abort", onAbort, { once: true });
    void session.process.exited.catch(() => finish(cancelled));
    if (turn.signal.aborted) finish(cancelled);
  });
}

/** A string or nothing, as ACP's optional fields come: absent or null. */
const given = (v: unknown) => (typeof v === "string" && v ? v : undefined);

/** Closest supported ACP session `mode` option for an agent and permission mode. */
export function pickSessionMode(agentId: string, mode: PermissionMode, available: readonly string[]): string | undefined {
  if (!available.length) return undefined;
  const firstOf = (candidates: readonly string[]) => candidates.find((c) => available.includes(c));
  switch (agentId) {
    case "claude":
      if (mode === "full-access") return firstOf(["bypassPermissions", "auto"]);
      if (mode === "auto-edits") return firstOf(["acceptEdits", "default"]);
      return firstOf(["default"]);
    case "codex":
      if (mode === "full-access") return firstOf(["agent-full-access"]);
      return firstOf(["agent", "default", "auto"]) ?? available.find((m) => !/full[-_]?access/i.test(m));
    case "agy":
      if (mode === "full-access") return firstOf(["bypassPermissions", "full-access", "auto", "accept-edits", "default"]);
      if (mode === "auto-edits") return firstOf(["accept-edits", "default"]);
      return firstOf(["default"]);
    case "opencode":
      return undefined;
    case "hermes":
      if (mode === "full-access") return firstOf(["session", "dont_ask", "bypassPermissions"]);
      if (mode === "auto-edits") return firstOf(["workspace_session", "accept_edits", "acceptEdits"]);
      return firstOf(["ask", "default"]);
    default:
      if (mode === "full-access") return firstOf(["bypassPermissions", "agent-full-access", "auto"]);
      if (mode === "auto-edits") return firstOf(["acceptEdits", "accept-edits", "default"]);
      return firstOf(["default"]);
  }
}

/** Apply `mode` to a live session, switching its ACP session `mode` option when supported. */
async function applyPermissionMode(a: AgentProcess, s: LiveSession, mode: PermissionMode): Promise<void> {
  s.mode = mode;
  const want = pickSessionMode(a.agent.id, mode, s.config.modes);
  if (!want || s.config.mode === want) return;
  try {
    const res = await a.conn.setSessionConfigOption({ sessionId: s.id, configId: s.config.modeId ?? "mode", value: want });
    s.config = res?.configOptions ? configOf(res.configOptions) : { ...s.config, mode: want };
  } catch (e) {
    if (!(e instanceof acp.RequestError)) throw e;
  }
}

export async function agentProcess(id: string): Promise<AgentProcess> {
  onAgentConfigChanged(onToolConfigChanged);
  const known = processes.get(id);
  if (known) {
    listingOnly.delete(known);
    const p = await known.catch(() => undefined);
    if (!p || !stale.has(id)) return known;
    if (p.activeTurns.size > 0) {
      // Do not kill active turns on other documents: retire this process once its turns drain and launch a fresh one now.
      p.retired = true;
      if (processes.get(id) === known) processes.delete(id);
    } else {
      p.stop();
      await p.exited.catch(() => undefined);
      if (processes.get(id) === known) processes.delete(id);
    }
  }
  stale.delete(id);
  const found = installed().find((x) => x.agent.id === id);
  if (!found) return Promise.reject(new AcpUnavailable(`${agentName(id)} is not installed on this machine.`));
  const { agent, bin } = found;
  const started = (async (): Promise<AgentProcess> => {
    const agentScratch = scratchDir(agent.id);
    if (agent.prepare) await agent.prepare(agentScratch);
    const { command, args, env } = agent.launch(bin, agentScratch, homes.told.guide());
    const child: ChildProcess = spawn(command, args, { cwd: agentScratch, env: await agentChildEnv(process.env, env), stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    let said = "";
    child.stderr?.on("data", (d: Buffer) => (said = `${said}${d}`.slice(-4000)));
    let gone: (why: AcpUnavailable) => void = () => {};
    const exited = new Promise<never>((_, no) => (gone = no));
    exited.catch(() => undefined);
    const forget = (why: AcpUnavailable) => {
      gone(why);
      if (processes.get(id) === started) processes.delete(id);
      for (const [key, s] of sessions)
        if (s.agent === id && s.process.exited === exited) {
          cancelWhere((entry) => entry.sessionId === s.id);
          sessions.delete(key);
          dropSecret(s.secret);
        }
    };
    const unStop = onStop(() => {
      child.stdin?.end();
      setTimeout(() => child.kill(), 1000).unref();
    });
    child.once("error", (e) => forget(new AcpUnavailable(`${agent.name} could not be started: ${e.message}`)));
    child.once("exit", (code, signal) => {
      unStop();
      forget(new AcpUnavailable(`${agent.name} stopped (${signal ?? `exit ${code}`}).`));
    });
    const sinks = new Map<string, (u: acp.SessionUpdate) => void>();
    const client: acp.Client = {
      async sessionUpdate(n) {
        sinks.get(n.sessionId)?.(n.update);
      },
      async requestPermission(p) {
        const session = sessions.get(p.sessionId);
        if (!session) return { outcome: { outcome: "cancelled" } };
        // Permissions arriving after Stop or between turns must be cancelled per ACP spec, never auto-approved.
        const turn = session.turn;
        if (!turn || turn.signal.aborted) return { outcome: { outcome: "cancelled" } };
        const startedCall = session.transcript.call(p.toolCall.toolCallId);
        const call = {
          ...startedCall,
          ...p.toolCall,
          title: p.toolCall.title || startedCall?.title,
          name: p.toolCall.name || startedCall?.name,
          kind: p.toolCall.kind ?? startedCall?.kind,
          locations: p.toolCall.locations ?? startedCall?.locations,
          rawInput: p.toolCall.rawInput !== undefined && p.toolCall.rawInput !== null ? p.toolCall.rawInput : startedCall?.rawInput,
          _meta: p.toolCall._meta ?? startedCall?._meta,
        };
        const kind = call.kind ?? "other";

        const auto = autoPermission(session, call);
        if (auto) return selected(pickAllow(p.options, auto === "always"));

        const permId = randomUUID();
        const title = p.toolCall.title || startedCall?.title || kind;
        const input = p.toolCall.rawInput !== undefined ? p.toolCall.rawInput : startedCall?.rawInput;
        turn.onAsk({
          type: "data-permission",
          data: { id: permId, toolCallId: p.toolCall.toolCallId, title, kind, ...(input !== undefined ? { input } : {}) },
        });

        const decision = await waitForPerson<PermissionDecision | "cancelled">(session, turn, permId, (resolve) => ({ kind: "permission", doc: session.doc, sessionId: session.id, resolve }), "cancelled");

        if (decision === "allow-session") session.allowedKinds.add(kind);
        if (session.turn === turn) turn.onAsk({ type: "data-permission-resolved", data: { id: permId, decision } });

        if (decision === "allow") return selected(pickAllow(p.options, false));
        if (decision === "allow-session") return selected(pickAllow(p.options, true));
        if (decision === "deny") return selected(pickReject(p.options));
        return { outcome: { outcome: "cancelled" } };
      },
      // A question the agent asks the person: shown as a card in the turn, its answer handed back (questions.ts).
      async createElicitation(p) {
        const session = sessions.get(given((p as { sessionId?: unknown }).sessionId) ?? "");
        const turn = session?.turn;
        const fields = p.mode === "form" ? questionFields((p as { requestedSchema?: unknown }).requestedSchema) : undefined;
        if (!session || !turn || turn.signal.aborted || !fields) return { action: "cancel" };
        const id = randomUUID();
        const toolCallId = given((p as { toolCallId?: unknown }).toolCallId);
        turn.onAsk({ type: "data-question", data: { id, message: p.message, fields, ...(toolCallId ? { toolCallId } : {}) } });
        const outcome = await waitForPerson<QuestionOutcome>(session, turn, id, (resolve) => ({ kind: "question", doc: session.doc, sessionId: session.id, fields, resolve }), { cancelled: true });
        if (session.turn === turn) turn.onAsk({ type: "data-question-settled", data: { id, ...outcome } });
        if ("answers" in outcome) return { action: "accept", content: session.process.agent.wordsReplacePick ? wordsWithPick(fields, outcome.answers) : outcome.answers };
        return { action: "skipped" in outcome ? "decline" : "cancel" };
      },
      async readTextFile() {
        throw new Error("this client reads no files for an agent");
      },
      async writeTextFile() {
        throw new Error("this client writes no files for an agent");
      },
    };
    const conn = new acp.ClientSideConnection(() => client, acp.ndJsonStream(Writable.toWeb(child.stdin!), Readable.toWeb(child.stdout!) as ReadableStream<Uint8Array>));
    void conn.closed.then(() => forget(new AcpUnavailable(`${agent.name} stopped.`)));
    // Form elicitation is how each agent asks the person a question (`createElicitation`); without it, opencode's question tool fails every call and Claude Code's adapter hides AskUserQuestion.
    const clientCapabilities = { fs: { readTextFile: false, writeTextFile: false }, terminal: false, elicitation: { form: {} } };
    const init = await within(Promise.race([conn.initialize({ protocolVersion: acp.PROTOCOL_VERSION, clientCapabilities }), exited]), START_MS, `${agent.name} did not start within ${START_MS / 1000} s.`).catch((e) => {
      child.kill();
      throw e;
    });
    if (agent.authenticate) await within(Promise.race([conn.authenticate({ methodId: agent.authenticate }), exited]), START_MS, "").catch(() => undefined);
    return { agent, bin, conn, init, sinks, activeTurns: new Set(), exited, said: () => said, stop: () => void child.kill() };
  })();
  started.catch(() => processes.delete(id));
  processes.set(id, started);
  return started;
}

/**
 * Check whether an agent is signed in using the user's real home: an agent
 * with an ACP `authenticate` method is asked to authenticate (Antigravity),
 * one without is read off the auth methods it names at `initialize` (Hermes
 * names a provider of its own only where its credentials resolve; a terminal
 * method is setup the person has yet to run).
 */
export async function signedInBy(agent: AcpAgent, bin: string): Promise<{ signedIn: boolean | null; account?: string }> {
  const agentScratch = scratchDir(agent.id);
  if (agent.prepare) await agent.prepare(agentScratch);
  const { command, args, env } = agent.launch(bin, agentScratch, homes.told.guide());
  const child = spawn(command, args, { cwd: agentScratch, env: await agentChildEnv(process.env, env), stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
  const exited = new Promise<never>((_, no) => {
    child.once("error", no);
    child.once("exit", (code) => no(new AcpUnavailable(`exit ${code}`)));
  });
  exited.catch(() => undefined);
  const conn = new acp.ClientSideConnection(
    () => ({ sessionUpdate: async () => {}, requestPermission: async () => ({ outcome: { outcome: "cancelled" } }) }),
    acp.ndJsonStream(Writable.toWeb(child.stdin!), Readable.toWeb(child.stdout!) as ReadableStream<Uint8Array>),
  );
  const answer = <T>(p: Promise<T>) => within(Promise.race([p, exited]), START_MS, "");
  try {
    const opened = await answer(conn.initialize({ protocolVersion: acp.PROTOCOL_VERSION, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } }));
    if (!agent.authenticate) {
      const methods = ((opened as { authMethods?: Array<{ type?: string }> } | undefined)?.authMethods ?? []);
      return { signedIn: methods.length ? methods.some((method) => !method.type) : null };
    }
    const said = await answer(conn.authenticate({ methodId: agent.authenticate }));
    const plan = (said?._meta as { antigravity?: { tier?: { name?: unknown } } } | undefined)?.antigravity?.tier?.name;
    return { signedIn: true, ...(typeof plan === "string" ? { account: plan } : {}) };
  } catch (e) {
    return { signedIn: typeof (e as { code?: unknown })?.code === "number" ? false : null };
  } finally {
    child.stdin?.end();
    child.kill();
  }
}

/** @public A command that ran agents ends them before it exits: their pipes would keep it running. */
export async function stopAgents(): Promise<void> {
  for (const p of [...processes.values()]) {
    const a = await p.catch(() => undefined);
    a?.stop();
    await a?.exited.catch(() => undefined);
  }
}

function configOf(options: acp.SessionConfigOption[] | null | undefined): SessionConfig {
  const select = (o: acp.SessionConfigOption | undefined) =>
    o?.type === "select" ? (o.options as Array<acp.SessionConfigSelectOption | acp.SessionConfigSelectGroup>).flatMap((x) => ("options" in x ? x.options : [x])).map((x) => ({ value: x.value, name: x.name })) : [];
  const model = options?.find((o) => o.id === "model");
  const effort = options?.find((o) => o.id !== "model" && (o.category === "thought_level" || /effort/i.test(o.id)));
  const mode = options?.find((o) => o.type === "select" && (o.category === "mode" || o.id === "mode"));
  const allModels = select(model);
  const nonDefaultModels = allModels.filter((m) => m.value !== "default");
  const allEfforts = select(effort).map((x) => x.value);
  const nonDefaultEfforts = allEfforts.filter((v) => v !== "default");
  return {
    ...(model?.type === "select" ? { model: model.currentValue } : {}),
    models: nonDefaultModels.length ? nonDefaultModels : allModels,
    ...(effort ? { effortId: effort.id } : {}),
    efforts: nonDefaultEfforts.length ? nonDefaultEfforts : allEfforts,
    ...(mode?.type === "select" ? { mode: mode.currentValue, ...(mode.id !== "mode" ? { modeId: mode.id } : {}) } : {}),
    modes: select(mode).map((x) => x.value),
  };
}

export async function setOption(a: AgentProcess, s: LiveSession, configId: string, value: string): Promise<void> {
  s.config = configOf((await a.conn.setSessionConfigOption({ sessionId: s.id, configId, value })).configOptions);
}

function mcpServer(a: AgentProcess, server: AcpServer, secret: string): acp.McpServer {
  const headers = [...(server.headers ?? []), { name: ACP_HEADER, value: secret }];
  if (a.init.agentCapabilities?.mcpCapabilities?.http) return { type: "http", name: server.name, url: server.url, headers };
  return {
    name: server.name,
    command: process.execPath,
    args: [relayFile(scratchDir())],
    env: [
      { name: RELAY_URL, value: server.url },
      { name: RELAY_HEADERS, value: JSON.stringify(headers) },
    ],
  };
}

/** What the conversation was handed at its head: the opening, and with it the guide for an agent handed its instructions in the first message (turn.ts). */
function toldHead(doc: string, server: string, agentId: string): string {
  const opening = homes.told.opening(doc, server);
  return AGENTS.find((a) => a.id === agentId)?.instructions === "prompt" ? [opening, homes.told.guide()].filter(Boolean).join("\n\n") : opening;
}

async function opening(a: AgentProcess, doc: SessionDoc, server: AcpServer, secret: string) {
  const cwd = await homes.open(doc);
  const told = a.agent.instructions === "session" ? [homes.told.opening(doc.id, server.name), homes.told.guide()].filter(Boolean).join("\n\n") : undefined;
  const meta = a.agent.meta?.(told, server.name);
  return { cwd, mcpServers: [mcpServer(a, server, secret)], ...(meta ? { _meta: meta } : {}) };
}

async function load(a: AgentProcess, doc: string, id: string, params: Awaited<ReturnType<typeof opening>>, server: string): Promise<{ transcript: Transcript; config: SessionConfig } | undefined> {
  if (!a.init.agentCapabilities?.loadSession) return undefined;
  const transcript = transcriptOf(a, doc, server, params.cwd);
  const sink = (u: acp.SessionUpdate) => {
    void transcript.apply(u);
  };
  a.sinks.set(id, sink);
  try {
    const loaded = await Promise.race([a.conn.loadSession({ sessionId: id, ...params }), a.exited]);
    await transcript.flush();
    return { transcript, config: configOf(loaded.configOptions) };
  } catch (e) {
    if (e instanceof acp.RequestError) return undefined;
    throw e;
  } finally {
    if (a.sinks.get(id) === sink) a.sinks.delete(id);
  }
}

const slow = <T>(p: Promise<T>, agentId: string) => within(p, LOAD_MS, `${agentName(agentId)} did not load the conversation within ${LOAD_MS / 1000} s.`);

const loading = perProcess("acpLoading", () => new Map<string, Promise<LiveSession | undefined>>());

/** The server a conversation's session has, under the name it was opened with (AcpState `server`). */
const named = (server: AcpServer, name: string | undefined): AcpServer => (name ? { ...server, name } : server);

function kept(doc: SessionDoc, agentId: string, app: AcpServer, mode: PermissionMode = DEFAULT_PERMISSION_MODE, toolsOff: readonly string[] = []): Promise<LiveSession | undefined> {
  const { agent, session } = doc.acp ?? {};
  if (agent !== agentId || !session) return Promise.resolve(undefined);
  const server = named(app, doc.acp?.server);
  const known = sessions.get(session);
  if (known) {
    known.lastActive = Date.now();
    return Promise.resolve(known);
  }
  const pending = loading.get(session);
  if (pending) return slow(pending, agentId);
  let abandoned = false;
  const loaded = (async () => {
    const a = await agentProcess(agentId);
    const secret = randomBytes(24).toString("hex");
    holdSecret(secret, doc.id, a.agent.toolMeta, toolsOff);
    const params = await opening(a, doc, server, secret);
    const got = await load(a, doc.id, session, params, server.name).catch((e: unknown) => {
      dropSecret(secret);
      throw e;
    });
    if (!got || abandoned) {
      dropSecret(secret);
      if (got) closeIn(a, session);
      return undefined;
    }
    return registerSession({ agent: agentId, doc: doc.id, cwd: params.cwd, process: a, id: session, secret, server: server.name, mode, prompted: got.transcript.messages.length > 0, ...got });
  })();
  loading.set(session, loaded);
  void loaded.catch(() => undefined).finally(() => loading.get(session) === loaded && loading.delete(session));
  return slow(loaded, agentId).catch((e) => {
    abandoned = true;
    throw e;
  });
}

export const lostWords = (agentId: string) =>
  `${agentName(agentId)} could not load the conversation so far, so a new one starts here, and ${agentName(agentId)} does not remember what was said before.`;

const closeIn = (a: AgentProcess, sessionId: string) => {
  if (a.init.agentCapabilities?.sessionCapabilities?.close) return a.conn.closeSession({ sessionId }).catch(() => undefined);
  return undefined;
};

async function registerSession(init: Omit<LiveSession, "allowedKinds" | "lastActive">): Promise<LiveSession> {
  const s: LiveSession = { ...init, allowedKinds: new Set(), lastActive: Date.now() };
  sessions.set(s.id, s);
  await applyPermissionMode(s.process, s, s.mode);
  return s;
}

/** Close and evict one live session without affecting other documents sharing the same agent process. */
export function dropSession(id: string) {
  const s = sessions.get(id);
  if (!s) return;
  cancelWhere((entry) => entry.sessionId === id);
  sessions.delete(id);
  dropSecret(s.secret);
  return closeIn(s.process, id);
}

/** Wait for Codex ACP to unsubscribe from the document's thread before voice resumes it. */
export async function releaseCodexSession(id: string): Promise<void> {
  await loading.get(id)?.catch(() => undefined);
  await dropSession(id);
}

/** Some Codex app-server versions hold the writer after unsubscribe. Retire only an idle adapter. */
export async function restartIdleCodex(): Promise<boolean> {
  const current = processes.get("codex");
  if (!current) return false;
  const proc = await current.catch(() => undefined);
  if (!proc || processes.get("codex") !== current) return false;

  const catalog = catalogs.peek("codex");
  const preparing = [...sessions.values()].some((s) => s.process === proc && turnRunsOn(s.doc));
  if (proc.activeTurns.size || preparing || taking.size || loading.size || (catalog && !catalog.settled)) return false;

  processes.delete("codex");
  proc.stop();
  await proc.exited.catch(() => undefined);
  return true;
}

/** Mark `turn` active on `a` and `s` so stale relaunches and Stop timeouts never kill sibling documents. */
export function beginAgentTurn(a: AgentProcess, s: LiveSession, turn: string): void {
  (a.activeTurns ??= new Set()).add(turn);
  s.lastActive = Date.now();
}

/** Mark `turn` finished on `a` and `s`, stopping a retired process once its last active turn drains. */
export function endAgentTurn(a: AgentProcess, s: LiveSession, turn: string): void {
  a.activeTurns?.delete(turn);
  s.lastActive = Date.now();
  if (a.retired && (a.activeTurns?.size ?? 0) === 0) a.stop();
}

const taking = perProcess("acpTaking", () => new Map<string, Promise<unknown>>());

export function sessionFor(
  doc: SessionDoc,
  agentId: string,
  server: AcpServer,
  since: number,
  mode: PermissionMode = DEFAULT_PERMISSION_MODE,
  toolsOff: readonly string[] = [],
): Promise<{ session: LiveSession; lost?: true }> {
  const before = taking.get(doc.id);
  const took = (async () => {
    await before?.catch(() => undefined);
    return take(doc, agentId, server, since, mode, toolsOff);
  })();
  taking.set(doc.id, took);
  void took.catch(() => undefined).finally(() => taking.get(doc.id) === took && taking.delete(doc.id));
  return took;
}

async function take(
  doc: SessionDoc,
  agentId: string,
  server: AcpServer,
  since: number,
  mode: PermissionMode,
  toolsOff: readonly string[],
): Promise<{ session: LiveSession; lost?: true }> {
  const resumed = await kept(doc, agentId, server, mode, toolsOff);
  if (resumed) {
    await homes.open(doc).catch(() => undefined);
    await applyPermissionMode(resumed.process, resumed, mode);
    return { session: resumed };
  }
  const a = await agentProcess(agentId);
  const secret = randomBytes(24).toString("hex");
  holdSecret(secret, doc.id, a.agent.toolMeta, toolsOff);
  const own = named(server, a.agent.serverName?.(plainEntry(a.agent.id)));
  const params = await opening(a, doc, own, secret);
  const opened = await within(Promise.race([a.conn.newSession(params), a.exited]), START_MS, `${a.agent.name} did not open a conversation within ${START_MS / 1000} s.`).catch((e) => {
    dropSecret(secret);
    throw e;
  });
  const { agent, session } = doc.acp ?? {};
  const lost = agent === agentId && !!session;
  doc.acp = { agent: agentId, session: opened.sessionId, ...(own.name !== server.name ? { server: own.name } : {}), ...(lost ? { lostAt: since } : {}) };
  if (session) dropSession(session);
  const s = await registerSession({
    agent: agentId,
    doc: doc.id,
    cwd: params.cwd,
    process: a,
    id: opened.sessionId,
    secret,
    server: own.name,
    mode,
    prompted: false,
    transcript: transcriptOf(a, doc.id, own.name, params.cwd),
    config: configOf(opened.configOptions),
  });
  return { session: s, ...(lost ? { lost: true } : {}) };
}

export function rest(doc: SessionDoc): void {
  if (doc.acp?.session) dropSession(doc.acp.session);
}

function turnsOf(turns: readonly TurnRecord[], from: number): TurnRecord[] {
  return turns.filter((t) => acpModelId(t.model) && !t.unsent && t.startedAt >= from);
}

/** The conversation `whole` keeps with its agent, as the person reads it, each message stamped with which of `turns`, those of the conversation going on, it was said in. */
export async function conversationOf(whole: SessionDoc, server: AcpServer, turns: readonly TurnRecord[]): Promise<UIMessage[]> {
  const { agent, session, lostAt } = whole.acp ?? {};
  if (!agent || !session) return [];
  const live = await kept(whole, agent, server).catch(() => undefined);
  const from = lostAt ?? 0;
  const since = turnsOf(turns, from);
  const messages = live ? stamped(live.transcript.messages, since, toldHead(whole.id, live.server, agent), from, agent) : [];
  if (!lostAt) return messages;
  const notice: UIMessage = { id: `lost-${session}`, role: "assistant", parts: [{ type: "data-notice", data: { level: "info", text: lostWords(agent) } }] };
  return headed(messages, notice, from, since[0]?.turn);
}

function headed(messages: UIMessage[], notice: UIMessage, from: number, turn: string | undefined): UIMessage[] {
  const asked = messages.findIndex((m) => m.role === "user");
  const answer = messages[asked + 1];
  if (asked >= 0 && answer?.role === "assistant") return [...messages.slice(0, asked + 1), { ...answer, parts: [...notice.parts, ...answer.parts] }, ...messages.slice(asked + 2)];
  if (asked < 0) return [{ ...notice, metadata: { createdAt: from, ...(turn ? { turn } : {}) } }, ...messages];
  const of = (messages[asked].metadata ?? {}) as { createdAt?: number; turn?: string };
  return [...messages.slice(0, asked + 1), { ...notice, metadata: { createdAt: (of.createdAt ?? from) + 1, ...(of.turn ? { turn: of.turn } : {}) } }, ...messages.slice(asked + 1)];
}

type AcpModel = AgentInfo["models"][number];

const NONE_FOR = 60_000;

const catalogs = perProcess("acp-catalogs", () => memo<string, Promise<AcpModel[]>>({ keep: (models) => (models.length ? Infinity : NONE_FOR) }));

const listedAt = () => (homes.dir ? join(homes.dir, "models.json") : null);

function lastListed(): Record<string, AcpModel[]> {
  const at = listedAt();
  try {
    const kept = at ? (JSON.parse(readFileSync(at, "utf8")) as unknown) : null;
    if (!kept || typeof kept !== "object") return {};
    return Object.fromEntries(Object.entries(kept).filter((e): e is [string, AcpModel[]] => Array.isArray(e[1]) && e[1].every((m) => typeof m?.id === "string" && m.id.startsWith(`acp/${e[0]}/`))));
  } catch {
    return {};
  }
}

function keepListed(agent: string, models: AcpModel[]): void {
  const at = listedAt();
  if (!at) return;
  const { [agent]: _, ...rest } = lastListed();
  try {
    mkdirSync(dirname(at), { recursive: true });
    atomicWrite(at, JSON.stringify(models.length ? { ...rest, [agent]: models } : rest));
  } catch {
    // Not kept: the next process asks before it offers the agent's models.
  }
}

function catalogOf(agent: AcpAgent): Promise<AcpModel[]> {
  return catalogs.get(agent.id, async () => {
    const running = processes.has(agent.id);
    const starting = agentProcess(agent.id);
    const listing = running ? undefined : processes.get(agent.id);
    if (listing) listingOnly.add(listing);
    let a: AgentProcess | undefined;
    try {
      a = await starting;
      const meta = a.agent.meta?.();
      const cwd = scratchDir(agent.id);
      const { exited } = a;
      const answer = <T>(p: Promise<T>) => within(Promise.race([p, exited]), START_MS, `${agent.name} did not answer within ${START_MS / 1000} s.`);
      const opened = await answer(a.conn.newSession({ cwd, mcpServers: [], ...(meta ? { _meta: meta } : {}) })).catch((e: { code?: number; message?: string }) => {
        throw e?.code === -32000 || /auth(entication)? required|not (logged|signed) in/i.test(e?.message ?? "") ? new NotSignedIn(`${agent.name} is not signed in on this computer.`) : e;
      });
      const config = configOf(opened.configOptions);
      const models: AcpModel[] = [];
      for (const m of config.models) {
        const levels = m.value === config.model ? config.efforts : configOf((await answer(a.conn.setSessionConfigOption({ sessionId: opened.sessionId, configId: "model", value: m.value }))).configOptions).efforts;
        const slash = m.name.indexOf("/");
        const through = slash > 0 ? m.name.slice(0, slash) : undefined;
        const { name, label } = agentModelName(through ? m.value.slice(m.value.indexOf("/") + 1) : m.value, through ? m.name.slice(slash + 1) : m.name);
        models.push({ id: `acp/${agent.id}/${m.value}`, name, label, levels: levels as Effort[], ...(through ? { group: through } : {}) });
      }
      closeIn(a, opened.sessionId);
      keepListed(agent.id, models);
      return models;
    } finally {
      if (listing && listingOnly.delete(listing)) {
        if (processes.get(agent.id) === listing) processes.delete(agent.id);
        a?.stop();
      }
    }
  });
}

export function forgetListed(id: string): void {
  catalogs.delete(id);
  keepListed(id, []);
  stale.add(id);
}

/** Mark a running agent process stale when Settings changes its MCP file and its launch reads that file (agents.ts `relaunchOnConfig`). */
function onToolConfigChanged(id: string): void {
  if (processes.has(id) && AGENTS.find((a) => a.id === id)?.relaunchOnConfig) stale.add(id);
}

/** Mark running agents that read the modeling guide once at process launch stale so new conversations pick up guide changes (such as toggling Labs). */
export function onGuideChanged(): void {
  for (const id of processes.keys()) {
    if (AGENTS.find((a) => a.id === id)?.instructions === "process") stale.add(id);
  }
}

export async function acpModels(): Promise<Array<{ agent: AcpAgent; models: AcpModel[]; problem?: string; signIn?: true }>> {
  const last = lastListed();
  const lists = await Promise.all(
    installed().map(async ({ agent }) => {
      const heard = catalogs.peek(agent.id)?.settled !== undefined;
      const asked = catalogOf(agent).then(
        (models): { models: AcpModel[]; problem?: string; signIn?: true } => ({ models }),
        (e: unknown) => ({ models: [], ...(e instanceof AcpUnavailable ? { problem: e.message } : {}), ...(e instanceof NotSignedIn ? { signIn: true as const } : {}) }),
      );
      const kept = last[agent.id];
      return { agent, ...(heard || !kept ? await asked : { models: kept }) };
    }),
  );
  return lists.filter((l) => l.models.length > 0 || l.problem);
}
