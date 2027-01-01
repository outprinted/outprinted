import { instructionsOf } from "@platform/agent/acp/agents.ts";
import { existsSync } from "node:fs";
import type * as acp from "@agentclientprotocol/sdk";
import { counted as tally } from "../../account/counts";
import { checkpoint, watchWorkspace, workspaceDir } from "../../commands/draft";
import { projectMark, unmetIn } from "../../commands/gate";
import { persist, withDocument, withSession } from "../../document/session";
import { acpConfig, AGENT_WORDS, askedForTurn } from "../cad";
import type { AgentDoc } from "../document";
import { observer } from "../look";
import { addUsage, emptyUsage } from "@platform/agent/models/usage.ts";
import { type AcpCall, type AgentInfo, DEFAULT_PERMISSION_MODE, type Shown, type TurnOutcome, type TurnRecord, type TurnUsage, type UIMessageChunk, userParts } from "@platform/agent/protocol.ts";
import type { Bookkeeping } from "@platform/agent/turn/bookkeeping.ts";
import { turnsNow } from "@platform/agent/turn/conversations.ts";
import { heldOpen, notDone, unmetOnce } from "@platform/agent/turn/gate.ts";
import { endTurn } from "@platform/agent/turn/outcome.ts";
import { abandonOnAbort, startRun, withRun } from "@platform/agent/turn/run.ts";
import type { TurnInput, TurnResult } from "@platform/agent/turn/types.ts";
import { bindTurn } from "@platform/agent/acp/binding.ts";
import { answerOf, known, stripOffloaded } from "@platform/agent/acp/history.ts";
import { limitsFrom, limitsOf, noteLimits } from "@platform/agent/acp/limits.ts";
import { MARKS } from "@platform/agent/acp/marks.ts";
import { counted, ended, failure, modelRows } from "@platform/agent/acp/outcome.ts";
import { promptOf } from "@platform/agent/acp/prompt.ts";
import { refusedFetch } from "@platform/agent/acp/refused.ts";
import { retryingOf, retryingWords } from "@platform/agent/acp/retry.ts";
import {
  acpModelId,
  acpModels,
  agentName,
  agentProcess,
  type AgentProcess,
  beginAgentTurn,
  cancelPending,
  conversationOf,
  dropSession,
  endAgentTurn,
  lostWords,
  rest,
  sessionFor,
  setOption,
} from "@platform/agent/acp/session.ts";

const STOP_MS = 5000;
const STEER_MS = 5000;
const STEER = "_session/steering";
const QUEUE_MS = 500;
const MAX_GATE_PASSES = 5;
const LEFT_UNBUILT = "the files left unbuilt";

export function acpTurns(h: { book: Bookkeeping<AgentDoc> }) {
  return {
    async models(): Promise<AgentInfo[]> {
      return (await acpModels()).map(({ agent, models, problem, signIn }) => ({
        id: `acp/${agent.id}`,
        name: agent.name,
        ...(MARKS[agent.id] ? { mark: MARKS[agent.id] } : {}),
        about: `${agent.name} on this machine, on your own sign-in, working directly in the project workspace with your own config, MCP servers, skills, and tools.`,
        models,
        ...(problem ? { problem } : {}),
        ...(signIn ? { signIn } : {}),
        ...(limitsOf(agent.id).length ? { limits: limitsOf(agent.id) } : {}),
        ...(agent.realtimeVoice ? { realtimeVoice: true as const } : {}),
      }));
    },
    run: (input: TurnInput<AgentDoc>) => runAcpTurn(h, input),
    messages: (doc: AgentDoc) => (doc.acp ? conversationOf(doc, acpConfig.server(), turnsNow(doc)) : Promise.resolve([])),
    rest,
  };
}

export const onAgent = (model: string | undefined) => acpModelId(model) !== undefined;

