import { describeOverlaps, piecesInside } from "../cad/explode";
import { AT_ONCE } from "../commands/project";
import type { Briefed, Briefing } from "../document/driver";
import { onRebuilt, type Rebuilt } from "../document/links";
import { memberOf, projectOf } from "../document/projects";
import { documentExists, getSession, type Session } from "../document/session";
import { perProcess } from "@platform/shared/process.ts";
import { agentDoc } from "./document";
import { messageText, type Received, type TurnSettings, type UIMessage } from "@platform/agent/protocol.ts";
import { liveTurn } from "@platform/agent/turn/live.ts";
import { onTurn, theHarness, turnRunsOn } from "./turns";

/**
 * A project's lead at work: a brief starts a part's agent beside the others,
 * at most `AT_ONCE` of a project's at a time, the rest waiting their turn;
 * when a briefed turn ends, the part's report wakes the project's chat, as a
 * rebuild that broke or a printed part left behind does. A paused lead's
 * reports wait in its queue for the person's next message. Each message it
 * puts in a chat carries who sent it (@platform/agent/protocol.ts `Received`),
 * which the chat and History show as that document's; the agent reads it
 * bracketed, as no person's words.
 */

/** The longest report read from a part's last turn. */
const REPORT_MOST = 6000;

/** The parts whose running turn a brief started, by the project to report to. */
const briefed = perProcess("leadBriefed", () => new Map<string, string>());
/** Briefs waiting for a part of their project, or the app, to have room; `again` where one ended while they were being tried. */
const waiting = perProcess("leadWaiting", () => ({ briefs: [] as Briefing[], trying: false, again: false }));
/** Parts a brief is starting a turn on: a turn is someone's from the moment it is asked for, before the turn has begun (`busy`). */
const starting = perProcess("leadStarting", () => new Set<string>());
/** Projects whose lead has reports queued that no turn has started on, as when the app ran as many turns as it runs: tried again as each turn ends. */
const unsent = perProcess("leadUnsent", () => new Set<string>());

const settingsOf = (doc: Session): TurnSettings => {
  const a = agentDoc(doc);
  return { ...(a.model ? { model: a.model } : {}), ...(a.effort ? { effort: a.effort } : {}), ...(a.permissionMode ? { permissionMode: a.permissionMode } : {}) };
};

/** A message for a chat: what its agent reads, and how the chat shows it, as the other document's (@platform/agent/protocol.ts `Received`). */
interface Said {
  text: string;
  received: Received;
}

/** The brief as the part's agent reads it, from whom and what to say back; its chat shows it as the lead's, the brief alone. */
function worded({ part, project, text }: Briefing): Said {
  const m = memberOf(project, part.id);
  const to = m ? `to its ${m.role} part ${m.name}` : undefined;
  return {
    text: [`[From the lead of the project "${project.title ?? "untitled"}"${to ? `, ${to}` : ""}.]`, "", text.trim(), "", "End your turn with a short report for the lead: what you built and at which version, what you measured or assumed, and what the other parts must know."].join("\n"),
    received: { from: { doc: project.id, kind: "brief", name: project.title ?? "Untitled project", ...(to ? { about: to } : {}) }, text: text.trim() },
  };
}

/** The app's word to the lead on a part, or on the assembly (the project's own document): its agent reads it in brackets, as no one's message. */
const notice = (doc: string, name: string, sentence: string): Said => ({ text: `[${sentence}]`, received: { from: { doc, kind: "notice", name }, text: sentence } });

/** Whether a document has a turn, running or being started: the bookkeeping's record of a turn comes after its admission (@platform/agent/turn/admit.ts), which comes after the brief's ask. */
const busy = (id: string): boolean => starting.has(id) || !!liveTurn(id) || turnRunsOn(id);

const busyParts = (project: Session): number => (project.members ?? []).filter((m) => busy(m.id)).length;

/** Queue the brief for the part's running turn, whose agent reads it after the step it is on, or a turn of its own after that one. */
async function queueOn(b: Briefing, settings: TurnSettings): Promise<Briefed> {
  const w = worded(b);
  await (await theHarness()).tell(b.part.id, w.text, settings, { received: w.received });
  briefed.set(b.part.id, b.project.id);
  return { queued: "a turn is running on it; its agent reads the brief after the step it is on" };
}

