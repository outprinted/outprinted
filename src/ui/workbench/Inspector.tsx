import { PanelRightCloseIcon } from "lucide-react";
import { useState } from "react";
import { post } from "../state/fetch";
import { movedOn } from "../state/history";
import { usePanelEdits } from "../state/panel";
import type { DocumentView } from "../../shared/types";
import { History } from "./History";
import { CAD_TABS } from "../cad/workbench";
import type { DocumentSummary } from "./AppBar";
import { Files } from "./Files";
import { Parts } from "./Parts";
import { usePickedFaces } from "./PickedFace";
import { Program } from "./Program";
import type { Ask } from "./rail";
import { Button } from "@platform/ui/button.tsx";
import { Tabs } from "@platform/ui/tabs.tsx";

/**
 * The document, editable by hand, docked beside the model: Parameters is the
 * program's controls (see Program, which stays mounted across every tab so
 * nothing in hand is lost), Project is the parts of a project, each a
 * document (Parts; named apart from the viewport's Parts, a build's
 * solids), Files is the project — the main file, what the agent
 * wrote and what the person adds, each opened to read and a note to edit
 * (Files, kept the same way once opened, so a note being written outlives a
 * look at another tab) — then the CAD tabs (`CAD_TABS`: Print), and History is every successful render
 * with what it changed and a way back to it (History). The parameters' edits, from Parameters or from a
 * setting the steps name, are one queue held here (state/panel.ts); they go
 * through the same serialized render the model uses, so a bad edit rolls
 * back and says why, and every applied edit becomes a version History can
 * return to.
 */

/** The inspector's own tabs, and a CAD tab's by its id (`CAD_TABS`). */
export type InspectorTab = "params" | "files" | "history" | "parts" | (string & {});

interface Props {
  sessionId: string;
  /** The document's view, null until it is read: the program and its panel, the history, and what Files and a CAD tab are of. */
  view: DocumentView | null;
  busy: boolean;
  tab: InspectorTab;
  onTab: (tab: InspectorTab) => void;
  focus: { param: string; n: number } | null;
  checking: boolean;
  onWorking: (working: boolean) => void;
  /** Absent where the inspector cannot be closed (the phone's Controls view). */
  onClose?: () => void;
  /** How a button of Files or a CAD tab asks (rail.ts): a model file to rebuild, the steps written, a shop's link for each part. */
  onAsk: (a: Ask) => void;
  /** Asking hands the request to the person's own agent: there is no rail on the page (rail.ts TabProps `own`). */
  own: boolean;
  /** A request may start now (rail.ts TabProps `asks`). */
  asks: boolean;
  /** The file Files shows open, or null for its list. */
  file: string | null;
  onFile: (path: string | null) => void;
  /** Files dropped on the window, for Files to add, which says it took them (`onDropped`). */
  dropped: File[] | null;
  onDropped: () => void;
  /** The person's documents as the switcher lists them, live: what Parts says of each part. */
  documents: DocumentSummary[];
  onOpenDocument: (id: string) => void;
}

export function Inspector({ sessionId, view, busy, tab, onTab, focus, checking, onWorking, onClose, onAsk, own, asks, file, onFile, dropped, onDropped, documents, onOpenDocument }: Props) {
  const panel = view?.panel ?? null;
  const history = view?.history ?? [];
  const project = view?.project;
  /** The build on screen; null where none is, undefined before the view is read. */
  const build = view ? (view.build ?? null) : undefined;
  const [error, setError] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const [slot, setSlot] = useState<HTMLSpanElement | null>(null);
  /** The latest edit does not build: the version on screen, the last good one, which the status bar names too (CheckSummary.tsx); null where none has built. */
  const failed = view?.report?.ok === false ? { shown: view.build ? history.length : null } : null;
  const edits = usePanelEdits({ sessionId, code: view?.code ?? "", panel, rev: view?.rev ?? 0, onWorking });
  // Mounted at its first opening rather than with the page, so its list is not read for a person who never opens it.
  const [filesOpened, setFilesOpened] = useState(tab === "files");
  if (tab === "files" && !filesOpened) setFilesOpened(true);

  const run = async (body: unknown) => {
    setWorking(true);
    setError(null);
    try {
      const r = await post(sessionId, body);
      if (!r.ok) setError(r.error ?? "failed");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setWorking(false);
    }
  };

  const disabled = busy || working;
  const notProgram = tab !== "params";
  // Here and not in the tab, as the faces picked are dragged on the stage whichever tab shows.
  const picked = usePickedFaces(sessionId, edits, disabled);

  return (
    <div className="flex h-full min-h-0 flex-col bg-surface">
      <div className="flex h-12 shrink-0 items-center gap-1 border-border border-b px-2">
        {/* The tabs scroll sideways where the panel is narrower than they are — a phone's screen, a rail dragged
            narrow — so the render control and the close button beside them stay inside it rather than past its edge;
            the padding keeps a tab's focus ring inside the scrolling row. Set closer than the kit's tabs, so all of
            them fit beside Render and the close button as the rail starts (layout.ts RAIL). */}
        <Tabs
          className="-mx-1 min-w-0 gap-0.5 overflow-x-auto p-1 *:px-2 [scrollbar-width:none]"
          label="Inspector"
          value={tab}
          onChange={onTab}
          items={[
            ...(view?.members || view?.partOf ? [{ id: "parts", label: "Project", title: "The project's parts, and how each stands" }] : []),
            { id: "params", label: "Parameters" },
            { id: "files", label: "Files" },
            ...CAD_TABS.map((t) => ({ id: t.id, label: t.label, title: t.title })),
            { id: "history", label: <>History{history.length ? <span className="text-dim text-meta">{history.length}</span> : null}</> },
          ]}
        />
        <span className="flex-1" />
        <span ref={setSlot} className="contents" />
        {onClose && (
          <Button size="icon" variant="ghost" onClick={onClose} title="Hide the inspector" aria-label="Hide the inspector">
            <PanelRightCloseIcon />
          </Button>
        )}
      </div>

      <div className={notProgram ? "hidden" : "flex min-h-0 flex-1 flex-col"}>
        <Program sessionId={sessionId} edits={edits} picked={picked} busy={disabled} baseline={view?.baseline} focus={focus} checking={checking} failed={failed} slot={notProgram ? null : slot} />
      </div>

      {filesOpened && (
        <div className={tab === "files" ? "flex min-h-0 flex-1 flex-col" : "hidden"}>
          <Files sessionId={sessionId} project={project} draft={!!view?.draft} busy={busy} onAsk={onAsk} open={file} onOpen={onFile} dropped={dropped} onDropped={onDropped} />
        </div>
      )}

      {CAD_TABS.map(({ id, component: Tab }) => tab === id && <Tab key={id} sessionId={sessionId} view={view} build={build} project={project} edits={edits} busy={disabled} ask={onAsk} own={own} asks={asks} />)}

      {tab === "parts" && <Parts sessionId={sessionId} view={view} documents={documents} onOpen={onOpenDocument} />}

      {tab === "history" && <History sessionId={sessionId} history={history} controls={panel?.params ?? []} turnVersions={view?.turnVersions ?? {}} turnsSaid={view?.turnsSaid} moved={movedOn(view)} disabled={disabled} error={error} working={working} run={(body) => void run(body)} onOpenDocument={onOpenDocument} />}
    </div>
  );
}
