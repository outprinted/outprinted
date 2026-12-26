import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import { navigate, useLocation } from "../router";
import { BoxesIcon, CircleAlertIcon, PencilIcon, SlidersHorizontalIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@platform/ui/button.tsx";
import { ConfirmDialog } from "@platform/ui/dialog.tsx";
import { Resizer } from "@platform/ui/resizer.tsx";
import { LinkedFiles } from "@platform/ui/Response.tsx";
import { Tabs } from "@platform/ui/tabs.tsx";
import { Toast } from "@platform/ui/toast.tsx";
import { cn } from "@platform/ui/utils.ts";
import { once } from "@platform/shared/process.ts";
import { brand } from "../shared/built";
import { exportPath } from "../shared/exports";
import { randomUuid } from "@platform/shared/uuid.ts";
import { doorAhead, useDoor } from "../ui/account/door";
import { SettingsButton, SettingsDialog } from "../ui/account/Settings";
import { SetupScreen } from "../ui/account/Setup";
import { UpdateButton } from "../ui/account/Updates";
import { EXAMPLES } from "../ui/cad/build123d";
import { useSpotAsked } from "../ui/cad/spot";
import type { StageHandle } from "../ui/cad/stage";
import { CAD_COMMANDS, CAD_TABS, CAD_WAIT } from "../ui/cad/workbench";
import { readAhead, useDocument } from "../ui/state/document";
import { fileUrl, linkedPath } from "../ui/state/files";
import { answered, getJson, sendJson } from "@platform/ui/fetch.ts";
import { post } from "../ui/state/fetch";
import { movedOn } from "../ui/state/history";
import { useStates } from "../ui/state/states";
import { AppBar, deleteSaid, nameOf, type BuildState, type DocumentSummary } from "../ui/workbench/AppBar";
import { CheckSummary } from "../ui/workbench/CheckSummary";
import { useOwnAgent } from "../ui/workbench/copy";
import { ExportMenu, openedExport, openerLink } from "../ui/workbench/ExportMenu";
import { openFile } from "../ui/workbench/FileView";
import { CAD_EXPORTS, CAD_OPENERS } from "../ui/workbench/exports";
import { Inspector, type InspectorTab } from "../ui/workbench/Inspector";
import { RAIL, useLayout } from "../ui/workbench/layout";
import { Kits } from "../ui/workbench/Kits";
import { NotRunning } from "../ui/workbench/NotRunning";
import { OpenShared } from "../ui/workbench/OpenShared";
import { PartOfSaid } from "../ui/workbench/Parts";
import { changeParts } from "../ui/workbench/LinkName";
import { Publish } from "../ui/workbench/Publish";
import { PublishKit } from "../ui/workbench/PublishKit";
import type { Commands, Pane, Rail, RailModule } from "../ui/workbench/rail";
import { openSiteDialog, useSiteDialog } from "../ui/workbench/siteDialogs";
import { Unopened } from "../ui/workbench/Unopened";

const loadStage = once(() => import("../ui/cad/stage"));
const loadRail = once(() => import("../agent/ui/Conversation").then((m) => m.default));

/** The document an address names, from its URL search string. */
const sessionOf = (search: string): string | undefined => {
  const named = new URLSearchParams(search).get("session");
  return named || undefined;
};

type HomeLoaded = {
  rail: Awaited<ReturnType<typeof loadRail>>;
  stage: Awaited<ReturnType<typeof loadStage>>;
};

let cachedHome: HomeLoaded | undefined;

/**
 * Loads the agent conversation rail and CAD stage as the page opens,
 * prefetches the named `?session=` document (`readAhead`), and waits for
 * `/api/mcp-door` (`doorAhead`) so Settings' agent toggle applies before paint.
 */
const loadHome = once(async (): Promise<HomeLoaded> => {
  const stageLoaded = loadStage();
  const named = sessionOf(window.location.search);
  if (named) readAhead(named, async () => (await stageLoaded).fetchMesh);
  const [rail, stage] = await Promise.all([loadRail(), stageLoaded]);
  await doorAhead();
  return (cachedHome = { rail, stage });
});

/** Root workbench page (`/`), waiting on `loadHome` before first paint. */
export function HomePage() {
  const [loaded, setLoaded] = useState<HomeLoaded | undefined>(() => {
    if (!cachedHome) void loadHome();
    return cachedHome;
  });
  useEffect(() => {
    if (loaded) return;
    let alive = true;
    void loadHome().then((r) => {
      if (alive) setLoaded(r);
    });
    return () => {
      alive = false;
    };
  }, [loaded]);
  if (!loaded) return null;
  return <Home loaded={loaded} />;
}

/** Follows a link as clicking it would: a download, or Bambu Studio's own link. */
function follow(href: string, download = false) {
  const a = document.createElement("a");
  a.href = href;
  if (download) a.download = "";
  a.click();
}

/** The document the page has open (`useOpened`), and navigation between documents. */
interface Opened {
  /** The open document's id: from `?session=` or generated locally for the history step. */
  id: string;
  /** Stable workbench key across `addressed` so in-flight turns continue undisturbed. */
  key: string;
  /** Whether the URL explicitly names `?session=`. */
  named: boolean;
  /** Opens the document with this id, or starts a fresh one on `null`. */
  open: (id: string | null) => void;
  /** Promotes a nameless step's document into `?session=` once it has content, keeping its `key`. */
  addressed: (id: string) => void;
}

/**
 * Tracks the open document against the URL search (`?session=<id>`).
 * Nameless steps get a stable local UUID per history entry (incremented
 * by New), promoted into `?session=` via `replace` once the document has a
 * version, a standalone drawing, or a turn the server answers, so reloads
 * reopen it without remounting.
 */
function useOpened(): Opened {
  const { search, key: step } = useLocation();
  const named = sessionOf(search);
  /** How many times New started each nameless history step over. */
  const [own, setOwn] = useState<Record<string, number>>({});
  const slot = `${step}#${own[step] ?? 0}`;
  /** Local UUID generated once per nameless slot. */
  const madeHere = useRef(new Map<string, string>());
  const local = (at: string) => {
    let id = madeHere.current.get(at);
    if (!id) madeHere.current.set(at, (id = randomUuid()));
    return id;
  };
  /** Maps ids promoted via `addressed` back to the workbench key they started with. */
  const addressedFrom = useRef(new Map<string, string>());
  const id = named ?? local(slot);
  return {
    id,
    key: (named && addressedFrom.current.get(named)) || (named ?? slot),
    named: !!named,
    open: (to) => {
      // New on a step that names none is no step: the router stays on it, so its document is let go here and another started.
      if (!to) setOwn((o) => ({ ...o, [step]: (o[step] ?? 0) + 1 }));
      if (to) readAhead(to, async () => (await loadStage()).fetchMesh);
      navigate(to ? `/?session=${encodeURIComponent(to)}` : "/");
    },
    addressed: (to) => {
      if (named) return;
      addressedFrom.current.set(to, slot);
      navigate(`/?session=${encodeURIComponent(to)}`, { replace: true });
    },
  };
}

/**
 * What the page holds whichever document is open, kept as the person moves
 * from one to the next: the page's layout and the document lists. What the
 * rail keeps so is its own (RailModule `Around`, drawn around the workbench).
 */
function useAround() {
  const [widthClass, layout, setLayout] = useLayout();
  // The lists are a convenience; the page works without them.
  const documentList = useQuery({ queryKey: ["documents"], queryFn: () => getJson<DocumentSummary[]>("/api/sessions") });
  const documents = documentList.data ?? [];
  /** The switcher's search, answered by the server: it matches the programs too, which the list does not carry. */
  const [documentQuery, setDocumentQuery] = useState("");
  const searched = documentQuery.trim();
  const documentSearch = useQuery({ queryKey: ["documents", searched], queryFn: () => getJson<DocumentSummary[]>(`/api/sessions?q=${encodeURIComponent(searched)}`), enabled: !!searched, placeholderData: keepPreviousData });
  return { widthClass, layout, setLayout, documentList, documents, documentQuery, setDocumentQuery, searched, documentSearch };
}

type Around = ReturnType<typeof useAround>;

function Home({ loaded }: { loaded: HomeLoaded }) {
  const door = useDoor().data;
  const agentOff = door?.setup?.agent === false;
  const rail = agentOff ? undefined : loaded.rail;
  const opened = useOpened();
  const around = useAround();
  const Kept = loaded.rail.Around;
  const siteDialog = useSiteDialog();
  return (
    <Kept enabled={!agentOff}>
      <Workbench key={`${opened.key}:${agentOff ? "off" : "on"}`} opened={opened} around={around} railModule={rail} stageModule={loaded.stage} />
      <SettingsDialog />
      <SetupScreen />
      {/* Here, not in the workbench: opening the part moves to a workbench of its own. */}
      {siteDialog?.kind === "open" && (
        <OpenShared
          id={siteDialog.id ?? null}
          onId={(id) => openSiteDialog({ kind: "open", id })}
          onClose={() => openSiteDialog(null)}
          onOpened={(id) => {
            openSiteDialog(null);
            void around.documentList.refetch();
            opened.open(id);
          }}
        />
      )}
    </Kept>
  );
}

/** Why the server did not do what was asked, after the words that say so: ": why", its own full stop left to theirs. */
const because = (error?: string) => (error ? `: ${error.replace(/\.$/, "")}` : "");

/** A page with no rail: nothing beside the workbench, and its buttons hand their requests to the person's own agent (copy.tsx). */
const noRail = (): Rail | undefined => undefined;

function Workbench({
  opened,
  around,
  railModule,
  stageModule,
}: {
  opened: Opened;
  around: Around;
  railModule: RailModule | undefined;
  stageModule: Awaited<ReturnType<typeof loadStage>>;
}) {
  const { widthClass, layout, setLayout, documentList, documents, documentQuery, setDocumentQuery, searched, documentSearch } = around;
  /** How the person makes their documents, where they set it (Settings): what the page says with none open. */
  const door = useDoor().data;
  /** Set when a named `?session=` returns 404, showing `Unopened` in place of the workbench. */
  const [unopened, setUnopened] = useState(false);
  const sessionId = unopened ? null : opened.id;
  /** On a phone, which of the three views is showing (two without a rail); all stay mounted, so a draft or a camera survives the switch. A document a link names opens on its model. */
  const [pane, setPane] = useState<Pane>(railModule && !opened.named ? "rail" : "model");
  const phone = widthClass === "phone";
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>("params");
  /** The file Files shows open in place of its list. */
  const [shownFile, setShownFile] = useState<string | null>(null);
  const [focusParam, setFocusParam] = useState<{ param: string; n: number } | null>(null);

  /**
   * The document, held once (ui/state/document.ts): the view and what the
   * stage draws the build on screen with, refreshed on the change event
   * whoever made the change. The event also says which turn runs, which the
   * rail follows (the conversation's usage line and the context beside its
   * box move with it). Where any of the person's documents stands, as it
   * moves, moves its mark in the document lists, and what ended while the
   * tab was hidden counts in its title (ui/state/states.ts).
   */
  const refetchDocuments = useCallback(() => void documentList.refetch(), [documentList.refetch]);
  const states = useStates(refetchDocuments);
  const { view, shown, offline, missing } = useDocument(sessionId, stageModule.fetchMesh, (ev) => rail?.onEvent(ev), states.onState, states.atWork);
  // No document of the person's has the id the page was opened with: it opens none, and nothing below asks for one.
  useEffect(() => {
    if (missing) setUnopened(true);
  }, [missing]);
  /** A build is on screen. */
  const onScreen = shown !== null;
  const queryClient = useQueryClient();
  const [renamed, setRenamed] = useState<{ from: string | null; to: string } | null>(null);
  /** The document's name: given by the model after the first request, or by the person in the switcher, shown in the header and the tab. */
  const kept = view?.title ?? null;
  /** The person's own new name shows at once, until the view has it, or another. */
  const title = renamed && renamed.from === kept ? renamed.to : kept;
  useEffect(() => setRenamed((now) => (now && now.from !== kept ? null : now)), [kept]);
  useEffect(() => {
    document.title = `${states.news ? `(${states.news}) ` : ""}${title ? `${title} · ${brand().name}` : brand().name}`;
  }, [title, states.news]);
  const code = view?.code ?? "";
  const history = view?.history ?? [];
  /** The latest render attempt, and the report of the build on screen when that attempt failed. */
  const doc = { loaded: !!view, report: view?.report ?? null, built: view?.built };
  /** Measuring sheet awaiting user input: app-bar button and conversation notice. */
  const waiting = view && sessionId ? CAD_WAIT(view, sessionId) : undefined;
  /** The parameter check the server runs for each shape of the program (session.ts checkRanges) is running; its verdict is in the view's panel and checks. */
  const checking = !!view?.checking;
  const [panelWorking, setPanelWorking] = useState(false);

  const [opening, setOpening] = useState<string | null>(null);
  const [alert, setAlert] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<DocumentSummary | null>(null);
  const [deleting, setDeleting] = useState(false);

  /** Open an example as a new document; one the server did not open says why, as a copy does, and can be tried again. */
  const openExample = async (id: string) => {
    setOpening(id);
    const r = await answered<{ ok: boolean; id?: string; error?: string }>(sendJson("/api/examples", { id }), { ok: false });
    if (r.ok && r.id) return opened.open(r.id);
    setOpening(null);
    setAlert(`The example could not be opened${because(r.error)}.`);
  };
  /** The inspector stands beside the editor, and what the Print tab puts on the stage goes over it: another tab over the stage has its own panel in their place. */
  const backToEditor = () => {
    if (stageRef.current?.fullStage) stageRef.current.open("editor");
  };
  const showTab = (tab: InspectorTab) => {
    backToEditor();
    setInspectorTab(tab);
    if (phone) setPane("controls");
    else if (!layout.inspectorOpen) setLayout({ inspectorOpen: true });
  };
  const showParam = (name: string) => {
    showTab("params");
    setFocusParam((f) => ({ param: name, n: (f?.n ?? 0) + 1 }));
  };
  // A spot asked to be shown from the Print tab is shown on the model, a view of its own on a phone.
  useSpotAsked(sessionId, () => phone && setPane("model"));
  const showFile = (path: string) => {
    setShownFile(path);
    showTab("files");
  };
  /** The project's files a reply, a note or a step links to and shows, each picture read again when the project moves. */
  const linkedFile = (address: string) => {
    const path = sessionId ? linkedPath(address, sessionId) : undefined;
    return sessionId && path ? { url: `${fileUrl(sessionId, path)}&project=${view?.project ?? ""}`, open: () => openFile(sessionId, path, showFile) } : undefined;
  };
  /**
   * The rail beside the workbench, on this document (rail.ts): the agent's
   * conversation, where the app has it, and whether its work is running —
   * a turn of this page's (`busy`), or one another tab started (`elsewhere`).
   */
  const useRail = railModule?.useRail ?? noRail;
  /** What the rail reads of the stage, as it draws and as it sends: the stage's hook runs after the rail's. */
  const stageRef = useRef<StageHandle>(null);
  const rail: Rail | undefined = useRail({ sessionId, view, onScreen, waiting: waiting?.notice, documents, examples: EXAMPLES, openExample, openDocument: opened.open, layout, setLayout, phone, pane, setPane, stage: stageRef, showFile, showParams: () => showTab("params") });
  const busy = rail?.busy ?? false;
  const elsewhere = rail?.elsewhere ?? false;
  /** How a button asks: the rail's way, or, with none, its request handed to the person's own agent (copy.tsx). */
  const ownAgent = useOwnAgent(sessionId);
  const ask = rail?.ask ?? ownAgent.ask;
  /** A button's request goes without a rail: copied (copy.tsx). */
  const own = !rail;
  const failed = doc.report?.ok === false;
  /** The center pane, the CAD stage, on what the rail says; the rail reads it through `stageRef`. */
  const stage = stageModule.useCadStage({ sessionId, view, shown, building: busy, rendering: panelWorking, ask, own, asks: !failed && !elsewhere && !waiting, doing: rail?.doing, phone, showTab });
  stageRef.current = stage;
  /**
   * Undo is "back one version", through the same route the history uses; it
   * is itself a version. Where the project has moved on from the latest
   * version — an edit that does not build, unbuilt work (`movedOn`) — one
   * back is that version, the last that built. Pressed again while the
   * version the last Undo made is still the latest, or still on its way, it
   * goes one further back from where that one went, as an editor's undo
   * does, rather than taking that undo back; presses made while one is on
   * its way go after it, in order. Redo is its mirror: one forward again
   * over what Undo went back over, a version too, as far as the version
   * Undo started from; gone once anything else makes a version.
   *
   * Both walk the versions as they stood when the first Undo was pressed
   * (`walk`: how many there were, the one stood on now, and how long the
   * history is once the last press's version comes): a walk holds while
   * the latest version is the one its last press made, or is on its way.
   */
  const walk = useRef<{ base: number; at: number; length: number } | null>(null);
  const undoing = useRef<Promise<unknown>>(Promise.resolve());
  const moved = movedOn(view);
  /** The walk under way, or none where something else has made a version since its last press. */
  const walking = (w: { base: number; at: number; length: number } | null) =>
    w && (history.length < w.length || (history.length === w.length && !moved && history.at(-1)?.label === `revert to #${w.at + 1}`)) ? w : null;
  /** Where an Undo or a Redo pressed now goes, worked out at the press: two presses between renders each go one further. */
  const stepFrom = (by: -1 | 1) => {
    const w = walking(walk.current) ?? (by < 0 ? { base: history.length, at: moved ? history.length : history.length - 1, length: history.length } : null);
    const to = w ? w.at + by : -1;
    return w && to >= 0 && to < w.base && history[to] ? { base: w.base, at: to, length: w.length + 1 } : null;
  };
  const stepTo = (step: ReturnType<typeof stepFrom>) => (step ? { version: step.at + 1, label: history[step.at]!.label } : null);
  const undo = stepTo(stepFrom(-1));
  const redo = stepTo(stepFrom(1));
  const doStep = useCallback(
    (by: -1 | 1) => {
      if (busy || !sessionId) return;
      const asked = stepFrom(by);
      if (!asked) return;
      walk.current = asked;
      undoing.current = undoing.current.then(async () => {
        const r = await post(sessionId, { op: "revert", index: asked.at }).catch(() => ({ ok: false }));
        // Not made: the next press goes from the document as it is.
        if (!r.ok && walk.current === asked) walk.current = null;
      });
    },
    [busy, sessionId, history, moved],
  );
  const doUndo = useCallback(() => doStep(-1), [doStep]);
  const doRedo = useCallback(() => doStep(1), [doStep]);

  /** Ctrl+Z outside a text box is undo, and Ctrl+Shift+Z or Ctrl+Y redo, as anywhere else; not where a panel took the key first, as Draw takes it for its strokes. */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || !(e.ctrlKey || e.metaKey)) return;
      const key = e.key.toLowerCase();
      const by = key === "z" ? (e.shiftKey ? 1 : -1) : key === "y" && !e.shiftKey ? 1 : 0;
      if (!by) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "TEXTAREA" || t.tagName === "INPUT" || t.isContentEditable)) return;
      e.preventDefault();
      doStep(by);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [doStep]);

  /**
   * Where no rail takes a file dropped on the window, the Files tab does:
   * shown, it adds what was dropped to the project as a drop on it would
   * (Files.tsx `dropped`). With no document open there is nowhere to add
   * it, and nothing happens; either way the browser does not open the file
   * in place of the app.
   */
  const [dropped, setDropped] = useState<File[] | null>(null);
  const clearDropped = useCallback(() => setDropped(null), []);
  const toFiles = useRef({ sessionId, showFiles: () => showTab("files") });
  toFiles.current = { sessionId, showFiles: () => showTab("files") };
  useEffect(() => {
    if (!own) return;
    const onDragOver = (e: DragEvent) => {
      if (e.dataTransfer?.types.includes("Files")) e.preventDefault();
    };
    const onDrop = (e: DragEvent) => {
      if (!e.dataTransfer?.types.includes("Files")) return;
      e.preventDefault();
      if (!toFiles.current.sessionId || !e.dataTransfer.files.length) return;
      setDropped([...e.dataTransfer.files]);
      toFiles.current.showFiles();
    };
    window.addEventListener("dragover", onDragOver);
    window.addEventListener("drop", onDrop);
    return () => {
      window.removeEventListener("dragover", onDragOver);
      window.removeEventListener("drop", onDrop);
    };
  }, [own]);

  /** Delete a document after asking; deleting the open one leaves for a new document. */
  const confirmDeleteDocument = async () => {
    if (!confirmDelete || deleting) return;
    const d = confirmDelete;
    setDeleting(true);
    try {
      const r = await answered<{ ok: boolean; error?: string }>(fetch(`/api/session/${d.id}/document`, { method: "DELETE" }), { ok: false });
      if (!r.ok) return setAlert(r.error ?? "The part could not be deleted.");
      void documentList.refetch();
      if (searched) void documentSearch.refetch();
      if (d.id === sessionId) opened.open(null);
    } finally {
      setDeleting(false);
      setConfirmDelete(null);
    }
  };
  /** Duplicate a document's latest version as a new document, and open the copy. */
  const duplicating = useRef(false);
  const duplicateDocument = async (d: { id: string; title?: string }) => {
    if (duplicating.current) return;
    duplicating.current = true;
    try {
      const r = await answered<{ ok: boolean; id?: string; error?: string }>(sendJson("/api/sessions", { from: d.id }), { ok: false });
      if (!r.ok || !r.id) return setAlert(`"${nameOf(d)}" could not be duplicated${because(r.error)}.`);
      opened.open(r.id);
    } finally {
      duplicating.current = false;
    }
  };
  /** Start a project, and open it on its parts. */
  const newProject = async () => {
    const r = await answered<{ ok: boolean; id?: string; error?: string }>(sendJson("/api/sessions", { project: true }), { ok: false });
    if (!r.ok || !r.id) return setAlert(`The project could not be started${because(r.error)}.`);
    void documentList.refetch();
    opened.open(r.id);
  };
  /** A project opens on its parts, the first time its view comes. */
  const isProject = !!view?.members;
  useEffect(() => {
    if (isProject) setInspectorTab((now) => (now === "params" ? "parts" : now));
  }, [isProject]);
  /** The person's own name for a document, the open one or another of the switcher's. */
  const renameDocument = async (d: { id: string; title?: string }, named: string) => {
    const open = d.id === sessionId;
    if (open) setRenamed({ from: kept, to: named });
    queryClient.setQueriesData<DocumentSummary[]>({ queryKey: ["documents"] }, (list) => list?.map((one) => (one.id === d.id ? { ...one, title: named } : one)));
    const r = await post(d.id, { op: "title", title: named }).catch((): Awaited<ReturnType<typeof post>> => ({ ok: false }));
    void documentList.refetch();
    if (searched) void documentSearch.refetch();
    if (r.ok) return;
    if (open) setRenamed(null);
    setAlert(`"${nameOf(d)}" could not be renamed${because(r.error)}.`);
  };
  /** The name the part open is linked by in its project, as its view says it (sent again when it changes), and its change (commands/rename.ts), the list of documents read again before the field closes. */
  const partOf = view?.partOf;
  const partLink = partOf && sessionId
    ? {
        name: partOf.member.name,
        onRename: async (name: string) => {
          const r = await changeParts(partOf.id, { op: "rename", part: sessionId, name });
          await documentList.refetch();
          return r.ok ? null : (r.error ?? "That did not work.");
        },
      }
    : undefined;
  /** On a phone the model is a view of its own, shown before a picture is taken of it, once it has its size again. */
  const withModel = (then: () => void) => {
    if (!phone || pane === "model") return then();
    setPane("model");
    requestAnimationFrame(() => requestAnimationFrame(then));
  };

  const version = history.length;
  const savedDrawings = stage.savedDrawings;
  // The step's own document, named by the address once it is one, so a reload opens it: its first version made, a
  // sketch drawn on it, the server answering a message on it (a coding agent may think for minutes before it builds
  // anything, and a reload meanwhile opened an empty part), or a turn on it ended that was never answered (refused).
  // Not as the turn starts: the page is busy while it readies the message, before the server has it, and a new address
  // then lost it.
  const turnOn = useRef<string | null>(null);
  if (busy) turnOn.current = sessionId;
  const turned = !busy && !!sessionId && turnOn.current === sessionId;
  const answering = rail?.answering ?? false;
  useEffect(() => {
    if (!opened.named && sessionId && (version > 0 || turned || answering || savedDrawings)) opened.addressed(sessionId);
  }, [opened, sessionId, version, turned, answering, savedDrawings]);
  const state: BuildState = busy
    ? { kind: "building" }
    : panelWorking
      ? { kind: "rendering" }
      : offline
        ? { kind: "offline" }
        : !sessionId
          ? { kind: "empty" }
          : !doc.loaded
            ? { kind: "loading" }
            : failed
              ? { kind: "failed", version }
              : version
                ? { kind: "saved", version }
                : { kind: "empty" };

  const built = !!sessionId && onScreen;
  /** The dialogs that reach the site, where the app has one (siteDialogs.ts): Publish on a part with a version, even one whose last change failed, since its page, if it has one, is unpublished from there; Kits on any part open. */
  const siteDialog = useSiteDialog();
  const hasSite = !!brand().domain;
  const publish = hasSite && sessionId && version ? () => openSiteDialog({ kind: "publish" }) : undefined;
  const kits = hasSite && sessionId ? () => openSiteDialog({ kind: "kits" }) : undefined;
  /** A request may start now: a part is built, its program builds, and nothing else is asked of the rail. */
  const asks = built && !failed && !elsewhere && !waiting;
  const { picture, clip, draw } = stage.commands;
  /** The workbench's commands, which the rail's message box offers as shortcuts to these buttons (rail.ts `Commands`). */
  const commands: Commands = {
    ...Object.fromEntries(CAD_OPENERS.map((o) => [o.command.name, sessionId && (openedExport(o).ofBuild ? built : code.trim()) ? () => follow(openerLink(o, { id: sessionId, title, versions: version })) : undefined])),
    ...Object.fromEntries(CAD_EXPORTS.flatMap((e) => (e.command ? [[e.command.name, sessionId && (e.ofBuild ? built : code.trim()) ? () => follow(exportPath(sessionId, e.id), true) : undefined]] : []))),
    ...Object.fromEntries(CAD_COMMANDS.map((c) => [c.name, c.run({ sessionId, showTab })])),
    picture: picture && (() => withModel(picture)),
    clip: clip && (() => withModel(clip)),
    draw: draw && (() => withModel(draw)),
    undo: undo ? () => void doUndo() : undefined,
    redo: redo ? () => void doRedo() : undefined,
    duplicate: sessionId && version ? () => void duplicateDocument({ id: sessionId, title: title ?? undefined }) : undefined,
    publish,
    kits,
    new: () => opened.open(null),
  };

  /** Over the stage while the document's first view is on its way. */
  const loading = !doc.loaded && sessionId && (
    <div className="pointer-events-none absolute inset-0 grid place-items-center text-body text-muted-foreground" aria-live="polite">
      Loading the document…
    </div>
  );
  /** Over the stage with nothing built: build failure notice, or a new workbench's welcome with its examples and standalone sketch trigger. */
  const empty = (doc.loaded || !sessionId) && !onScreen && (failed || !stage.drawing) && (
    <div className="absolute inset-0 grid place-items-center p-6">
      <div className="max-w-sm space-y-3 text-center">
        {failed ? (
          <>
            <p className="font-medium text-destructive text-title">The program does not build yet</p>
            <p className="text-body text-muted-foreground">{own ? "The error is in the status bar below. Fix it with your coding agent, or undo." : "The error is in the status bar below. Ask the model to fix it, or undo."}</p>
          </>
        ) : (
          <>
            <BoxesIcon className="mx-auto size-8 text-dim" />
            {view?.members ? (
              <>
                <p className="font-medium text-foreground text-title">No assembly yet</p>
                <p className="text-body text-muted-foreground">A project's program is its assembly: its parts shown together where they fit. {railModule ? `Tell the lead in the ${railModule.name} what you are making, and it plans the parts` : "Your coding agent leads it over MCP"}; the Project tab lists them as they come.</p>
              </>
            ) : view?.partOf ? (
              // A part of a project is made by the project, not from an example, which would open a document outside it.
              <>
                <p className="font-medium text-foreground text-title">No part yet</p>
                <p className="text-body text-muted-foreground">
                  This is <PartOfSaid partOf={view.partOf} />. {railModule ? `Describe it in the ${railModule.name}, drop a STEP or STL there to import a model of it,` : "Build it with a coding agent of yours over MCP, import a model of it,"} or let the project's lead brief it.
                </p>
              </>
            ) : (
              <>
                <p className="font-medium text-foreground text-title">No part yet</p>
                <p className="text-body text-muted-foreground">{railModule ? `Describe one in the ${railModule.name}` : !door?.setup ? "Build one with an AI tool of yours over MCP (Settings says how)" : door.setup.tools ? "Build one with a coding agent of yours over MCP (Settings connects one)" : "Choose how to build one in Settings"}{draw ? ", sketch one on the canvas" : ""}{EXAMPLES.length > 0 ? ", or open an example to try the sliders, checks and exports right away" : ""}.</p>
              </>
            )}
            <div className="flex flex-wrap justify-center gap-2">
              {draw && (
                <Button size="sm" variant="default" onClick={draw}>
                  <PencilIcon />
                  Draw a sketch
                </Button>
              )}
              {!view?.members &&
                !view?.partOf &&
                EXAMPLES.map((e) => (
                  <Button key={e.id} size="sm" variant="outline" disabled={opening !== null} onClick={() => void openExample(e.id)}>
                    {opening === e.id ? "Opening…" : e.title}
                  </Button>
                ))}
            </div>
          </>
        )}
      </div>
    </div>
  );

  return (
    <div className="flex h-dvh w-full flex-col overflow-hidden bg-background text-foreground">
      <NotRunning lost={offline} />
      <AppBar
        title={title}
        sessionId={sessionId}
        state={unopened ? { kind: "empty" } : state}
        documents={documents}
        examples={EXAMPLES}
        onRefreshDocuments={() => void documentList.refetch()}
        search={{ query: documentQuery, onQuery: setDocumentQuery, found: searched ? (documentSearch.data ?? null) : null }}
        onOpenDocument={opened.open}
        onNewDocument={() => opened.open(null)}
        onNewProject={() => void newProject()}
        isProject={isProject}
        project={view?.partOf ? { id: view.partOf.id, ...(view.partOf.title ? { title: view.partOf.title } : {}) } : undefined}
        link={partLink}
        onDeleteDocument={setConfirmDelete}
        onDuplicateDocument={(d) => void duplicateDocument(d)}
        onRenameDocument={(d, named) => void renameDocument(d, named)}
        onOpenExample={(id) => void openExample(id)}
        site={hasSite ? { onOpenShared: () => openSiteDialog({ kind: "open" }), onKits: kits } : undefined}
        undo={undo}
        onUndo={() => void doUndo()}
        redo={redo}
        onRedo={() => void doRedo()}
        exportMenu={<ExportMenu sessionId={sessionId} title={title} version={version} label={history[version - 1]?.label} failed={failed} hasBuild={onScreen} hasCode={!!code.trim()} onPublish={publish} compact={phone} />}
        tabButtons={
          sessionId &&
          CAD_TABS.filter((t) => t.bar).map((t) => {
            const TabIcon = t.bar!;
            return (
              <Button key={t.id} variant="outline" size="default" className="px-2 sm:px-3" onClick={() => showTab(t.id)} title={t.title} aria-label={t.label}>
                <TabIcon />
                <span className="hidden md:inline">{t.label}</span>
              </Button>
            );
          })
        }
        update={<UpdateButton />}
        settings={<SettingsButton />}
        busy={busy}
        waiting={waiting?.button}
        rails={
          phone
            ? undefined
            : {
                ...(railModule ? { rail: { name: railModule.name, open: layout.chatOpen, onToggle: () => setLayout({ chatOpen: !layout.chatOpen }) } } : {}),
                inspectorOpen: layout.inspectorOpen && !stage.fullStage,
                onInspector: () => {
                  backToEditor();
                  setLayout({ inspectorOpen: stage.fullStage || !layout.inspectorOpen });
                },
              }
        }
      />

      {unopened && <Unopened onNext={() => opened.open(null)} />}
      {/* With no document open the workbench stays mounted and out of sight: it holds nothing, and asks for nothing. */}
      <LinkedFiles.Provider value={linkedFile}>
        <div className={cn("flex min-h-0 flex-1", unopened && "hidden")}>
          {rail?.aside(commands)}

          <main aria-label="Model" className={cn("relative flex min-h-0 min-w-0 flex-1 flex-col", phone && pane !== "model" && "hidden")}>
            {stage.pane(
              <>
                {loading}
                {empty}
              </>,
            )}
            <CheckSummary
              report={doc.report}
              built={doc.built}
              version={version}
              items={view?.checks ?? []}
              level={view?.level ?? "ok"}
              problems={view?.problems ?? 0}
              line={view?.line}
              checking={checking}
              building={busy}
              rendering={panelWorking}
              onScreen={onScreen}
              onParam={showParam}
              compact={phone}
              tucked={stage.fullStage}
              onFix={sessionId && !elsewhere ? () => ask({ request: "fix" }) : undefined}
              own={own}
              sessionId={sessionId ?? undefined}
              intended={view?.intended}
              project={isProject}
            />
          </main>

          {!phone && layout.inspectorOpen && !stage.fullStage && <Resizer edge="right" label="Inspector width" width={layout.inspectorWidth} min={RAIL.min} max={RAIL.max} fallback={RAIL.inspector} onWidth={(w) => setLayout({ inspectorWidth: w })} />}
          <aside aria-label="Inspector" className={cn("flex min-h-0 min-w-0 flex-col", phone ? (pane === "controls" ? "flex-1" : "hidden") : layout.inspectorOpen && !stage.fullStage ? "shrink-0" : "hidden")} style={phone ? undefined : { width: layout.inspectorWidth }}>
            {sessionId && (
              <Inspector
                sessionId={sessionId}
                view={view}
                busy={busy}
                tab={inspectorTab}
                onTab={(tab) => {
                  backToEditor();
                  setInspectorTab(tab);
                }}
                focus={focusParam}
                onClose={phone ? undefined : () => setLayout({ inspectorOpen: false })}
                checking={checking}
                onWorking={setPanelWorking}
                onAsk={ask}
                own={own}
                asks={asks}
                file={shownFile}
                onFile={setShownFile}
                dropped={dropped}
                onDropped={clearDropped}
                documents={documents}
                onOpenDocument={opened.open}
              />
            )}
          </aside>
        </div>
      </LinkedFiles.Provider>

      {phone && !unopened && (
        <nav className="shrink-0 border-border border-t bg-surface px-2 pt-1 pb-[max(0.25rem,env(safe-area-inset-bottom))]" aria-label="Views">
          {/* Clear of the iPhone's home indicator; env() is 0 inside another page's frame, whose page keeps the frame clear itself. */}
          <Tabs
            label="Views"
            className="justify-around"
            value={pane}
            onChange={setPane}
            items={[
              { id: "model", label: <><BoxesIcon className="size-4" />Model</> },
              ...(railModule ? [{ id: "rail" as const, label: railModule.tab }] : []),
              { id: "controls", label: <><SlidersHorizontalIcon className="size-4" />Program</> },
            ]}
          />
        </nav>
      )}
      {ownAgent.said}
      {siteDialog?.kind === "publish" && sessionId && <Publish sessionId={sessionId} version={version || null} onClose={() => openSiteDialog(null)} />}
      {siteDialog?.kind === "kits" && (
        <Kits
          sessionId={sessionId}
          slug={siteDialog.slug}
          busy={busy}
          onClose={() => openSiteDialog(null)}
          // A kit installed in a part with no version yet is unbuilt work of a document of its own, which the address names from then on.
          onChanged={() => !opened.named && sessionId && opened.addressed(sessionId)}
        />
      )}
      {siteDialog?.kind === "publish-kit" && sessionId && <PublishKit sessionId={sessionId} onClose={() => openSiteDialog(null)} />}
      <ConfirmDialog
        open={confirmDelete !== null}
        onOpenChange={(o) => !o && setConfirmDelete(null)}
        title={confirmDelete?.members ? "Delete project?" : "Delete part?"}
        description={confirmDelete ? deleteSaid(confirmDelete, documents) : ""}
        confirmLabel="Delete"
        busyLabel="Deleting…"
        busy={deleting}
        onConfirm={() => void confirmDeleteDocument()}
      />
      {alert && (
        <Toast alert icon={<CircleAlertIcon className="mt-0.5 size-4 shrink-0 text-destructive" />} onClose={() => setAlert(null)}>
          {alert}
        </Toast>
      )}
    </div>
  );
}