/** Start the part's agent on its brief, on its own model or else the lead's, under the lead's permission mode: a lead hands on no more than the person gave it. */
async function start(b: Briefing): Promise<Briefed> {
  const h = await theHarness();
  const own = settingsOf(b.part);
  const lead = settingsOf(b.project);
  const settings = { ...(own.model ? own : lead), ...(lead.permissionMode ? { permissionMode: lead.permissionMode } : {}) };
  if (busy(b.part.id)) return queueOn(b, settings);
  if (busyParts(b.project) >= AT_ONCE) {
    waiting.briefs.push(b);
    return { queued: `${AT_ONCE} of the project's parts are being worked on; it starts when one ends` };
  }
  starting.add(b.part.id);
  try {
    const w = worded(b);
    // The person wrote none of it: the chat shows it as the lead's alone.
    const r = await h.send({ sessionId: b.part.id, ...settings, messages: [{ id: crypto.randomUUID(), role: "user", parts: [{ type: "text", text: w.text }], metadata: { display: "" } }] }, { received: [w.received] });
    if (r.ok) {
      void r.body?.cancel();
      briefed.set(b.part.id, b.project.id);
      return { started: true };
    }
    const error = ((await r.json().catch(() => ({}))) as { error?: string }).error ?? `the turn could not start (${r.status})`;
    // Another brief, or the person, started a turn on it first.
    if (r.status === 409) return queueOn(b, settings);
    if (r.status === 429) {
      waiting.briefs.push(b);
      return { queued: "the app is running as many turns as it runs at once; it starts when one ends" };
    }
    return { refused: error };
  } finally {
    starting.delete(b.part.id);
  }
}

/** Try the waiting briefs again, in the order they came, and again while turns end meanwhile. */
async function retry(): Promise<void> {
  if (waiting.trying) {
    waiting.again = true;
    return;
  }
  waiting.trying = true;
  try {
    do {
      waiting.again = false;
      const now = waiting.briefs.splice(0);
      for (const b of now) {
        // A part deleted, or taken out of its project, while its brief waited is not started on.
        const there = (await documentExists(b.part.id)) && (await documentExists(b.project.id)) && (await projectOf(b.part.id))?.id === b.project.id;
        if (!there) continue;
        const r = await start({ ...b, project: await getSession(b.project.id), part: await getSession(b.part.id) }).catch((e: unknown) => ({ refused: e instanceof Error ? e.message : String(e) }));
        if ("refused" in r) await wake(b.project.id, notice(b.part.id, b.part.title ?? memberOf(b.project, b.part.id)?.name ?? "A part", `${b.part.title ?? "A part"}'s brief could not start: ${r.refused}.`));
      }
    } while (waiting.again && waiting.briefs.length);
  } finally {
    waiting.trying = false;
  }
}

/** Tell the project's lead: as its next message, read after the step it is on where a turn is running; queued for the person's next message while it is paused. */
async function wake(projectId: string, said: Said): Promise<void> {
  if (!(await documentExists(projectId))) return;
  const project = await getSession(projectId);
  if (!project.members) return;
  const h = await theHarness();
  await h.tell(project.id, said.text, settingsOf(project), { send: !project.leadPaused, received: said.received });
  if (!project.leadPaused && agentDoc(project).queued?.length && !busy(project.id)) unsent.add(project.id);
}

/** Start the leads whose reports could not start a turn when they came. */
async function sendUnsent(): Promise<void> {
  const h = await theHarness();
  for (const id of [...unsent]) {
    const project = (await documentExists(id)) ? await getSession(id) : undefined;
    if (!project || project.leadPaused || !agentDoc(project).queued?.length) {
      unsent.delete(id);
      continue;
    }
    if (busy(id)) continue;
    await h.sendQueued(id, settingsOf(project));
    if (busy(id)) unsent.delete(id);
  }
}

/** A message's words, without its tool calls. */
const wordsOf = (m: UIMessage | undefined): string => (m ? messageText(m).trim() : "");

