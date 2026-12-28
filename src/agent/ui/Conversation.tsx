import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { AudioLinesIcon, MessageSquareIcon, PanelLeftCloseIcon, PhoneOffIcon } from "lucide-react";
import { useCallback, useContext, useEffect, useMemo, useRef, useState, type Dispatch, type ReactNode, type SetStateAction } from "react";
import { Composer } from "@platform/chat/Composer.tsx";
import { useConversation } from "@platform/chat/useConversation.ts";
import { LimitNotice, pressing } from "@platform/chat/Limits.tsx";
import { catalogModels, ModelPicker, type Catalog } from "@platform/chat/ModelPicker.tsx";
import { offersResume, Transcript } from "./Transcript";
import { ContextNow, seconds, type TurnInfo, UsageLine } from "@platform/chat/Usage.tsx";
import { SignInNotice, unsignedOf, useAgentSetup } from "@platform/chat/Agents.tsx";
import { UsageButton } from "@platform/chat/Totals.tsx";
import { useAttachments } from "@platform/chat/attachments.ts";
import {
  builderOfModel,
  type AgentInfo,
  type AgentSetup,
  conversationPath,
  DEFAULT_PERMISSION_MODE,
  mediaLink,
  type PermissionDecision,
  type PermissionMode,
  type QuestionAnswers,
  queuedText,
  type Attached,
  type QueuedMessage,
  type Received,
  type VideoFrame,
} from "@platform/agent/protocol.ts";
import { attachmentsFrom, type Attachment } from "@platform/ui/attachments.ts";
import { Button } from "@platform/ui/button.tsx";
import { Resizer } from "@platform/ui/resizer.tsx";
import { cn } from "@platform/ui/utils.ts";
import type { CadView } from "../../cad/shared";
import type { Example } from "../../shared/examples";
import { openSettings } from "../../ui/account/settingsOpen";
import { CAD_REQUESTS } from "../../ui/cad/workbench";
import { CAD_PAGE_WORDS } from "../../ui/cad/words";
import { brand } from "../../shared/built";
import { answered, getJson, sendJson } from "@platform/ui/fetch.ts";
import { post } from "../../ui/state/fetch";
import { RAIL } from "../../ui/workbench/layout";
import type { Ask, Bench, Commands, Rail, RailModule } from "../../ui/workbench/rail";
import type { TurnAsked } from "../agent";
import { type ChatMessage, part } from "./cards";
import { doingOf, STILL } from "./doing";
import { Kept } from "./kept";
import { NextUp } from "./NextUp";
import { ConversationsMenu } from "@platform/chat/Conversations.tsx";
import { NoModelNotice } from "@platform/chat/NoModel.tsx";
import { AnswerNote } from "./NoteMenu";
import { PermissionPicker } from "@platform/chat/PermissionCard.tsx";
import { slashCommands } from "./slash";
import { useVoice } from "./useVoice";
import { VoiceBar } from "./VoiceBar";
import { Welcome } from "./Welcome";

/** A turn as returned by `/turns`, including CAD rendering timings (`document.ts`). */
type TurnShown = TurnInfo & { renderMs?: number; sweepMs?: number };

/**
 * Conversation rail beside the workbench (`src/ui/workbench/rail.ts`):
 * wires turn options (pointed faces, attached files, slash/button actions),
 * shared agent state (`Around`), transcript, composer, and model picker.
 */

const codingAgents = async (): Promise<AgentInfo[]> => (await getJson<{ agents: AgentInfo[] }>("/api/agent/coding-agents")).agents;

/** What a turn is asked with besides its words and pictures (runTurn): `asked` with what the stage says is pointed at. */
type TurnOptions = { display?: string; reference?: string; asked?: TurnAsked & Record<string, unknown>; videoFrames?: Record<string, VideoFrame[]>; queued?: string[]; received?: Received[]; written?: string };

/** A photo as the project keeps it: the JPEG the model is sent, under its own name with .jpg. */
async function photoFile(a: Attachment): Promise<File> {
  const name = a.name.replace(/\.[^.]*$/, "").trim().replace(/\s+/g, "-") || "photo";
  return new File([await (await fetch(a.dataUrl)).blob()], `${name}.jpg`, { type: "image/jpeg" });
}

/**
 * A value remembered in this browser under `key`, read once the page is in
 * the browser and again whenever another tab saves it. `read` makes the value
 * from what was stored, or undefined to keep what there is. Storage blocked
 * or garbled leaves the default; a value that could not be saved is still
 * used for this page.
 */
