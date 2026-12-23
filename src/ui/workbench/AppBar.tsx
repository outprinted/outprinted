import { BoxIcon, BoxesIcon, CheckIcon, ChevronDownIcon, ChevronRightIcon, ChevronsUpDownIcon, CircleAlertIcon, CopyIcon, FilePlus2Icon, FolderPlusIcon, LinkIcon, LoaderIcon, PackageIcon, PanelLeftIcon, PanelRightIcon, PencilIcon, Redo2Icon, SearchIcon, Trash2Icon, Undo2Icon, WifiOffIcon, XIcon } from "lucide-react";
import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import { brand } from "../../shared/built";
import type { Example } from "../../shared/examples";
import { clock, plural } from "@platform/shared/fmt.ts";
import { TITLE_MAX, titleOf, type DocState, type Member } from "../../shared/types";
import { CAD_LINKS } from "../cad/workbench";
import { Button } from "@platform/ui/button.tsx";
import { Input } from "@platform/ui/input.tsx";
import { Popover } from "@platform/ui/popover.tsx";
import { cn } from "@platform/ui/utils.ts";
import { Brand } from "@platform/ui/brand.tsx";
import { LinkNameField } from "./LinkName";

export interface DocumentSummary {
  id: string;
  title?: string;
  size: number;
  versions: number;
  updatedAt: number;
  /** Where it stands: a turn or a build running on it, or its last build failed. */
  state?: DocState;
  /** A project's parts, in their order (src/document/projects.ts). */
  members?: Member[];
  /** The project it is a part of, by id. */
  partOf?: string;
  /** The parts its program links, by name. */
  uses?: string[];
}

/** A document's state beside its name in a list, in the bar's own icons and words (`StateChip`, `Parts`). */
export const DOC_STATE = {
  turn: { icon: LoaderIcon, text: "Agent working", tone: "text-primary", spin: true },
  building: { icon: LoaderIcon, text: "Building", tone: "text-primary", spin: true },
  failed: { icon: CircleAlertIcon, text: "Build failed", tone: "text-destructive", spin: false },
} as const;

/** Names as a sentence lists them: "Cable clip", "Cable clip and Wall hook", "Cable clip, Wall hook and 2 more". */
function listed(names: string[]): string {
  if (names.length <= 2) return names.join(" and ");
  if (names.length === 3) return `${names[0]}, ${names[1]} and ${names[2]}`;
  return `${names.slice(0, 2).join(", ")} and ${names.length - 2} more`;
}

/**
 * What the switcher's button says of the person's other documents, where any
 * of them says anything (`DocumentSummary.state`): a mark for those whose
 * build failed, in the menu's own icons, or, quieter, for those an agent or a
 * build is working on, with a sentence naming them; none where nothing does.
 * The document open is not among them.
 */
function elsewhere(documents: DocumentSummary[], open: string | null): { state: DocState; said: string } | null {
  const named = (state: DocState) => documents.filter((d) => d.id !== open && d.state === state).map((d) => nameOf(d));
  const [failed, turn, building] = [named("failed"), named("turn"), named("building")];
  const is = (names: string[]) => (names.length === 1 ? "is" : "are");
  const said = [
    failed.length && `${listed(failed)} failed to build`,
    turn.length && `An agent is working on ${listed(turn)}`,
    building.length && `${listed(building)} ${is(building)} building`,
  ].filter(Boolean);
  const state = failed.length ? "failed" : turn.length ? "turn" : building.length ? "building" : null;
  return state && { state, said: `${said.join(". ")}.` };
}

/**
 * The switcher's mark for the other documents (`elsewhere`): the menu's, smaller; one at work in the muted tone, as
 * the bar's quieter states are. Its words are the button's tooltip, which is its description: the button's name
 * stays the name of the document open.
 */
function OthersMark({ state }: { state: DocState }) {
  const { icon: Icon, tone, spin } = DOC_STATE[state];
  return <Icon aria-hidden data-others={state} className={cn("size-3.5 shrink-0", state === "turn" || state === "building" ? "text-muted-foreground" : tone, spin && "animate-spin")} />;
}

/** A document's state as its row's mark: an icon, named by the state's words. */
function StateMark({ state }: { state: DocState }) {
  const { icon: Icon, text, tone, spin } = DOC_STATE[state];
  return <Icon role="img" aria-label={text} className={cn("size-3.5 shrink-0", tone, spin && "animate-spin")} />;
}

/** The documents the switcher lists at once, newest first: past them a line says how many more, and leads to the search, which finds any. */
const LISTED = 40;

/** What a document is called in a list: its title, or "Untitled part" ("Untitled project"). */
export const nameOf = (d: { title?: string; members?: unknown[] }) => d.title ?? (d.members ? "Untitled project" : "Untitled part");

/**
 * What deleting a document takes with it, as its confirmation says: a
 * project's parts with no version go with it and the rest stay, documents
 * of their own (routes/api/-remove.ts); a part's say which of its project
 * link it, which will not build without it.
 */