/** A briefed part's report, as the lead's agent reads it and as the lead's chat shows it: the part's, its last words under what it is and where it stands. */
async function reportOf(projectId: string, id: string): Promise<Said | undefined> {
  const project = await getSession(projectId).catch(() => undefined);
  const m = project && memberOf(project, id);
  if (!m) return undefined;
  const part = agentDoc(await getSession(id));
  const turn = part.turns.at(-1);
  // Prefer the turn's preserved multi-pass answer so a short post-gate fix note does not hide the main report.
  const said =
    turn?.answered?.trim() ||
    wordsOf((await (await theHarness()).messages(id)).filter((x) => x.role === "assistant" && (x.metadata as { turn?: string } | undefined)?.turn === turn?.turn).at(-1));
  const report = said.length > REPORT_MOST ? `${said.slice(0, REPORT_MOST).replace(/\s+\S*$/, "")}…` : said;
  const failed = part.report && !part.report.ok ? ` Its last build failed: ${(part.report.error ?? "").split("\n")[0]}.` : "";
  const state = turn?.state && turn.state !== "completed" ? ` Its turn ended ${turn.state}${turn.error ? `: ${turn.error}` : ""}.` : turn?.details ? ` Notes from the checks: ${turn.details.split("\n").join("; ")}.` : "";
  const at = `at ${part.history.length ? `v${part.history.length}` : "no version yet"}.${failed}${state}`;
  const words = report || "(It said nothing.)";
  return {
    text: [`[Report from ${part.title ? `"${part.title}"` : m.name}, the ${m.role} part ${m.name} (document ${id}), ${at}]`, "", words].join("\n"),
    received: { from: { doc: id, kind: "report", name: part.title ?? m.name, about: `the ${m.role} part ${m.name}, ${at}` }, text: words },
  };
}

async function ended(id: string): Promise<void> {
  const projectId = briefed.get(id);
  if (!projectId || !(await documentExists(id))) return void briefed.delete(id);
  // A brief queued on a turn that ended before its agent read it starts a turn of its own (@platform/agent/turn/admit.ts sendQueued): that turn's end is the one reported.
  if (agentDoc(await getSession(id)).queued?.length) return;
  briefed.delete(id);
  const report = await reportOf(projectId, id);
  if (report) await wake(projectId, report);
}

async function rebuilt(r: Rebuilt): Promise<void> {
  const assembly = r.part.id === r.project;
  const who = r.part.title ? `"${r.part.title}"` : (r.part.name ?? "the assembly");
  const about = (sentence: string) => notice(r.part.id, assembly ? "The assembly" : (r.part.title ?? r.part.name ?? "A part"), sentence);
  if (r.outcome === "failed") return wake(r.project, about(`${assembly ? "The assembly" : who} no longer builds against ${r.changed.what}: ${r.error}. It keeps the version it had until it is fixed.`));
  if (r.outcome === "printed") return wake(r.project, about(`${who} is printed, so it keeps what it was printed against; ${r.changed.what} came since. Check that the print still fits, or make it again.`));
  if (!assembly) return;
  // The reference parts are the assembly's bought pieces: a printed part inside the case is what this is for.
  const inside = await piecesInside(await getSession(r.project)).catch(() => null);
  if (inside?.length) await wake(r.project, about(`The assembly, rebuilt against ${r.changed.what}, has pieces inside each other: ${describeOverlaps(inside)}. Decide which part gives way.`));
}

const listening = perProcess("leadListening", () => ({ done: false }));

/** Hear turns end and rebuilds happen, once per process. */
export function listenAsLead(): void {
  if (listening.done) return;
  listening.done = true;
  onTurn((id, running) => {
    if (running) return;
    void ended(id)
      .catch((e) => console.error(`[cad] could not report ${id} to its lead:`, e instanceof Error ? e.message : e))
      .finally(() => void retry().then(sendUnsent).catch((e) => console.error("[cad] could not start a waiting brief or report:", e instanceof Error ? e.message : e)));
  });
  onRebuilt((r) => void rebuilt(r).catch((e) => console.error(`[cad] could not tell ${r.project}'s lead of a rebuild:`, e instanceof Error ? e.message : e)));
}

/** Brief a part's agent (driver.ts registerBriefer). */
export async function brief(b: Briefing): Promise<Briefed> {
  if (!(await projectOf(b.part.id))) return { refused: "it is no part of a project" };
  return start(b);
}