function useStored<T>(key: string, initial: T, read: (saved: unknown) => T | undefined): [T, (next: T) => void] {
  const [value, setValue] = useState(initial);
  useEffect(() => {
    const load = () => {
      try {
        const saved = read(JSON.parse(localStorage.getItem(key) ?? JSON.stringify(initial)));
        if (saved !== undefined) setValue(saved);
      } catch {
        // The default.
      }
    };
    load();
    const onStorage = (e: StorageEvent) => e.key === key && load();
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);
  const save = (next: T) => {
    setValue(next);
    try {
      localStorage.setItem(key, JSON.stringify(next));
    } catch {
      // Not remembered; still used for this page.
    }
  };
  return [value, save];
}

/** A list of names as stored (useStored's `read`): its strings, or nothing of anything that is no list. */
const names = (saved: unknown): string[] | undefined => (Array.isArray(saved) ? saved.filter((s): s is string => typeof s === "string") : undefined);

/**
 * The message box's words, kept in this browser per document until they are
 * sent (`<brand.id>.draft.<id>`), so a reload, or another document opened
 * meanwhile, loses nothing typed: the box kept them only while the page
 * did. The conversation itself is the server's, and never kept here. Read
 * as the box is first drawn, which is on its document: where the agent
 * runs, the page has one open from the start (src/routes/index.tsx
 * `useOpened`). An empty box keeps nothing. Storage blocked keeps them for
 * this page alone. The words of a message the page is still making ready
 * to go — its files on their way into the project — stay kept, before
 * anything written since, until it goes (`hold`): emptied from the box as
 * it was sent, a reload meanwhile, or a phone putting the tab away, lost
 * them with the message.
 */
function useDraft(sessionId: string | null): [string, Dispatch<SetStateAction<string>>, (words: string | null) => void] {
  const [input, setInput] = useState("");
  const [held, hold] = useState<string | null>(null);
  const key = sessionId && `${brand().id}.draft.${sessionId}`;
  /** The document whose draft has been read, after which the box is written down. */
  const [read, setRead] = useState<string | null>(null);
  useEffect(() => {
    hold(null);
    if (!key) {
      setInput("");
      setRead(null);
      return;
    }
    let kept = "";
    try {
      kept = localStorage.getItem(key) ?? "";
    } catch {
      // Nothing kept: start with an empty box for this document.
    }
    setInput(kept);
    setRead(key);
  }, [key]);
  useEffect(() => {
    if (!key || read !== key) return;
    const kept = held?.trim() ? (input.trim() ? `${held.trim()}\n${input}` : held) : input;
    try {
      if (kept) localStorage.setItem(key, kept);
      else localStorage.removeItem(key);
    } catch {
      // Not kept; still in the box.
    }
  }, [key, read, input, held]);
  return [input, setInput, hold];
}

/**
 * What the conversation keeps whichever document is open, as the person
 * moves from one to the next: the models that can answer, the MCP servers
 * and the web switches.
 */
function useKept(enabled: boolean) {
  const agentModels = useQuery({ queryKey: ["coding-agents"], queryFn: codingAgents, enabled });
  const refetchModels = () => agentModels.refetch().then(() => undefined);
  const setup = useAgentSetup(enabled);
  const catalog = useMemo((): Catalog | null => {
    const agents = agentModels.data ?? (agentModels.isError ? [] : undefined);
    if (!agents) return null;
    const offering = agents.filter((a) => a.models.length > 0);
    const first = offering.find((a) => !unsignedOf(setup.data, a.id)) ?? offering[0];
    return { default: first?.models[0]?.id ?? null, agents };
  }, [agentModels.data, agentModels.isError, setup.data]);
  const [favorites, saveFavorites] = useStored<string[]>(`${brand().id}.favorites`, [], names);
  const [permissionMode, savePermissionMode] = useStored<PermissionMode>(
    `${brand().id}.permissionMode`,
    DEFAULT_PERMISSION_MODE,
    (saved) => (saved === "ask" || saved === "auto-edits" || saved === "full-access" ? saved : undefined),
  );
  const refetchAgents = () => void agentModels.refetch();
  return { refetchModels, refetchAgents, catalog, setup, favorites, saveFavorites, permissionMode, savePermissionMode };
}

/** What the agent keeps around the workbench (kept.ts). */
export type KeptState = ReturnType<typeof useKept>;

/** Around the workbench, kept as the person moves between documents (`useKept`). */
function Around({ children, enabled = true }: { children: ReactNode; enabled?: boolean }) {
  const kept = useKept(enabled);
  return <Kept.Provider value={enabled ? kept : null}>{children}</Kept.Provider>;
}

/**
 * A read of the document's conversation, for a query: made here, holding the
 * document's id alone. A function made in the rail's render would hold all
 * that render held, the stage among it and through it the page the stage
 * drew, for as long as react-query keeps the query after the page lets go of
 * it (five minutes): a part left kept its whole workbench that long, and
 * every version of the part open kept its render's.
 */
const readOf =
  <T,>(sessionId: string, what: Parameters<typeof conversationPath>[1]) =>
  () =>
    getJson<T>(conversationPath(sessionId, what));

/** The conversation on the document open, made anew with the workbench for each document. */
function useRail({ sessionId, view, onScreen, waiting, documents, examples, openExample, openDocument, layout, setLayout, phone, pane, setPane, stage, showFile, showParams }: Bench): Rail {
  const { refetchModels, refetchAgents, catalog, setup, favorites, saveFavorites, permissionMode, savePermissionMode } = useContext(Kept)!;
  /** The builder a turn sent now runs on, by the model chosen when it is sent: read as the turn is sent, after the hook below has said which. */
  const builderNow = useRef("");
  /** The coding agent a message was not sent to for want of its sign-in, which the note above the box says. */
  const [unsigned, setUnsigned] = useState<AgentSetup | null>(null);
  /** Every agent turn on the document, with usage and how it ended; and one running elsewhere (another tab, another window). */
  const turnList = useQuery({ queryKey: ["turns", sessionId], queryFn: readOf<{ turns: TurnShown[] }>(sessionId!, "turns"), enabled: !!sessionId });
  const turns = turnList.data?.turns ?? [];
  const history = view?.history ?? [];
  const report = view?.report ?? null;

  /**
   * Document conversation state (`@platform/agent/conversationRoutes.ts`): saved model/effort,
   * locked builder, and queued messages, refreshed whenever `view.rev` moves.
   */
  const said = useQuery({
    queryKey: ["conversation", sessionId, view?.rev],
    queryFn: readOf<{ model?: string; effort?: string; builder?: string; queued: QueuedMessage[] }>(sessionId!, "conversation"),
    enabled: !!sessionId && !!view,
    placeholderData: keepPreviousData,
  });

  /** Active conversation state and SSE stream (`useConversation.ts`). */
  const conversation = useConversation<ChatMessage, TurnShown>(sessionId, {
    catalog,
    saved: { model: said.data?.model, effort: said.data?.effort },
    queued: said.data?.queued ?? [],
    turns: { list: turns, refetch: () => void turnList.refetch() },
    extraBody: () => ({ permissionMode }),
    words: { stopped: "Stopped here. Whatever was built before this stays in the document." },
    stored: brand().id,
  });
  const { messages, busy, running, lost, elsewhere, notice } = conversation;
  builderNow.current = /^acp\/[^/]+/.exec(conversation.answering)?.[0] ?? "";

  const [input, setInput, holdDraft] = useDraft(sessionId);
  const [focusComposer, setFocusComposer] = useState(0);
  const focusBox = () => setFocusComposer((n) => n + 1);

  const { list: attachments, add: addAttachments, remove: removeAttachment, clear: clearAttachments, sent: attachmentsSent, restore: restoreAttachments } = useAttachments();
  /** The attachments the stage's capture made (Capture viewport): pictures of the part, which stay out of the project. */
  const captures = useRef(new Set<string>());
  /** True while a photo or clip is being dragged over the panel, which highlights the drop target. */
  const [dragging, setDragging] = useState(false);

  /**
   * A model turn is one request but several versions. "Revert this turn"
   * goes back to the version before the first one the turn wrote; the
   * document's view says which turns can, and which are back there already.
   */
  const turnState = (turn?: string): { first: number; reverted: boolean } | null => (turn && view?.turnVersions[turn]) || null;
  const revertTurn = async (turn: string) => {
    const state = turnState(turn);
    if (!sessionId || busy || !state) return;
    await post(sessionId, { op: "revertTurn", turn });
  };

  /**
   * Pastes, drops and picks still being made ready (attachmentsFrom: a
   * photo downscaled, a video read whole), which the message waits for: sent
   * meanwhile, it went without them, and they came into the emptied box as
   * the next message's.
   */
  const [reading, setReading] = useState(0);
  const attach = useCallback(
    async (found: Promise<{ attached: Attachment[]; refused: string[] }>) => {
      setReading((n) => n + 1);
      try {
        const { attached, refused } = await found;
        addAttachments(attached);
        if (refused.length) notice(`Could not attach ${refused.join(" ")}`);
      } catch (err) {
        notice(`Could not attach that: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setReading((n) => n - 1);
      }
    },
    [notice],
  );

  // Paste is the gesture people actually use for "here, look at this", and it
  // should work wherever the cursor happens to be, not only inside the box:
  // a picture, and a file copied where files are kept, a drawing's PDF or a
  // STEP, as a drop or the picker takes them. A dropped file goes the same
  // way, from anywhere on the page; the browser would otherwise open it in
  // place of the app.
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const d = e.clipboardData;
      if ([...(d?.items ?? [])].some((i) => i.kind === "file")) {
        e.preventDefault();
        void attach(attachmentsFrom(d));
      }
    };
    const onDragOver = (e: DragEvent) => {
      if (e.dataTransfer?.types.includes("Files")) e.preventDefault();
    };
    const onDrop = (e: DragEvent) => {
      if (!e.dataTransfer?.types.includes("Files")) return;
      e.preventDefault();
      void attach(attachmentsFrom(e.dataTransfer));
    };
    window.addEventListener("paste", onPaste);
    window.addEventListener("dragover", onDragOver);
    window.addEventListener("drop", onDrop);
    return () => {
      window.removeEventListener("paste", onPaste);
      window.removeEventListener("dragover", onDragOver);
      window.removeEventListener("drop", onDrop);
    };
  }, [attach]);

  /** Nothing offers a model: no installed coding agent has models ready. */
  const noModel = catalog !== null && catalogModels(catalog).length === 0;
  /**
   * Where the turn would run on a coding agent the setup says is installed
   * and not signed in, the message is not sent: the note above the box says
   * so, with Sign in, rather than the agent's error after it starts.
   */
  const unsignedNow = async (): Promise<boolean> => {
    if (!builderNow.current || (setup.data && !unsignedOf(setup.data, builderNow.current))) return setUnsigned(null), false;
    const now = unsignedOf((await setup.refetch()).data, builderNow.current);
    setUnsigned(now ?? null);
    return !!now;
  };
  // The note goes once the turn would run elsewhere, or the agent is signed in.
  useEffect(() => {
    if (unsigned && !unsignedOf(setup.data, builderNow.current)) setUnsigned(null);
  }, [setup.data, conversation.answering]);
  /** Opens Settings on the coding agents section. */
  const openAgents = () => openSettings("agents");
  /** The window of the next message's coding agent that it runs into, used up or nearly, as the agent last said (Limits.tsx): said above the message box while nothing runs. */
  const nextAgent = catalog?.agents?.find((a) => a.id === builderNow.current);
  const nextLimit = !busy && nextAgent ? pressing(nextAgent.limits) : undefined;
  const limitNext = nextAgent && nextLimit ? { agent: nextAgent.name, limit: nextLimit } : undefined;
  // A turn that ended may have heard its agent's windows anew: the picker and the note read them again.
  const wasBusy = useRef(busy);
  useEffect(() => {
    if (wasBusy.current && !busy) refetchAgents();
    wasBusy.current = busy;
  }, [busy]);

  /**
   * Runs one agent turn on a message: its words and pictures, and what else
   * the turn is asked with — what was pointed at, files added, Resume — which
   * the server puts into words for the model (agent.ts prepare), with what
   * the stage sends with every turn (its `body`: the viewport's section
   * plane). `display` is what the transcript shows where that is not the
   * words themselves. With `ready`, the message shows at once and goes with
   * what it gives once the page's work for it is done, which Stop calls off;
   * false when it was taken back instead.
   */
  const runTurn = (text: string, files: Attached[], o: TurnOptions = {}, ready?: (stop: AbortSignal) => Promise<TurnOptions>) => {
    if (noModel) return openAgents(), Promise.resolve(false);
    const options = (t: TurnOptions) => ({
      display: t.display,
      reference: t.reference,
      queued: t.queued,
      received: t.received,
      written: t.written,
      body: { asked: t.asked, ...(t.videoFrames ? { videoFrames: t.videoFrames } : {}), ...stage.current?.body() },
    });
    return conversation.send(text, files, options(o), ready && ((stop) => ready(stop).then(options)));
  };

  /** Messages queued on the server while a turn runs, oldest first. */
  const queued = said.data?.queued ?? [];

  /**
   * The box's words while the model works, queued on the server: the model
   * reads them after its current step, and when the turn ends first the
   * server starts the next turn from them, tab open or not. They name the
   * turn they were written during, with the settings a message goes with,
   * so the server can tell one that ended meanwhile. The box is emptied once
   * the server has them, unless the person has typed on since.
   */
  const queueMessage = async () => {
    if (reading) return;
    const text = input.trim();
    if (await conversation.queue(text)) setInput((now) => (now.trim() === text ? "" : now));
  };
  /** Take a queued message off the queue: back into the box to edit, before what is there, or dropped. Gone already means a step handed it over. */
  const unqueue = async (id: string, edit: boolean) => {
    const back = await conversation.unqueue(id);
    if (edit && back) setInput((now) => (now.trim() ? `${back}\n${now}` : back));
  };

  /** Ctrl+Enter: while the model works, Stop — what it built stays — then the box as it is once the turn has ended, words typed meanwhile too, after whatever is still queued, as the next turn at once. */
  const sendNow = async () => {
    if (!busy) return void send();
    if (reading || (!input.trim() && attachments.length === 0 && queued.length === 0)) return;
    const queue = await conversation.interrupt();
    await sending.current(queue);
  };

  /**
   * The box as the next turn: anything still queued first, then its words,
   * its pictures and files, and what is pointed at. The box empties and the
   * message shows at once; what has to happen before the turn can start
   * happens after, while the message waits (runTurn's `ready`). What is
   * pointed at is the stage's (Bench `stage`, src/ui/cad/stage.tsx).
   *
   * Files and photos go into the project first, as a version of their own,
   * so the turn starts with them there: a photo is then a file the agent can
   * mark on a measuring sheet or read again, as well as a picture in the
   * message. A capture of the viewport is the part itself, and a video too
   * big to keep; both go only to the model. Nothing sent replaces a file a
   * message named before (`unique`); until they are, its words stay kept in
   * this browser for a reload (useDraft `hold`). When they cannot be added, or Stop
   * comes first, the message is taken back: its words, attachments and faces
   * return to the box, the reason in the transcript.
   */
  const send = async (queue: QueuedMessage[] = queued) => {
    const text = input.trim();
    const sketchOnly = !onScreen && !!stage.current?.pointing.drawn;
    if (!text && attachments.length === 0 && queue.length === 0 && !sketchOnly) return;
    if (!sessionId || reading) return;
    // Before the box is emptied: nothing is sent, and the words stay.
    if (noModel) return openAgents();
    if (await unsignedNow()) return;
    const forProject = attachments.filter((a) => (a.kind === "file" && a.file) || (a.kind === "image" && !captures.current.has(a.id)));
    const media = attachments
      .filter((a) => a.kind !== "file")
      .map((a) => ({ url: a.dataUrl, label: a.label, ...(a.kind === "video" ? { name: a.name } : {}) }));
    const frameEntries = attachments.filter((a) => a.kind === "video" && a.frames?.length).map((a) => [a.label, a.frames!] as const);
    const videoFrames = frameEntries.length ? Object.fromEntries(frameEntries) : undefined;
    const p = stage.current?.pointing;
    const chip = p?.chips.map((c) => c.words) ?? [];
    const reference = chip.length ? chip.join(" · ") : undefined;
    const pointed = p?.asked ?? {};
    // The queued messages ride in it, by id, so the server lets them go as the turn starts.
    const words = queuedText([...queue.map((q) => q.text), text]) || (sketchOnly ? "Build this part from my sketch." : "");
    // One another document sent shows as its own card, the person's words alone in their bubble (@platform/chat/Received.tsx).
    const received = queue.flatMap((q) => (q.received ? [q.received] : []));
    const own = received.length ? queuedText([...queue.filter((q) => !q.received).map((q) => q.text), text]) : words;
    const ids = { ...(queue.length ? { queued: queue.map((q) => q.id) } : {}), ...(received.length ? { received } : {}), written: text };
    // Each named as the text names it: "[Image #1] assets/shower-head.jpg" once it is in the project.
    const listed = (said: string, named: string[]) => (named.length ? `${own}${own ? "\n\n" : ""}${said} to the project: ${named.join(", ")}` : undefined);
    const back = { input, attachments, pointed: p?.keep(), captures: [...captures.current] };
    /** Why the message was taken back, where something other than Stop did it. */
    let failed: string | undefined;
    /** Taken back: what was written goes back in the box, before anything written since, with its attachments and what was pointed at. */
    const giveBack = () => {
      holdDraft(null);
      setInput((now) => (now.trim() ? `${back.input.trim()}\n${now}` : back.input));
      restoreAttachments(back.attachments);
      for (const id of back.captures) captures.current.add(id);
      back.pointed?.();
      if (failed) notice(failed);
    };

    setInput("");
    clearAttachments();
    captures.current.clear();
    p?.clear();
    if (!forProject.length) {
      if (await runTurn(words, media, { reference, asked: { ...pointed, added: [] }, ...(videoFrames ? { videoFrames } : {}), ...(received.length ? { display: own } : {}), ...ids })) attachmentsSent();
      else giveBack();
      return;
    }
    // Its words stay kept in this browser until it goes, the files on their way.
    holdDraft(back.input);
    /** What has to happen before the turn can start, called off by Stop (`stop`): the files. Stopped, it changes nothing more — no upload, and what is pointed at, given back, stays. */
    const ready = (stop: AbortSignal) =>
      (async (): Promise<TurnOptions> => {
        const form = new FormData();
        form.set("dir", "assets");
        form.set("unique", "1");
        for (const a of forProject) form.append("file", a.file ?? (await photoFile(a)));
        stop.throwIfAborted();
        const r = await answered<{ ok: boolean; paths?: string[]; error?: string }>(fetch(`/api/session/${sessionId}/files`, { method: "POST", body: form, signal: stop }), { ok: false });
        stop.throwIfAborted();
        if (!r.ok) throw new Error(`Could not add ${forProject.map((a) => a.name).join(", ")} to the project: ${r.error ?? "the server did not answer"}`);
        const added = r.paths ?? [];
        const named = forProject.map((a, i) => `${a.label} ${added[i] ?? a.name}`);
        // It goes now: the server keeps it from here.
        holdDraft(null);
        return { display: listed("Added", named), reference, asked: { ...pointed, added: named }, ...(videoFrames ? { videoFrames } : {}), ...ids };
      })().catch((err: unknown) => {
        // Whatever stopped it is said in the transcript: only Stop takes a message back without a reason.
        if (!stop.aborted) failed = err instanceof Error ? err.message : String(err);
        throw err;
      });
    if (await runTurn(words, media, { display: listed("Adding", forProject.map((a) => `${a.label} ${a.name}`)), reference, ...(videoFrames ? { videoFrames } : {}), ...ids }, ready)) attachmentsSent();
    else giveBack();
  };
  /** The box's send as the page is drawn now, for what sends after a wait (sendNow): the box as it is then, not as it was. */
  const sending = useRef(send);
  sending.current = send;

  /** Bring the conversation into view, where a turn or a draft is followed. */
  const showChat = () => {
    if (phone) setPane("rail");
    else if (!layout.chatOpen) setLayout({ chatOpen: true });
  };

  const version = history.length;
  const failed = report?.ok === false;
  const example = view?.example ? examples.find((e) => e.id === view.example) : undefined;

  /** What the conversation says is unfinished, and Continue or Resume under it, which /continue runs too. */
  const draft = !busy && !elsewhere && view?.draft ? "The last turn left unfinished work in the workspace that was not built. Continue picks it up; an edit in the panel drops it." : undefined;
  const interruptedTurn = !busy && !elsewhere && ["interrupted", "error", "stopped", "timeout", "incomplete"].includes(turns.at(-1)?.state ?? "");
  const resume = () => runTurn("", [], { display: "Carry on from where you stopped.", asked: { resume: true } });
  /** Whether each request a button asks has anything to ask of the document, as it judges it (workbench.tsx `PageRequest` useOffered): every one's, each time, in the page's order. */
  const offers = new Map(CAD_REQUESTS.map((r) => [r.name, r.useOffered(view)]));
  /** The last turn that changed the document, while its "revert this turn" would still take it back. */
  const lastTurn = Object.entries(view?.turnVersions ?? {}).at(-1);
  const built = !!sessionId && onScreen;

  /** Words that are the person's as they stand (a tab's Change), as a message of their own: what is written in the box stays there, and what is pointed at goes with it. While the model works they are queued for its next step. */
  const say = async (words: string) => {
    if (busy) return void conversation.queue(words);
    if (noModel) return openAgents();
    const giveBack = () => setInput((now) => (now.trim() ? `${words}\n${now}` : words));
    if (await unsignedNow()) return giveBack();
    const p = stage.current?.pointing;
    const reference = p?.chips.map((c) => c.words).join(" · ") || undefined;
    const pointed = p?.asked ?? {};
    const back = p?.keep();
    p?.clear();
    if (await runTurn(words, [], { reference, asked: { ...pointed, added: [] }, written: words })) return;
    giveBack();
    back?.();
  };

  /**
   * A button of the workbench's: Fix and a request that does not take words
   * ("Optimize for AMS printing") each start a turn, with no words of the
   * page's, the server wording them (agent.ts prepare), or with the button's
   * own (`text`: a suggested study); one that waits for the person's (the
   * BOM's /shop) puts its command in the box; the rest put their words there,
   * a measurement after what is written, or send them (`send`).
   */
  const ask = (a: Ask) => {
    if ("words" in a) {
      if (a.send && !elsewhere) {
        // On a phone the person stays with the tab they asked from, whose stage says what the agent is at.
        if (!phone) showChat();
        return void say(a.words);
      }
      if (a.add) {
        setInput((t) => `${t}${t && !t.endsWith("\n") ? "\n" : ""}${a.words} `);
        showChat();
        focusBox();
        return;
      }
      setInput(a.words);
      focusBox();
    } else if (a.request === "fix") {
      const problems = view?.problems ?? 0;
      void runTurn("", [], { display: `${problems === 1 ? "Fix the problem" : `Fix all ${problems} problems`} the checks flag on version #${version}`, asked: { fix: true } });
    } else {
      const request = CAD_REQUESTS.find((r) => r.name === a.request);
      if (request?.fills && !a.text) {
        setInput(`/${request.name} `);
        focusBox();
      } else if (request) {
        void runTurn(a.text ?? "", [], { display: request.display(a.text ?? ""), asked: { [request.name]: true } });
      }
    }
    showChat();
  };

  const answerPermission = async (id: string, decision: PermissionDecision): Promise<boolean> => {
    if (!sessionId) return false;
    const res = await sendJson(conversationPath(sessionId, "permission"), { id, decision });
    return res.ok;
  };

  const answerQuestion = async (id: string, answer: { answers: QuestionAnswers } | { skip: true }): Promise<string | null> => {
    if (!sessionId) return "This conversation is gone.";
    const res = await sendJson(conversationPath(sessionId, "question"), { id, ...answer });
    if (res.ok) return null;
    if (res.status === 404) return "That question is no longer waiting for an answer.";
    return ((await res.json().catch(() => null)) as { error?: string } | null)?.error ?? "Could not send your answer. Try again.";
  };

  /** The part's conversation going on, as the server lists it. */
  const conversationNow = conversation.conversations.find((c) => c.current);
  /** Builder locked to the current non-empty conversation (ACP agent id). */
  const lockedBuilder = said.data?.builder ?? conversationNow?.builder ?? (messages.length ? builderOfModel(messages.find((m) => m.metadata?.model)?.metadata?.model ?? conversation.answering) : undefined);
  /** Whether the currently selected coding agent offers full-duplex live voice mode. */
  const supportsVoice = Boolean(nextAgent?.realtimeVoice);
  const voice = useVoice({
    sessionId,
    enabled: supportsVoice && !noModel && !elsewhere,
    model: conversation.answering,
    effort: conversation.effort,
    permissionMode,
    busy,
    conversationId: conversationNow?.id ?? "",
    onMessagesChanged: () => {
      void conversation.refresh();
      void conversation.listConversations();
    },
  });
  const toggleVoice = async () => {
    if (voice.active) {
      await voice.stop();
      return;
    }
    if (!sessionId || busy || elsewhere || noModel || reading > 0) return;
    if (await unsignedNow()) return;
    await voice.start();
  };

  const newConversation = async () => {
    await voice.stop();
    return conversation.newConversation();
  };
  const openConversation = async (id: string) => {
    await voice.stop();
    return conversation.openConversation(id);
  };

  const aside = (commands: Commands) => {
    /** A picture of what the stage shows, which the message box's capture attaches. */
    const picture = stage.current?.picture;
    const slash = slashCommands(
      {
        ...commands,
        // Each request a button asks, while the document has something to ask it of (/shop, /ams).
        ...Object.fromEntries(CAD_REQUESTS.map((r) => [r.name, view && built && !failed && !voice.active && !busy && !elsewhere && !waiting && offers.get(r.name) ? (text: string) => runTurn(text, [], { display: r.display(text), asked: { [r.name]: true } }) : undefined])),
        "adversarial-review": built && !failed && !voice.active && !busy && !elsewhere && !waiting ? (focus) => runTurn(focus, [], { display: `Adversarial review of version #${version}${focus ? `: ${focus}` : ""}`, asked: { review: true } }) : undefined,
        // A problem is worth reporting whatever state the part is in, a failed build most of all.
        bug: sessionId && !voice.active && !busy && !elsewhere ? (said) => runTurn(said, [], { display: `Report a problem with ${brand().name}${said ? `: ${said}` : ""}`, asked: { bug: true } }) : undefined,
        undo: commands.undo && !voice.active && !busy ? commands.undo : undefined,
        redo: commands.redo && !voice.active && !busy ? commands.redo : undefined,
        revert: lastTurn && !lastTurn[1].reverted && !voice.active && !busy ? () => void revertTurn(lastTurn[0]) : undefined,
        continue: !voice.active && offersResume({ messages, status: conversation.shown, interruptedTurn, draft, waiting }) ? resume : undefined,
        clear: sessionId && !busy && !elsewhere && (conversationNow?.turns || conversationNow?.builder) ? newConversation : undefined,
      },
    );
    return (
      <>
        <aside
          aria-label="Conversation"
          className={cn("flex min-h-0 min-w-0 flex-col bg-surface transition-colors", dragging && "bg-primary/5 ring-2 ring-primary/40 ring-inset", phone ? (pane === "rail" ? "flex-1" : "hidden") : layout.chatOpen ? "shrink-0" : "hidden")}
          style={phone ? undefined : { width: layout.chatWidth }}
          onDragLeave={() => setDragging(false)}
          onDragOver={(e) => {
            e.preventDefault();
            setDragging(true);
          }}
          // The window takes the drop (above); this only clears the highlight.
          onDrop={() => setDragging(false)}
        >
          {/* The conversation's menu on a phone too, in a slimmer header: the Chat tab has no other way to a new conversation or an earlier one. */}
          {(!phone || sessionId) && (
            <div className={cn("flex shrink-0 items-center gap-2 border-border border-b px-3", phone ? "h-10" : "h-12")}>
              <ConversationsMenu conversations={conversation.conversations} noun={view?.members ? "project" : "part"} disabled={!sessionId || busy || elsewhere || !!running} onNew={() => void newConversation()} onOpen={(id) => void openConversation(id)} onShow={() => void conversation.listConversations()} />
              <span className="flex-1" />
              {!phone && (
                <Button size="icon" variant="ghost" onClick={() => setLayout({ chatOpen: false })} title="Hide the conversation" aria-label="Hide the conversation">
                  <PanelLeftCloseIcon />
                </Button>
              )}
            </div>
          )}
          <Transcript
            error={conversation.error}
            messages={messages}
            onResume={voice.active ? undefined : resume}
            draft={draft}
            waiting={waiting}
            onRevertTurn={(turn) => void revertTurn(turn)}
            status={conversation.shown}
            turnState={voice.active ? () => null : turnState}
            // The welcome is for a document with nothing built yet: a built one's empty conversation, a new one or one from a tool's build, shows nothing, nor does one still loading.
            empty={version > 0 || (sessionId && !view) ? null : <Welcome newcomer={documents.length === 0} project={!!view?.members} partOf={view?.partOf} onSuggestion={(text) => { setInput(text); focusBox(); }} examples={examples} onOpenExample={(id) => void openExample(id)} />}
            part={part}
            media={sessionId ? mediaLink(sessionId) : undefined}
            onPermission={sessionId ? answerPermission : undefined}
            onQuestion={sessionId ? answerQuestion : undefined}
            words={{ resume: "Resume the build" }}
            openDocument={openDocument}
            here={sessionId}
            intro={example && messages.length === 0 ? <ExampleIntro example={example} noModel={noModel} phone={phone} inspectorOpen={layout.inspectorOpen} onOpenParameters={showParams} /> : undefined}
            usage={(turn) => {
              const info = turn ? turns.find((t) => t.turn === turn) : undefined;
              return info ? <UsageLine info={info} /> : null;
            }}
            interruptedTurn={interruptedTurn}
            actions={sessionId ? (picked) => <AnswerNote sessionId={sessionId} project={view?.project} picked={picked} busy={busy || !!running} onOpen={showFile} /> : undefined}
          />
          <Composer
            attachments={attachments}
            busy={busy}
            canSend={!elsewhere && !voice.active && (input.trim().length > 0 || attachments.length > 0 || queued.length > 0 || (!onScreen && !!stage.current?.pointing.drawn)) && !reading}
            reading={reading > 0}
            chips={(stage.current?.pointing.chips ?? []).map((c) => ({ key: c.key, className: c.className, label: c.label, title: c.title, onRemove: c.remove }))}
            commands={slash}
            queued={queued}
            onQueue={() => void queueMessage()}
            onSendNow={() => void sendNow()}
            onEditQueued={(id) => void unqueue(id, true)}
            onRemoveQueued={(id) => void unqueue(id, false)}
            openDocument={openDocument}
            here={sessionId}
            model={
              <ModelPicker
                value={conversation.model}
                catalog={catalog}
                disabled={busy}
                onChange={conversation.chooseModel}
                onOpen={refetchModels}
                favorites={favorites}
                onFavorites={saveFavorites}
                lockedBuilder={lockedBuilder}
                onNewConversation={async (id) => {
                  if (await newConversation()) conversation.chooseModel(id);
                }}
                {...(noModel ? {} : { effort: { levels: conversation.levels, value: conversation.effort, onChange: conversation.chooseEffort, title: "How hard the model thinks before it answers: higher is slower and costs more, and gets harder parts right" } })}
                onAgents={openAgents}
                setup={setup.data}
              />
            }
            permission={<PermissionPicker value={permissionMode} onChange={savePermissionMode} disabled={busy} />}
            voice={
              supportsVoice ? (
                <Button
                  aria-label={voice.active ? "Stop voice mode" : "Start voice mode"}
                  aria-pressed={voice.active}
                  className="size-8 rounded-full"
                  disabled={!voice.active && (!sessionId || busy || elsewhere || noModel || reading > 0)}
                  onClick={() => void toggleVoice()}
                  size="icon"
                  title={voice.active ? "End live voice mode (Esc)" : "Start live voice mode"}
                  type="button"
                  variant={voice.active ? "destructive" : "ghost"}
                >
                  {voice.active ? <PhoneOffIcon className="size-4" /> : <AudioLinesIcon className="size-4" />}
                </Button>
              ) : undefined
            }
            usage={
              <UsageButton
                turns={turns}
                noun={view?.members ? "project" : "part"}
                extra={`rendering ${seconds(turns.reduce((a, t) => a + (t.renderMs ?? 0) + (t.sweepMs ?? 0), 0))}`}
              />
            }
            context={<ContextNow turns={turns.filter((t) => (t.conversation ?? "") === (conversationNow?.id ?? ""))} />}
            notice={
              <>
                <VoiceBar
                  agentName={nextAgent?.name}
                  audio={voice.audio}
                  error={voice.error}
                  level={voice.level}
                  muted={voice.muted}
                  onDismiss={voice.dismiss}
                  onStop={() => void voice.stop()}
                  onToggleMute={voice.toggleMute}
                  phase={voice.phase}
                  transcripts={voice.transcripts}
                  work={voice.work}
                />
                {
                  elsewhere && !busy ? (
                    <div className="rounded-lg border border-info/30 bg-info/10 px-3 py-2 text-meta text-foreground" role="status">
                      {lost ? "The connection to the model's answer dropped; the model carries on, and its answer appears here again once the page reconnects." : "The model is working on this document from another tab or window."} Its changes appear here as it builds; you can send once it has finished.
                      {running && <UsageLine info={running} />}
                    </div>
                  ) : unsigned ? (
                    <SignInNotice agent={unsigned} action="Build" onSignIn={() => (setUnsigned(null), openAgents())} />
                  ) : limitNext ? (
                    <LimitNotice agent={limitNext.agent} limit={limitNext.limit} />
                  ) : noModel ? (
                    <NoModelNotice
                      lookAgain={refetchModels}
                      problems={(catalog?.agents ?? []).flatMap((a) => (a.problem ? [a.problem] : []))}
                      onAgents={openAgents}
                      agents={setup.data?.length ? setup.data.map((a) => a.name) : undefined}
                      offlineNote="Editing, checks, and exports still work without one."
                    />
                  ) : undefined
                }
                {view && built && !failed && !busy && !elsewhere && !waiting && !voice.active && (
                  <NextUp
                    view={view as CadView}
                    asks={!noModel}
                    open={(tab) => {
                      stage.current?.open(tab);
                      setPane("model");
                    }}
                    ask={ask}
                  />
                )}
              </>
            }
            onAttach={(files) => void attach(attachmentsFrom({ files }))}
            onDraw={commands.draw}
            capture={
              picture && {
                label: CAD_PAGE_WORDS.pictures.capture,
                onCapture: () =>
                  void attach(
                    picture()
                      .then((file) => (file ? attachmentsFrom({ files: [file] }) : { attached: [], refused: [] }))
                      .then((got) => {
                        for (const a of got.attached) captures.current.add(a.id);
                        return got;
                      }),
                  ),
              }
            }
            words={{
              placeholder: view?.members ? "Describe the project, drop a photo, or type / for commands…" : view?.partOf ? "Describe this part, drop a photo, or type / for commands…" : "Describe a part, drop a photo, or type / for commands…",
              send: "Build",
              add: CAD_PAGE_WORDS.conversation.add,
              file: (name) => `${name}: added to the project's files when this is sent`,
            }}
            focusKey={focusComposer}
            onChange={setInput}
            onRemoveAttachment={removeAttachment}
            onSend={() => !busy && void send()}
            onStop={() => void conversation.stop()}
            stopping={conversation.stopping}
            value={input}
          />
        </aside>
        {!phone && layout.chatOpen && <Resizer edge="left" label="Conversation width" width={layout.chatWidth} min={RAIL.min} max={RAIL.max} fallback={RAIL.chat} onWidth={(w) => setLayout({ chatWidth: w })} />}
      </>
    );
  };

  const last = messages.at(-1);
  const doing = useMemo(() => (busy ? doingOf(last) : elsewhere ? { said: STILL, writing: "" } : undefined), [busy, elsewhere, last]);

  return {
    busy,
    elsewhere,
    doing,
    answering: conversation.shown === "streaming",
    onEvent: conversation.onEvent,
    ask,
    aside,
  };
}

/**
 * What an example document is, above its (empty) conversation: the request it
 * answers, said to be a written example rather than a live turn, one thing to
 * try, and the checks it is held to.
 */
function ExampleIntro({ example, noModel, phone, inspectorOpen, onOpenParameters }: { example: Example; noModel: boolean; phone: boolean; inspectorOpen: boolean; onOpenParameters: () => void }) {
  return (
    <section className="space-y-3 rounded-lg border border-border bg-surface-2 p-4">
      <div>
        <p className="font-medium text-dim text-meta">Example</p>
        <h2 className="font-semibold text-foreground text-title">{example.title}</h2>
        <p className="mt-1 text-body text-muted-foreground">{example.description}</p>
      </div>
      <div>
        <p className="font-medium text-dim text-meta">The kind of request it answers</p>
        <p className="text-body text-foreground">“{example.prompt}”</p>
        <p className="mt-0.5 text-dim text-meta">Written with {brand().name}'s examples, not generated in this document.</p>
      </div>
      <div className="rounded-md bg-primary/10 p-3">
        <p className="font-medium text-body text-foreground">Try this</p>
        <p className="text-body text-muted-foreground">
          {example.suggestion}. Parameters are {phone ? "under Program" : inspectorOpen ? "on the right" : "in the Parameters panel"}; Undo puts any change back.
        </p>
        {!phone && !inspectorOpen && (
          <Button size="xs" variant="outline" className="mt-2" onClick={onOpenParameters}>
            Open Parameters
          </Button>
        )}
      </div>
      <div>
        <p className="font-medium text-dim text-meta">Checked for every example</p>
        <ul className="mt-0.5 list-disc space-y-0.5 pl-5 text-body text-muted-foreground">
          {example.checks.map((c) => (
            <li key={c}>{c}</li>
          ))}
        </ul>
      </div>
      <p className="text-meta text-muted-foreground">{noModel ? "Editing, checks and exports work without a model. To ask for changes in words, set one up (see below)." : "Ask the model for a change below, or turn the parameters yourself."}</p>
    </section>
  );
}

const rail: RailModule = {
  name: "conversation",
  tab: (
    <>
      <MessageSquareIcon className="size-4" />
      Chat
    </>
  ),
  Around,
  useRail,
};
export default rail;