export function deleteSaid(d: DocumentSummary, all: readonly DocumentSummary[]): string {
  const ending = "This cannot be undone.";
  if (d.members) {
    const versions = new Map(all.map((x) => [x.id, x.versions]));
    const kept = d.members.filter((m) => (versions.get(m.id) ?? 0) > 0).length;
    const gone = d.members.length - kept;
    return [`Delete "${nameOf(d)}"? Its assembly, plan and lead's chat go with it${gone ? `, and its ${plural(gone, "part")} with no version yet` : ""}.`, kept ? `Its ${plural(kept, "part")} with versions stay, as documents of their own.` : "", ending].filter(Boolean).join(" ");
  }
  const project = d.partOf ? all.find((x) => x.id === d.partOf) : undefined;
  const name = project?.members?.find((m) => m.id === d.id)?.name;
  const linking = name ? all.filter((x) => x.id !== d.id && (x.id === project!.id || x.partOf === project!.id) && x.uses?.includes(name)).map((x) => (x.id === project!.id ? "the assembly" : nameOf(x))) : [];
  const who = listed(linking);
  return [`Delete "${nameOf(d)}"? Its versions go with it.`, linking.length ? `${who.charAt(0).toUpperCase()}${who.slice(1)} link${linking.length === 1 ? "s" : ""} it, and will not build until changed.` : "", ending].filter(Boolean).join(" ");
}

/** A document's concise sub-line: live state first when present, then project part count (omitting redundant zeros on empty projects) or part versions and lines. */
function DocSubline({ d }: { d: DocumentSummary }) {
  const parts: ReactNode[] = [];
  if (d.state) {
    const spec = DOC_STATE[d.state];
    parts.push(
      <span key="state" className={spec.tone}>
        {spec.text}
      </span>,
    );
  }
  if (d.members) {
    parts.push(<Fragment key="kind">Project</Fragment>);
    parts.push(<Fragment key="parts">{plural(d.members.length, "part")}</Fragment>);
    if (d.versions > 0) parts.push(<Fragment key="ver">{plural(d.versions, "version")}</Fragment>);
  } else {
    parts.push(<Fragment key="ver">{plural(d.versions, "version")}</Fragment>);
    parts.push(<Fragment key="lines">{`${d.size} lines`}</Fragment>);
  }
  return (
    <>
      {parts.map((part, i) => (
        <Fragment key={i}>
          {i > 0 && " · "}
          {part}
        </Fragment>
      ))}
    </>
  );
}

/** A project entry with its member parts grouped under it so a project can collapse cleanly and render a tree rail. */
interface GroupedRow {
  d: DocumentSummary;
  children: DocumentSummary[];
}

/** Groups listed documents so each project carries its parts in order (omitting those parts as top-level rows); search results list flat. */
function grouped(listed: DocumentSummary[], all: DocumentSummary[], searching: boolean): GroupedRow[] {
  if (searching) return listed.map((d) => ({ d, children: [] }));
  const byId = new Map(all.map((d) => [d.id, d]));
  const shown = new Set(listed.map((d) => d.id));
  return listed.flatMap((d) => {
    if (d.partOf && shown.has(d.partOf)) return [];
    const children = (d.members ?? []).flatMap((m) => (byId.has(m.id) ? [byId.get(m.id)!] : []));
    return [{ d, children }];
  });
}

/** Format a document timestamp relative to local today/yesterday, compact or verbose for tooltips. */
function formatWhen(at: number, verbose: boolean): string {
  const d = new Date(at);
  const now = new Date();
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (at >= todayStart) return verbose ? `today ${clock(at)}` : clock(at);
  if (at >= todayStart - 86_400_000) return verbose ? `yesterday ${clock(at)}` : "Yesterday";
  return d.toLocaleDateString([], { month: "short", day: "numeric", ...(d.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }) });
}

/** Compact right-column timestamp: "10:36 PM" today, "Yesterday", "Dec 9", or "Dec 9, 2025". */
const compactWhen = (at: number): string => formatWhen(at, false);

/** Full timestamp for tooltips when a compact label drops the time of day. */
const fullWhen = (at: number): string => formatWhen(at, true);

/** Geometric wireframe glyph hinting at each starter example's shape. */
function ExampleGlyph({ id }: { id: string }) {
  const cls = "size-4 text-primary";
  if (id === "wall-bracket") {
    return (
      <svg aria-hidden viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" className={cls}>
        <path d="M5 4v15h14v-3H8V4H5Z" />
        <path d="M8 10l6 6" />
      </svg>
    );
  }
  if (id === "threaded-jar") {
    return (
      <svg aria-hidden viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" className={cls}>
        <rect x="6" y="8" width="12" height="12" rx="2" />
        <path d="M8 8V5h8v3" />
        <path d="M8 6.5h8" />
      </svg>
    );
  }
  if (id === "two-color-coaster") {
    return (
      <svg aria-hidden viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" className={cls}>
        <circle cx="12" cy="12" r="9" />
        <path d="m12 6 1.6 3.8 4.1.4-3.1 2.7.9 4-3.5-2.1-3.5 2.1.9-4-3.1-2.7 4.1-.4Z" />
      </svg>
    );
  }
  if (id === "pillbox") {
    return (
      <svg aria-hidden viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" className={cls}>
        <rect x="3" y="6" width="18" height="12" rx="2" />
        <path d="M9 6v12" />
        <path d="M15 6v12" />
        <path d="M3 12h18" />
      </svg>
    );
  }
  return <BoxIcon aria-hidden className={cls} />;
}

/** Where the document stands, in a few words and a color. */
export type BuildState = { kind: "loading" } | { kind: "empty" } | { kind: "building" } | { kind: "rendering" } | { kind: "failed"; version: number } | { kind: "saved"; version: number } | { kind: "offline" };

/**
 * The top of the workbench: document switcher, build state, undo/redo, export
 * (which also houses Publish), inspector tab buttons, rail toggles, and
 * Settings. The switcher pins search and creation above a scrollable Recent /
 * Examples list and a footer for Kits and Inventory, while model usage lives in
 * the conversation rail beside the model picker and About lives in Settings.
 */