async function runAcpTurn(h: { book: Bookkeeping<AgentDoc> }, input: TurnInput<AgentDoc>): Promise<TurnResult> {
  const { book } = h;
  const { doc } = input;
  const t0 = Date.now();
  const turn = input.turn ?? crypto.randomUUID();
  const model = input.model && onAgent(input.model) ? input.model : doc.model!;
  const { agent, model: wanted } = acpModelId(model)!;
  const name = agentName(agent);
  const permissionMode = input.permissionMode ?? doc.permissionMode ?? DEFAULT_PERMISSION_MODE;
  if (input.permissionMode) doc.permissionMode = input.permissionMode;
  doc.model = model;
  if (input.effort) doc.effort = input.effort;
  const effort = input.effort ?? doc.effort;
  const run = startRun(input.stop, input.timeoutMs);
  const emit = (c: UIMessageChunk) => input.onChunk?.(c);

  let outcome: TurnOutcome = { status: "completed" };
  let result: TurnResult;
  let reply = "";
  let stretch = "";
  let spoke = false;
  let passAnswered = "";
  const passAnswers: string[] = [];
  let toolCalls = 0;
  let usage: TurnUsage = emptyUsage();
  let byModel: TurnRecord["byModel"];
  const context: NonNullable<TurnRecord["context"]> = { last: 0, peak: 0 };
  let proc: AgentProcess | undefined;
  let prompted = false;
  let release = () => {};
  let stopWatch = () => {};
  const stoppable = <T>(p: Promise<T>) => abandonOnAbort(p, run.signal);
  try {
    const record = book.startTurn(doc, turn, model, { effort, asked: input.display ?? input.text, ...(input.received?.length ? { received: input.received } : {}) });
    record.agent = name;
    proc = await stoppable(agentProcess(agent));
    tally(`chat.${agent}`);
    const server = acpConfig.server();
    const before = JSON.stringify(doc.acp ?? null);
    const { session: s, lost } = await stoppable(sessionFor(doc, agent, server, record.startedAt, permissionMode, input.toolsOff));
    const a = (proc = s.process);
    if (lost) emit({ type: "data-notice", data: { level: "info", text: lostWords(agent) } });
    if (JSON.stringify(doc.acp ?? null) !== before) await persist(doc);
    if (wanted !== s.config.model && s.config.models.some((m) => m.value === wanted)) await stoppable(setOption(a, s, "model", wanted));
    if (effort && s.config.effortId && s.config.efforts.includes(effort)) await stoppable(setOption(a, s, s.config.effortId, effort));
    if (run.signal.aborted) throw run.signal.reason;

    const workspace = workspaceDir(doc.id);
    stopWatch = watchWorkspace(doc, { turn, ahead: true });

    const files = input.files ?? [];
    const first = !s.prompted && s.transcript.messages.length === 0 && instructionsOf(a.agent) !== "session";
    // A prompt agent takes its guide beside the opening here, in the conversation's first message: it has no other way to be handed it.
    const openWords = first ? [acpConfig.opening(doc.id, s.server), ...(instructionsOf(a.agent) === "prompt" ? [acpConfig.guide()] : [])].filter(Boolean).join("\n\n") : "";
    const handed = openWords && input.text ? `${openWords}\n\n${input.text}` : `${openWords}${input.text}`;
    const prompt = promptOf(handed, files, a.init.agentCapabilities?.promptCapabilities?.image === true, workspace);
    const typed = input.display ?? input.text;
    const hasVideo = files.some((f) => f.url.startsWith("data:video/"));
    if (typed !== handed || hasVideo) record.typed = typed;
    const start = input.resumes ? undefined : projectMark(doc);
    s.transcript.said(userParts(typed, files));
    beginAgentTurn(a, s, turn);

    let open: { kind: "text" | "reasoning"; id: string } | null = null;
    const close = () => {
      if (open) emit({ type: open.kind === "text" ? "text-end" : "reasoning-end", id: open.id });
      open = null;
    };
    const say = (kind: "text" | "reasoning", delta: string) => {
      if (open?.kind !== kind) {
        close();
        open = { kind, id: crypto.randomUUID() };
        emit({ type: kind === "text" ? "text-start" : "reasoning-start", id: open.id });
      }
      emit({ type: kind === "text" ? "text-delta" : "reasoning-delta", id: open.id, delta });
    };
    const activeCalls = new Set<string>();
    const pendingMedia: Promise<void>[] = [];
    let retried: string | undefined;
    let sessionFailure: string | undefined;
    const answers = new Map<string, Record<string, unknown>>();
    /** Read canonical tool metadata from the transcript so live chunks match session replays. */
    const callMeta = (id: string) => {
      const part = (s.transcript.part(id) ?? {}) as { toolName?: string; title?: string; kind?: string; input?: unknown };
      return {
        toolName: part.toolName ?? "tool",
        ...(part.title ? { title: part.title } : {}),
        ...(part.kind ? { kind: part.kind } : {}),
        input: part.input ?? {},
      };
    };
    const knownOf = (u: acp.ToolCall | acp.ToolCallUpdate): AcpCall | undefined => {
      if (u.status === "failed" && run.signal.aborted) return { interrupted: true };
      const first = s.transcript.takeFirstWord(u.toolCallId) ?? answerOf(u).words[0] ?? "";
      const card = answers.get(first) ?? answers.get(stripOffloaded(first));
      return card ? { card } : undefined;
    };
    const keep = (id: string, call: AcpCall) => {
      if (call.card?.ok === true && Object.keys(call.card).length === 1) return;
      (record.calls ??= {})[id] = call;
    };
    /** Keep which pictures a call answered with on TurnRecord: the agent's own record, which a replay reads, names a temporary file gone since, or holds a large result cut (@platform/agent/acp/history.ts `CUT`). */
    const keepPictures = (id: string, knew: AcpCall | undefined): boolean => {
      const pictures = (s.transcript.part(id)?.output as { pictures?: Shown["pictures"] } | undefined)?.pictures;
      if (!pictures?.length) return false;
      const prev = record.calls?.[id] ?? knew;
      if (!prev?.interrupted) keep(id, { card: { ...prev?.card, pictures } });
      return true;
    };
    /** What the system tells the agent mid-turn, each once: a page its own fetch was kept from (@platform/agent/acp/refused.ts). */
    const notes: string[] = [];
    const noted = new Set<string>();
    const finishCall = (u: acp.ToolCall | acp.ToolCallUpdate, loading: Promise<void> | undefined) => {
      emit({ type: "tool-input-available", toolCallId: u.toolCallId, ...callMeta(u.toolCallId), dynamic: true });
      const knew = knownOf(u);
      if (knew) keep(u.toolCallId, knew);
      keepPictures(u.toolCallId, knew);
      const part = s.transcript.part(u.toolCallId);
      const shown = part && known(part, knew);
      const called = s.transcript.call(u.toolCallId);
      const note = part && called && refusedFetch(called, part, s.server);
      if (note && !noted.has(note)) {
        noted.add(note);
        notes.push(note);
        steer();
      }
      if (shown?.state === "output-available") emit({ type: "tool-output-available", toolCallId: u.toolCallId, output: shown.output, dynamic: true });
      else if (shown?.state === "output-error") emit({ type: "tool-output-error", toolCallId: u.toolCallId, errorText: String(shown.errorText), dynamic: true });
      if (loading) {
        const id = u.toolCallId;
        pendingMedia.push(
          loading.then(() => {
            const latest = s.transcript.part(id);
            if (!latest || !keepPictures(id, knew)) return;
            const updated = known(latest, record.calls?.[id] ?? knew);
            if (updated.state === "output-available") emit({ type: "tool-output-available", toolCallId: id, output: updated.output, dynamic: true });
          }),
        );
      }
    };
    a.sinks.set(s.id, (u) => {
      const loading = u.sessionUpdate !== "user_message_chunk" ? s.transcript.apply(u) : undefined;
      switch (u.sessionUpdate) {
        case "agent_message_chunk":
          if (u.content.type === "text") {
            reply += u.content.text;
            stretch += u.content.text;
            spoke ||= /\S/.test(u.content.text);
            if (spoke) passAnswered = stretch;
            say("text", u.content.text);
          }
          break;
        case "agent_thought_chunk":
          if (u.content.type === "text") say("reasoning", u.content.text);
          break;
        case "tool_call": {
          close();
          stretch = "";
          spoke = false;
          toolCalls++;
          const { input: _input, ...head } = callMeta(u.toolCallId);
          emit({ type: "tool-input-start", toolCallId: u.toolCallId, ...head, dynamic: true });
          if (u.status === "completed" || u.status === "failed") finishCall(u, loading);
          else activeCalls.add(u.toolCallId);
          break;
        }
        case "tool_call_update": {
          if (!activeCalls.has(u.toolCallId)) break;
          if (u.status === "completed" || u.status === "failed") {
            activeCalls.delete(u.toolCallId);
            finishCall(u, loading);
          }
          break;
        }
        case "session_info_update": {
          const r = retryingOf(u);
          if (r && r.why !== retried) {
            retried = r.why;
            close();
            emit({ type: "data-notice", data: { level: "info", text: retryingWords(name, r) } });
          }
          const meta = (u as { _meta?: Record<string, unknown> | null })._meta;
          const codexErr = (meta?.codex as { error?: { message?: unknown; willRetry?: unknown } } | undefined)?.error;
          if (codexErr && typeof codexErr.message === "string" && codexErr.willRetry === false) {
            sessionFailure = codexErr.message;
          }
          const airFail = (meta?.jetbrains as { air?: { sessionFailure?: { severity?: unknown; title?: unknown } } } | undefined)?.air?.sessionFailure;
          if (airFail?.severity === "error" && typeof airFail.title === "string") {
            sessionFailure = airFail.title;
          }
          break;
        }
        case "usage_update":
          context.last = u.used;
          context.peak = Math.max(context.peak, u.used);
          if (Number.isFinite(u.size) && u.size > 0) context.window = u.size;
          {
            const said = limitsFrom(u);
            if (said.length) noteLimits(agent, said);
            book.recordProgress(doc, turn, { context: { ...context }, ...(said.length ? { limits: limitsOf(agent) } : {}) });
          }
          break;
        default:
          break;
      }
    });
    s.turn = {
      signal: run.signal,
      onAsk: (event) => {
        close();
        emit(event);
      },
    };
    release = () => {
      cancelPending(doc.id);
      if (s.turn?.signal === run.signal) s.turn = undefined;
      a.sinks.delete(s.id);
      bindTurn(s.secret, undefined);
      endAgentTurn(a, s, turn);
    };
    bindTurn(s.secret, { turn, run, toolsOff: input.toolsOff, page: input.page, answered: (words, card) => answers.set(words, card) });
    let ending: ReturnType<typeof setTimeout> | undefined;
    const cancel = () => {
      cancelPending(doc.id);
      void a.conn.cancel({ sessionId: s.id }).catch(() => undefined);
      ending = setTimeout(() => {
        // Only terminate the whole shared agent process if no other document currently has a live turn on it.
        if ((a.activeTurns?.size ?? 0) <= 1) a.stop();
        else dropSession(s.id);
      }, STOP_MS);
    };
    run.signal.addEventListener("abort", cancel, { once: true });
    let prompting = false;
    let steering: Promise<void> | undefined;
    const steers = (a.init._meta as { steering?: { supported?: unknown } } | null | undefined)?.steering?.supported === true;
    const steer = () => {
      if (steers && prompting && !steering && (doc.queued?.length || notes.length) && !run.signal.aborted) steering = steerAll().finally(() => (steering = undefined));
    };
    /** Put words into the running prompt; whether they went in, bounded so a hung steering RPC never deadlocks the turn. */
    const steerIn = async (text: string) => {
      if (!prompting || run.signal.aborted) return false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const got = (await Promise.race([
        a.conn.extMethod(STEER, { sessionId: s.id, prompt: [{ type: "text", text }], _meta: { steering: { idleBehavior: "promptRequired" } } }).catch(() => null),
        new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), STEER_MS))),
      ]).finally(() => clearTimeout(timer))) as { outcome?: unknown } | null;
      if (got?.outcome === "startedNewTurn") await a.conn.cancel({ sessionId: s.id }).catch(() => undefined);
      if (got?.outcome !== "injected") return false;
      s.transcript.said([{ type: "text", text }]);
      return true;
    };
    const steerAll = async () => {
      for (const q of [...(doc.queued ?? [])]) {
        if (!(await steerIn(q.text))) return;
        book.unqueue(doc, [q.id]);
        const received = q.received ? { received: q.received } : {};
        (record.sent ??= []).push({ kind: "queued", text: q.text, ...received });
        close();
        emit({ type: "data-queued", data: { text: q.text, ...received } });
      }
      while (notes.length) {
        if (!(await steerIn(notes[0]))) return;
        (record.sent ??= []).push({ kind: "note", text: notes.shift()! });
      }
    };
    const queue = setInterval(steer, QUEUE_MS);
    const askedNow = () => askedForTurn(doc, input.text, input.firstRequest);
    const turnScope = {};
    let onCheck: ((label: string) => void) | undefined;
    const held = unmetOnce(() => projectMark(doc), async () => unmetIn(doc, await askedNow(), turnScope, (label) => onCheck?.(label)), start);
    const observe = observer(doc, emit, s.secret);
    let told = emptyUsage();
    let gatePasses = 0;
    let noteFollowUps = 0;
    try {
      for (let content = prompt; ; ) {
        stretch = "";
        spoke = false;
        passAnswered = "";
        prompting = prompted = true;
        const done = await Promise.race([a.conn.prompt({ sessionId: s.id, prompt: content }), a.exited]).finally(() => (prompting = false));
        s.prompted = true;
        await steering;
        close();
        // Keep each completed pass's final reply so a brief post-gate fix note does not erase the substantive answer.
        if (passAnswered.trim()) {
          passAnswers.push(passAnswered.trim());
          passAnswered = "";
        }
        if (done.usage) told = addUsage(told, counted(done.usage, a.agent));
        for (const row of modelRows(done._meta, a.agent) ?? []) {
          const had = byModel?.find((m) => m.model === row.model);
          if (had) had.usage = addUsage(had.usage, row.usage);
          else (byModel ??= []).push(row);
        }
        usage = byModel ? byModel.reduce((sum, m) => addUsage(sum, m.usage), emptyUsage()) : told;
        const doneAirFail = (done._meta as { jetbrains?: { air?: { sessionFailure?: { severity?: unknown; title?: unknown } } } } | null | undefined)?.jetbrains?.air?.sessionFailure;
        const terminalFailure = doneAirFail?.severity === "error" && typeof doneAirFail.title === "string" ? doneAirFail.title : sessionFailure;
        outcome = ended(done.stopReason, name, run.cut);
        if (outcome.status === "completed" && terminalFailure) {
          outcome = { status: "error", reason: "provider", message: `${name}: ${terminalFailure.split("\n")[0].slice(0, 400)}` };
        }
        if (outcome.status !== "completed" || run.signal.aborted) break;
        // Agents without mid-turn steering receive the notes a pass left as a follow-up pass, two at most: a fetch's bot-check note sends it to a browser, which the site may turn away too (@platform/agent/acp/refused.ts).
        if (!steers && notes.length && noteFollowUps < 2) {
          noteFollowUps++;
          const noteText = notes.splice(0).join("\n\n");
          (record.sent ??= []).push({ kind: "note", text: noteText });
          s.transcript.said([{ type: "text", text: noteText }]);
          content = [{ type: "text", text: noteText }];
          continue;
        }
        const seen = await withRun(run, () => withSession(doc, async () => observe({ label: LEFT_UNBUILT, asked: await askedNow() }), turn));
        if (seen.ended) {
          outcome = { status: "error", reason: "persistence", message: seen.ended };
          break;
        }
        const statusId = `gate-${gatePasses}`;
        let showedStatus = false;
        const setGateStatus = (text: string) => {
          showedStatus ||= text.length > 0;
          emit({ type: "data-status", id: statusId, data: { text } });
        };
        let unmet: string[];
        let unchecked: string[];
        let again: boolean;
        try {
          onCheck = setGateStatus;
          ({ unmet, unchecked, again } = await withRun(run, () => withSession(doc, held, turn)));
        } finally {
          onCheck = undefined;
          if (showedStatus) setGateStatus("");
        }
        if (!unmet.length) {
          if (unchecked.length) outcome = { status: "completed", details: unchecked.join("\n") };
          break;
        }
        if (again || gatePasses >= MAX_GATE_PASSES) {
          outcome = { status: "incomplete", reason: doc.report?.ok ? "unmet" : "no-build", message: unmet[0] };
          break;
        }
        gatePasses++;
        const text = [...seen.notes, heldOpen(notDone(unmet, AGENT_WORDS.gate.again))].join("\n\n");
        (record.sent ??= []).push({ kind: "gate", text });
        s.transcript.said([{ type: "text", text }]);
        content = [{ type: "text", text }];
      }
    } finally {
      clearInterval(queue);
      clearTimeout(ending);
      run.signal.removeEventListener("abort", cancel);
      if (pendingMedia.length) await Promise.allSettled(pendingMedia);
      if (run.signal.aborted) for (const id of activeCalls) keep(id, { interrupted: true });
      close();
    }
  } catch (e) {
    outcome = run.signal.aborted ? run.cut() : failure(e, name, proc?.bin, proc?.said() ?? "");
  } finally {
    stopWatch();
    if (existsSync(workspaceDir(doc.id))) {
      await withSession(doc, () => withDocument(doc, () => checkpoint(doc)), turn).catch(() => undefined);
    }
    release();
    run.dispose();
    const answered = [...passAnswers, ...(passAnswered.trim() ? [passAnswered.trim()] : [])].join("\n\n");
    result = endTurn(book, { doc, turn, model, run, stop: input.stop, began: t0, outcome, reply, toolCalls }, { usage, ...(byModel ? { byModel } : {}), ...(context.peak ? { context: { ...context } } : {}), answered, ...(prompted ? {} : { unsent: true as const }) });
  }
  return result;
}