export function AppBar({
  title,
  sessionId,
  state,
  documents,
  examples,
  onRefreshDocuments,
  search,
  onOpenDocument,
  onNewDocument,
  onNewProject,
  isProject = false,
  project,
  link,
  onDeleteDocument,
  onDuplicateDocument,
  onRenameDocument,
  onOpenExample,
  site,
  undo,
  onUndo,
  redo,
  onRedo,
  exportMenu,
  tabButtons,
  busy,
  rails,
  waiting,
  update,
  settings,
}: {
  title: string | null;
  sessionId: string | null;
  state: BuildState;
  documents: DocumentSummary[];
  examples: Example[];
  onRefreshDocuments: () => void;
  /** The switcher's search: its text, and the documents whose title or program holds it (null until there is an answer, or with no text). */
  search: { query: string; onQuery: (query: string) => void; found: DocumentSummary[] | null };
  onOpenDocument: (id: string) => void;
  onNewDocument: () => void;
  /** Start a project: a document whose parts are documents. */
  onNewProject: () => void;
  /** The document open is a project: it is named, renamed and spoken of as one. */
  isProject?: boolean;
  /** The project the document open is a part of, which the name is led by. */
  project?: { id: string; title?: string };
  /** The name the project's programs link the part open by, `part("name")`, and its change, which says why it was refused, or null. */
  link?: { name: string; onRename: (name: string) => Promise<string | null> };
  onDeleteDocument: (d: DocumentSummary) => void;
  onDuplicateDocument: (d: DocumentSummary) => void;
  /** The person's own name for a document, normalized via `titleOf`, other than the one it has. */
  onRenameDocument: (d: { id: string; title?: string }, title: string) => void;
  onOpenExample: (id: string) => void;
  /** What the switcher reaches the site for, where the app has one: opening a shared part and browsing Kits (Publish lives in Export). */
  site?: { onOpenShared: () => void; onKits?: () => void };
  undo: { label: string; version: number } | null;
  onUndo: () => void;
  /** Where Redo goes forward to, over what Undo went back over (src/routes/index.tsx); none where Undo has not gone back, or something since has made a version. */
  redo: { label: string; version: number } | null;
  onRedo: () => void;
  exportMenu: ReactNode;
  /** After export, buttons that open inspector tabs with a bar icon (`CAD_TABS`). */
  tabButtons?: ReactNode;
  busy: boolean;
  /** Rail toggles, on screens wide enough to show rails: the left rail's only where a rail is active (rail.ts), by its name ("the conversation"). */
  rails?: { rail?: { name: string; open: boolean; onToggle: () => void }; inspectorOpen: boolean; onInspector: () => void };
  /** What the document waits on the person for, its button (`CAD_WAIT`: a measuring sheet out). On a phone this is the way to it. */
  waiting?: ReactNode;
  /** The button to the app's update, where there is one (src/ui/account/Updates.tsx `UpdateButton`). */
  update?: ReactNode;
  /** The Settings button (Settings.tsx `SettingsButton`): the last thing in the bar. */
  settings?: ReactNode;
}) {
  const noun: Noun = isProject ? "project" : "part";
  // A document with no title is called as the list calls it, from the empty page through its first build until it is named;
  // with none open (the agent off), what the menu holds, the app's name being the mark's beside it.
  const name = title ?? (!sessionId ? "Your parts" : nameOf(isProject ? { members: [] } : {}));
  // Rails come with a screen wide enough for them; without, the bar is a phone's and keeps its width for the name.
  const phone = !rails;
  const projectName = project && nameOf({ ...project, members: [] });
  const searchRef = useRef<HTMLInputElement>(null);
  const renameBtnRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  /** Active list tab when not searching: recents or starter examples. */
  const [tab, setTab] = useState<"recent" | "examples">("recent");
  /** Projects collapsed in the recent list, by id. */
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  /** Keyboard-highlighted index across visible rows while navigating from the search field. */
  const [kbdIndex, setKbdIndex] = useState(-1);
  /** The document being named in the switcher, where its field is, and what the field says so far. */
  const [naming, setNaming] = useState<Naming | null>(null);
  /** The part open's link name is being changed, in its inline drawer. */
  const [linking, setLinking] = useState(false);
  /** The field is done with once, whichever of Enter, the focus leaving and the switcher closing comes first. */
  const open = useRef<Naming | null>(null);
  open.current = naming;
  /** The field done with: what it says given to the document (`keep`) where that is a name, and another than it has. A name of only spaces is none. */
  const named = (keep: boolean) => {
    const done = open.current;
    open.current = null;
    setNaming(null);
    const said = titleOf(done?.said ?? "");
    if (done && keep && said && said !== done.title) onRenameDocument(done, said);
  };
  const nameIt = (d: { id: string; title?: string | null }, at: Naming["at"], noun: Noun) => {
    setLinking(false);
    setNaming({ id: d.id, title: d.title ?? undefined, at, noun, said: d.title ?? "" });
  };
  /**
   * The document open has a name to change: not before the first version of a new part, nor while it loads. A project,
   * and a part of one, is a document from the moment it is started, so it has a name to change from then.
   */
  const nameable = sessionId && state.kind !== "loading" && (state.kind !== "empty" || isProject || !!project);
  const searching = search.query.trim() !== "";
  const others = elsewhere(documents, sessionId);
  const listed = searching ? (search.found ?? []) : documents;
  const groups = grouped(listed.slice(0, LISTED), documents, searching);
  /** Flat visible document order for arrow-key selection from the search box. */
  const flatVisible: DocumentSummary[] = groups.flatMap((g) => (collapsed.has(g.d.id) ? [g.d] : [g.d, ...g.children]));
  const showingExamples = !searching && examples.length > 0 && (tab === "examples" || documents.length === 0);
  const hasFooter = !!site?.onKits || CAD_LINKS.length > 0 || (!phone && documents.length > 0);

  useEffect(() => {
    if (kbdIndex < 0) return;
    listRef.current?.querySelector<HTMLElement>('[data-kbd-active="true"]')?.scrollIntoView({ block: "nearest" });
  }, [kbdIndex]);

  const toggleCollapsed = (id: string) =>
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const renderDocRow = (d: DocumentSummary, close: () => void, opts: { nested?: boolean; collapsible?: boolean }) => {
    const isActive = d.id === sessionId;
    const isKbd = kbdIndex >= 0 && flatVisible[kbdIndex]?.id === d.id;
    const canDuplicate = d.versions > 0 && !d.members;
    const canDelete = d.state !== "turn" && d.state !== "building";
    const metaIndent = opts.collapsible ? "pl-9" : d.members ? "pl-5" : "";
    return (
      <div
        key={d.id}
        data-kbd-active={isKbd ? "true" : undefined}
        className={cn(
          "group/row relative flex items-center rounded-md transition-colors",
          isActive ? "bg-primary/10 hover:bg-primary/15" : isKbd ? "bg-surface-3" : "hover:bg-surface-3",
        )}
      >
        {naming?.at === "list" && naming.id === d.id ? (
          <div className="w-full p-1">
            <NameField
              noun={naming.noun}
              said={naming.said}
              onSaid={(said) => setNaming({ ...naming, said })}
              onEnd={named}
            />
          </div>
        ) : (
          <>
            {opts.collapsible && (
              <button
                type="button"
                onClick={() => toggleCollapsed(d.id)}
                title={`${collapsed.has(d.id) ? "Expand" : "Collapse"} ${nameOf(d)} parts`}
                aria-label={`${collapsed.has(d.id) ? "Expand" : "Collapse"} ${nameOf(d)} parts`}
                aria-expanded={!collapsed.has(d.id)}
                className="ml-1 inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded text-dim transition-colors hover:bg-surface-2 hover:text-foreground"
              >
                {collapsed.has(d.id) ? <ChevronRightIcon className="size-3.5" /> : <ChevronDownIcon className="size-3.5" />}
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                close();
                onOpenDocument(d.id);
              }}
              className={cn(
                "flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md text-left outline-none",
                opts.nested ? "py-1.5 pr-2 pl-2" : opts.collapsible ? "py-1.5 pr-2 pl-1" : "px-2 py-1.5",
              )}
            >
              <span className="min-w-0 flex-1">
                <span className="flex min-w-0 items-center gap-1.5">
                  {d.members && <BoxesIcon aria-hidden className="size-3.5 shrink-0 text-dim" />}
                  <span className="truncate font-medium text-[13.5px] text-foreground leading-[18px]">{nameOf(d)}</span>
                </span>{" "}
                <span className={cn("mt-0.5 block truncate text-dim text-meta tabular-nums", metaIndent)}>
                  <DocSubline d={d} />
                </span>
              </span>
              {/* Right-aligned date and dedicated status gutter; fades out on desktop hover where inline row actions take the same slot. */}
              <span
                title={fullWhen(d.updatedAt)}
                className={cn(
                  "flex shrink-0 items-center gap-1.5 transition-opacity",
                  !phone && "group-focus-within/row:opacity-0 group-hover/row:opacity-0",
                )}
              >
                <span className="whitespace-nowrap text-dim text-meta tabular-nums">{compactWhen(d.updatedAt)}</span>
                <span className="inline-flex size-4 shrink-0 items-center justify-center">
                  {isActive ? <CheckIcon aria-hidden className="size-3.5 text-primary" /> : d.state && <StateMark state={d.state} />}
                </span>
              </span>
            </button>
            {/* On desktop, swaps cleanly into the timestamp slot on hover/focus; on touch screens, sits inline beside it with no overlap. */}
            <div
              className={cn(
                "flex shrink-0 items-center gap-0.5",
                phone ? "pr-1.5" : "pointer-events-none absolute top-1/2 right-1.5 -translate-y-1/2 opacity-0 transition-opacity group-focus-within/row:pointer-events-auto group-focus-within/row:opacity-100 group-hover/row:pointer-events-auto group-hover/row:opacity-100",
              )}
            >
              <button
                type="button"
                onClick={() => nameIt({ id: d.id, title: d.id === sessionId ? title : d.title }, "list", d.members ? "project" : "part")}
                title={`Rename ${nameOf(d)}`}
                aria-label={`Rename ${nameOf(d)}`}
                className="inline-flex size-6 pointer-coarse:size-8 cursor-pointer items-center justify-center rounded text-muted-foreground transition-colors hover:bg-surface-2 hover:text-foreground"
              >
                <PencilIcon className="size-3.5" />
              </button>
              {canDuplicate && (
                <button
                  type="button"
                  onClick={() => {
                    close();
                    onDuplicateDocument(d);
                  }}
                  title={`Duplicate ${nameOf(d)}: a new part from its latest version${d.partOf ? ", in its project" : ""}`}
                  aria-label={`Duplicate ${nameOf(d)}`}
                  className="inline-flex size-6 pointer-coarse:size-8 cursor-pointer items-center justify-center rounded text-muted-foreground transition-colors hover:bg-surface-2 hover:text-foreground"
                >
                  <CopyIcon className="size-3.5" />
                </button>
              )}
              {canDelete && (
                <button
                  type="button"
                  onClick={() => {
                    close();
                    onDeleteDocument(d);
                  }}
                  title={`Delete ${nameOf(d)}`}
                  aria-label={`Delete ${nameOf(d)}`}
                  className="inline-flex size-6 pointer-coarse:size-8 cursor-pointer items-center justify-center rounded text-muted-foreground transition-colors hover:bg-destructive/15 hover:text-destructive"
                >
                  <Trash2Icon className="size-3.5" />
                </button>
              )}
            </div>
          </>
        )}
      </div>
    );
  };

  // The bar after the logo, in its order across.
  const items: [key: string, node: ReactNode][] = [
    [
      "rail",
      rails?.rail && (
        <Button size="icon" variant={rails.rail.open ? "ghost" : "outline"} onClick={rails.rail.onToggle} title={`${rails.rail.open ? "Hide" : "Show"} the ${rails.rail.name}`} aria-label={`Toggle the ${rails.rail.name}`} aria-pressed={rails.rail.open}>
          <PanelLeftIcon />
        </Button>
      ),
    ],
    [
      "project",
      project &&
        // On a phone the project's name would push the part's off the bar: its mark alone leads back to it.
        (phone ? (
          <Button size="icon" variant="ghost" onClick={() => onOpenDocument(project.id)} title={`Open the project ${projectName}, which this part is of`} aria-label={`Open the project ${projectName}`}>
            <BoxesIcon />
          </Button>
        ) : (
          <button
            type="button"
            onClick={() => onOpenDocument(project.id)}
            title={`Open the project ${projectName}, which this part is of`}
            className="flex h-control min-w-0 max-w-[30%] shrink items-center gap-1 rounded-md px-2 text-body text-muted-foreground hover:bg-surface-3 hover:text-foreground"
          >
            <BoxesIcon className="size-4 shrink-0" />
            <span className="truncate">{projectName}</span>
            <ChevronRightIcon className="size-4 shrink-0" />
          </button>
        )),
    ],
    [
      "name",
      <Popover
        className="min-w-0"
        // On a phone the popover spans the viewport minus 24 px; header and footer stay pinned while only the middle list scrolls.
        panelClassName={cn("flex max-h-[70vh] flex-col overflow-hidden p-0", phone ? "mt-1.5 w-[calc(100vw-24px)]" : "w-[min(380px,calc(100vw-24px))]")}
        onOpenChange={(isOpen) => {
          // Closed by a click elsewhere, the rename field commits like any other; link name, search, and tab reset.
          if (!isOpen) {
            named(true);
            setLinking(false);
            setTab("recent");
            setKbdIndex(-1);
            search.onQuery("");
            return;
          }
          onRefreshDocuments();
          // On a phone the keyboard would cover the list, so the search waits for a tap there.
          if (!phone) requestAnimationFrame(() => searchRef.current?.focus());
        }}
        title={`Switch or rename a ${noun}, start a new one, or open an example${others ? `. ${others.said}` : ""}`}
        label={
          // Short of room the name is cut to what fits beside the switcher's mark, and gives way to it with no room for a letter
          // and its ellipsis: laid from the end, it waits on a second line the box never shows.
          <span className="flex h-control min-w-0 cursor-pointer flex-row-reverse flex-wrap items-center justify-end gap-x-1.5 gap-y-14 overflow-clip rounded-md px-2 hover:bg-surface-3">
            <ChevronsUpDownIcon className="h-full w-4 shrink-0 text-muted-foreground" />
            {others && <OthersMark state={others.state} />}
            <span className="min-w-0 max-w-fit grow basis-6 truncate font-semibold text-doc text-foreground">{name}</span>
          </span>
        }
      >
        {(close) => (
          <>
            {/* Pinned header: search + single-row creation controls */}
            <div className="shrink-0 border-border border-b bg-surface-2 px-2.5 pt-2.5 pb-2">
              {(documents.length > 0 || searching) && (
                <label className="mb-2 flex h-control items-center gap-2 rounded-md border border-border bg-surface px-2.5 transition-colors focus-within:border-ring focus-within:ring-2 focus-within:ring-primary/15">
                  <SearchIcon className="size-4 shrink-0 text-dim" />
                  <input
                    data-framed
                    ref={searchRef}
                    type="search"
                    value={search.query}
                    onChange={(e) => {
                      search.onQuery(e.target.value);
                      setKbdIndex(e.target.value.trim() ? 0 : -1);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "ArrowDown" && !showingExamples && flatVisible.length > 0) {
                        e.preventDefault();
                        setKbdIndex((i) => Math.min(flatVisible.length - 1, i + 1));
                        return;
                      }
                      if (e.key === "ArrowUp" && !showingExamples && flatVisible.length > 0) {
                        e.preventDefault();
                        setKbdIndex((i) => Math.max(0, i - 1));
                        return;
                      }
                      if (e.key !== "Enter") return;
                      const picked = kbdIndex >= 0 ? flatVisible[kbdIndex] : searching ? search.found?.[0] : undefined;
                      if (!picked) return;
                      // The press would go on to the switcher's button, focused as it closes, and open it again.
                      e.preventDefault();
                      close();
                      onOpenDocument(picked.id);
                    }}
                    placeholder="Search parts by name or program"
                    aria-label="Search parts"
                    className="min-w-0 flex-1 bg-transparent text-body text-foreground outline-none placeholder:text-dim [&::-webkit-search-cancel-button]:hidden"
                  />
                  {searching && (
                    <button
                      type="button"
                      onClick={() => {
                        search.onQuery("");
                        setKbdIndex(-1);
                        searchRef.current?.focus();
                      }}
                      aria-label="Clear search"
                      className="inline-flex size-5 cursor-pointer items-center justify-center rounded text-dim hover:bg-surface-3 hover:text-foreground"
                    >
                      <XIcon className="size-3.5" />
                    </button>
                  )}
                  {!phone && (
                    <kbd aria-hidden className="inline-flex h-[18px] shrink-0 items-center justify-center rounded border border-border bg-surface-2 px-1 font-mono text-[11px] text-dim leading-none">
                      ↵
                    </kbd>
                  )}
                </label>
              )}

              <div className={cn("grid gap-1.5", site ? "grid-cols-[1fr_1fr_auto]" : "grid-cols-2")}>
                <button
                  type="button"
                  title="Start a new part"
                  onClick={() => {
                    close();
                    onNewDocument();
                  }}
                  className="inline-flex h-[30px] cursor-pointer items-center justify-center gap-1.5 rounded-md bg-surface-3 px-2.5 font-medium text-[13px] text-foreground transition-colors hover:bg-surface-3/80 hover:brightness-110"
                >
                  <FilePlus2Icon className="size-3.5 shrink-0 text-primary" />
                  <span className="truncate">New part</span>
                </button>
                <button
                  type="button"
                  title="Several parts that fit together, each with its own chat, and a lead that plans them"
                  onClick={() => {
                    close();
                    onNewProject();
                  }}
                  className="inline-flex h-[30px] cursor-pointer items-center justify-center gap-1.5 rounded-md bg-surface-3 px-2.5 font-medium text-[13px] text-foreground transition-colors hover:bg-surface-3/80 hover:brightness-110"
                >
                  <FolderPlusIcon className="size-3.5 shrink-0 text-primary" />
                  <span className="truncate">New project</span>
                </button>
                {site && (
                  <button
                    type="button"
                    aria-label="Open a shared part…"
                    title="Paste its link: someone's shared program becomes a part of yours"
                    onClick={() => {
                      close();
                      site.onOpenShared();
                    }}
                    className="inline-flex h-[30px] cursor-pointer items-center justify-center gap-1.5 rounded-md bg-surface-3 px-2.5 font-medium text-[13px] text-foreground transition-colors hover:bg-surface-3/80 hover:brightness-110"
                  >
                    <LinkIcon className="size-3.5 shrink-0 text-muted-foreground" />
                    <span>Shared…</span>
                  </button>
                )}
              </div>
            </div>

            {/* Sub-bar: Recent | Examples view tabs + contextual inline open-doc controls */}
            {(searching || documents.length > 0 || examples.length > 0 || nameable || link) && (
              <div className="flex min-h-9 shrink-0 items-center justify-between gap-2 border-border border-b px-2.5 py-1.5">
                {searching ? (
                  <p className="font-medium text-dim text-meta tabular-nums">
                    {!search.found ? "Searching…" : listed.length === 0 ? "No matching parts" : `${listed.length} matching ${listed.length === 1 ? "part" : "parts"}`}
                  </p>
                ) : documents.length > 0 && examples.length > 0 ? (
                  <div role="tablist" aria-label="Document list" className="inline-flex items-center rounded-md bg-surface p-0.5">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={tab === "recent"}
                      onClick={() => {
                        setTab("recent");
                        setKbdIndex(-1);
                      }}
                      className={cn(
                        "inline-flex h-[22px] cursor-pointer items-center rounded px-2 font-medium text-meta transition-colors",
                        tab === "recent" ? "bg-surface-3 text-foreground" : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      Recent
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={tab === "examples"}
                      onClick={() => {
                        setTab("examples");
                        setKbdIndex(-1);
                      }}
                      className={cn(
                        "inline-flex h-[22px] cursor-pointer items-center gap-1 rounded px-2 font-medium text-meta transition-colors",
                        tab === "examples" ? "bg-surface-3 text-foreground" : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      <span>Examples</span>
                      <span className="font-normal text-dim tabular-nums">{examples.length}</span>
                    </button>
                  </div>
                ) : examples.length > 0 && documents.length === 0 ? (
                  <p className="font-medium text-dim text-meta">Examples</p>
                ) : documents.length > 0 ? (
                  <p className="font-medium text-dim text-meta">{documents.some((d) => d.members) ? "Recent parts and projects" : "Recent parts"}</p>
                ) : (
                  <span />
                )}

                <div className="flex shrink-0 items-center gap-1">
                  {link && (
                    <button
                      type="button"
                      aria-label="Change link name"
                      title={`Change link name: part("${link.name}") in the project's programs, which are rewritten`}
                      onClick={() => {
                        if (naming?.at === "top") named(false);
                        setLinking((on) => !on);
                      }}
                      className="inline-flex h-6 max-w-32 cursor-pointer items-center rounded bg-primary/12 px-1.5 font-mono text-[11.5px] text-primary transition-colors hover:bg-primary/20"
                    >
                      <span className="truncate">{`part("${link.name}")`}</span>
                    </button>
                  )}
                  {nameable && (
                    <button
                      ref={renameBtnRef}
                      type="button"
                      aria-label={`Rename ${noun}`}
                      title={`Rename ${noun}`}
                      onClick={() => nameIt({ id: sessionId, title }, "top", noun)}
                      className="inline-flex h-6 cursor-pointer items-center gap-1 rounded px-1.5 text-meta text-muted-foreground transition-colors hover:bg-surface-3 hover:text-foreground"
                    >
                      <PencilIcon className="size-3 shrink-0" />
                      <span>Rename</span>
                    </button>
                  )}
                </div>
              </div>
            )}

            {/* Inline editor drawer for current document rename or project link name */}
            {naming?.at === "top" && (
              <div className="shrink-0 border-border border-b bg-surface px-2.5 py-2">
                <NameField
                  noun={naming.noun}
                  said={naming.said}
                  onSaid={(said) => setNaming({ ...naming, said })}
                  onEnd={named}
                  onEnter={close}
                  returnFocus={() => renameBtnRef.current?.focus()}
                />
              </div>
            )}
            {link && linking && (
              <div className="shrink-0 border-border border-b bg-surface px-2.5 py-2">
                <LinkNameField name={link.name} onRename={link.onRename} onDone={() => setLinking(false)} />
              </div>
            )}

            {/* Scrollable middle region: recents/search results or examples */}
            <div ref={listRef} className="thin-scrollbar min-h-0 flex-1 overflow-y-auto p-1.5">
              {showingExamples ? (
                <div className="space-y-0.5">
                  {examples.map((e) => (
                    <button
                      key={e.id}
                      type="button"
                      onClick={() => {
                        close();
                        onOpenExample(e.id);
                      }}
                      className="flex w-full cursor-pointer items-start gap-2.5 rounded-md p-2 text-left transition-colors hover:bg-surface-3"
                    >
                      <span className="mt-0.5 grid size-8 shrink-0 place-items-center rounded-md border border-border bg-surface">
                        <ExampleGlyph id={e.id} />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block font-medium text-[13.5px] text-foreground leading-[18px]">{e.title}</span>{" "}
                        <span className="mt-0.5 line-clamp-2 block text-meta text-muted-foreground">{e.description}</span>
                      </span>
                    </button>
                  ))}
                </div>
              ) : (
                <div className="space-y-0.5">
                  {groups.map(({ d, children }) =>
                    children.length > 0 ? (
                      <div key={d.id}>
                        {renderDocRow(d, close, { collapsible: true })}
                        {!collapsed.has(d.id) && (
                          <div className="my-0.5 ml-4 space-y-0.5 border-border border-l pl-2">
                            {children.map((child) => renderDocRow(child, close, { nested: true }))}
                          </div>
                        )}
                      </div>
                    ) : (
                      renderDocRow(d, close, {})
                    ),
                  )}
                  {listed.length > LISTED && (
                    <button
                      type="button"
                      onClick={() => searchRef.current?.focus()}
                      title={searching ? "Add to the search to narrow it" : "Search by name or program to find one"}
                      className="mt-1 flex h-8 w-full cursor-pointer items-center gap-2 rounded-md px-2 text-meta text-muted-foreground transition-colors hover:bg-surface-3 hover:text-foreground"
                    >
                      <SearchIcon className="size-3.5 shrink-0 text-dim" />
                      <span>{`${listed.length - LISTED} more ${searching ? "matching" : listed.length - LISTED === 1 ? "part" : "parts"}`}</span>
                      <span className="ml-auto text-dim">{searching ? "Narrow search" : "Search to find"}</span>
                    </button>
                  )}
                </div>
              )}
            </div>

            {/* Pinned footer: workspace libraries (Kits, Inventory) + subtle keyboard hint */}
            {hasFooter && (
              <div className="flex shrink-0 items-center justify-between gap-2 border-border border-t bg-surface/60 px-2 py-1.5">
                <div className="flex items-center gap-1">
                  {site?.onKits && (
                    <button
                      type="button"
                      title="Code people published that knows one kind of part"
                      onClick={() => {
                        close();
                        site.onKits?.();
                      }}
                      className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded px-2 font-medium text-[12.5px] text-muted-foreground transition-colors hover:bg-surface-3 hover:text-foreground"
                    >
                      <PackageIcon className="size-3.5 shrink-0 text-dim" />
                      <span>Kits…</span>
                    </button>
                  )}
                  {CAD_LINKS.map((l) => (
                    <button
                      key={l.href}
                      type="button"
                      title={l.about}
                      onClick={() => {
                        close();
                        window.open(l.href, "_blank", "noopener");
                      }}
                      className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded px-2 font-medium text-[12.5px] text-muted-foreground transition-colors hover:bg-surface-3 hover:text-foreground"
                    >
                      <l.icon className="size-3.5 shrink-0 text-dim" />
                      <span>{l.label}</span>
                    </button>
                  ))}
                </div>
                {!phone && documents.length > 0 && (
                  <div aria-hidden className="flex items-center gap-1 text-dim">
                    <kbd className="inline-flex h-[18px] items-center justify-center rounded border border-border bg-surface-2 px-1 font-mono text-[11px] leading-none">↑↓</kbd>
                    <kbd className="inline-flex h-[18px] items-center justify-center rounded border border-border bg-surface-2 px-1 font-mono text-[11px] leading-none">↵</kbd>
                  </div>
                )}
              </div>
            )}
          </>
        )}
      </Popover>,
    ],
    ["state", <StateChip state={state} phone={phone} />],
    ["space", <span className="flex-1" data-drag />],
    ["waiting", waiting],
    [
      "undo",
      state.kind !== "empty" && (
        <Button
          variant="ghost"
          size="default"
          className="px-2 sm:px-3"
          disabled={!undo || busy}
          onClick={onUndo}
          title={undo ? `Undo: back to version #${undo.version} (${undo.label}). Ctrl+Z` : "Nothing to undo"}
          aria-label="Undo"
        >
          <Undo2Icon />
          <span className="hidden md:inline">Undo</span>
        </Button>
      ),
    ],
    [
      "redo",
      state.kind !== "empty" && redo && (
        <Button variant="ghost" size="default" className="px-2 sm:px-3" disabled={busy} onClick={onRedo} title={`Redo: forward to version #${redo.version} (${redo.label}). Ctrl+Shift+Z or Ctrl+Y`} aria-label="Redo">
          <Redo2Icon />
          <span className="hidden md:inline">Redo</span>
        </Button>
      ),
    ],
    ["export", state.kind !== "empty" && exportMenu],
    ["tabs", state.kind !== "empty" && tabButtons],
    [
      "inspector",
      rails && (
        <Button size="icon" variant={rails.inspectorOpen ? "ghost" : "outline"} onClick={rails.onInspector} title={rails.inspectorOpen ? "Hide the inspector" : "Show the inspector"} aria-label="Toggle the inspector" aria-pressed={rails.inspectorOpen}>
          <PanelRightIcon />
        </Button>
      ),
    ],
    ["update", update],
    ["settings", settings],
  ];
  return (
    <header className="titlebar flex h-14 shrink-0 items-center gap-2 border-border border-b bg-surface [--bar-x:--spacing(2)] sm:[--bar-x:--spacing(3)]">
      <a
        href="/"
        // A plain click is New, in this page; one that asks for another tab or window is the link's.
        onClick={(e) => {
          if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
          e.preventDefault();
          onNewDocument();
        }}
        className="flex shrink-0 items-center gap-2 rounded-md px-1 py-1"
        title={`${brand().name} — a new part`}
        aria-label={`${brand().name} home`}
      >
        <Brand />
      </a>
      {items.map(([key, node]) => (
        <Fragment key={key}>{node}</Fragment>
      ))}
    </header>
  );
}

/** What a document is: a part, or a project of parts. */
type Noun = "part" | "project";

/** A document being named: the name it has, whether the field is in the top drawer or on its line of the list, what it is, and what the field says. */
interface Naming {
  id: string;
  title?: string;
  at: "top" | "list";
  noun: Noun;
  said: string;
}

/**
 * A document's name in a field, all of it selected: Enter and leaving it keep
 * the name, Escape cancels. Ended by a key, focus returns to `returnFocus` (or
 * the row's button), or where `onEnter` puts it.
 */
function NameField({
  noun,
  said,
  onSaid,
  onEnd,
  onEnter,
  returnFocus,
}: {
  noun: Noun;
  said: string;
  onSaid: (said: string) => void;
  onEnd: (keep: boolean) => void;
  onEnter?: () => void;
  returnFocus?: () => void;
}) {
  const label = noun === "project" ? "Project name" : "Part name";
  return (
    <Input
      autoFocus
      data-own-escape
      value={said}
      maxLength={TITLE_MAX}
      aria-label={label}
      placeholder={label}
      autoComplete="off"
      spellCheck={false}
      className="px-2.5 text-body md:text-body"
      onFocus={(e) => e.target.select()}
      onChange={(e) => onSaid(e.target.value)}
      onBlur={() => onEnd(true)}
      onKeyDown={(e) => {
        // A word still being composed takes its own Enter and Escape.
        if (e.nativeEvent.isComposing || (e.key !== "Enter" && e.key !== "Escape")) return;
        e.preventDefault();
        const row = e.currentTarget.closest(".group\\/row");
        if (e.key === "Enter") {
          onEnd(true);
          if (onEnter) onEnter();
          else requestAnimationFrame(() => row?.querySelector("button")?.focus());
          return;
        }
        onEnd(false);
        requestAnimationFrame(() => (returnFocus ? returnFocus() : row?.querySelector("button")?.focus()));
      }}
    />
  );
}

/** Where the build stands; on a phone only while that is news — a saved part says nothing, and the name keeps the width. */
function StateChip({ state, phone }: { state: BuildState; phone: boolean }) {
  const spec = {
    loading: { icon: LoaderIcon, text: "Loading", tone: "text-muted-foreground", spin: true },
    empty: { icon: null, text: "", tone: "", spin: false },
    building: { icon: LoaderIcon, text: "Building", tone: "text-primary", spin: true },
    rendering: { icon: LoaderIcon, text: "Rendering", tone: "text-muted-foreground", spin: true },
    failed: { icon: CircleAlertIcon, text: "Build failed", tone: "text-destructive", spin: false },
    saved: { icon: CheckIcon, text: "Saved", tone: "text-muted-foreground", spin: false },
    offline: { icon: WifiOffIcon, text: "Reconnecting", tone: "text-warning", spin: false },
  }[state.kind];
  if (!spec.icon || (phone && state.kind === "saved")) return null;
  const Icon = spec.icon;
  const version = "version" in state ? ` · v${state.version}` : "";
  return (
    <span className={cn("flex shrink-0 items-center gap-1.5 rounded-full border border-border px-2 py-0.5 text-meta", spec.tone)} aria-live="polite" title={state.kind === "failed" ? `The last change did not build; version ${state.version} is on screen` : state.kind === "offline" ? "The connection to the server dropped; retrying" : undefined}>
      <Icon className={cn("size-3.5", spec.spin && "animate-spin")} />
      <span className="hidden sm:inline">
        {spec.text}
        {version}
      </span>
    </span>
  );
}
