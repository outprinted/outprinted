import { CircleAlertIcon, CircleCheckIcon, CircleDashedIcon, CircleXIcon, InfoIcon, ListChecksIcon, LoaderIcon, LocateFixedIcon, WrenchIcon } from "lucide-react";
import type { ReactNode } from "react";
import type { BuildReport, CheckItem, Fault, Intended, Level, Spot } from "../../shared/types";
import { CadDetails } from "../cad/Details";
import { showSpot } from "../cad/spot";
import { CAD_PAGE_WORDS } from "../cad/words";
import { CAD_CHECKS } from "../cad/workbench";
import { cn } from "@platform/ui/utils.ts";
import { Popover } from "@platform/ui/popover.tsx";
import { Button } from "@platform/ui/button.tsx";
import { useUndo } from "@platform/ui/undo.tsx";
import { sendJson } from "@platform/ui/fetch.ts";
import { plural } from "@platform/shared/fmt.ts";

/**
 * The status bar under the model: what was built and what the checks say
 * about it, in one line, with the whole report a click away. The list comes
 * worded with the document (session.ts viewOf, engine/checks/checks.ts), and so
 * do its color and its count. Errors are never folded away — a failed build
 * says so here in full view, along with which version the model on screen
 * actually is. When the build has things to look at, Fix asks for them all
 * to be fixed in one turn, through the rail beside the workbench (the
 * agent's conversation), or, with none, hands that request to an agent of
 * the person's own (copy.tsx); the server words it either way. What the
 * panel says of the build itself under its version is CAD's (Details.tsx),
 * and what it calls the build and its sections are words.ts's.
 * On a phone a build with nothing to look at gives up the row: its tick sits
 * in the corner of the model, and the row comes back with the first problem.
 *
 * A thing to look at the person means to have is marked Intended in the
 * report (the intended route, engine/checks/intended.ts): from then on it is
 * not counted nor sent by Fix, and it sits under "Marked intended", as does
 * each mark the build on screen no longer has as it was marked, each with
 * Unmark. Each is done at once and comes back with the kit's Undo.
 *
 * An item that says where on the part it is (CheckItem `spot`) is a button:
 * the view turns to the place and rings it (spot.ts).
 */

const ICON: Record<Level, typeof CircleCheckIcon> = { ok: CircleCheckIcon, info: InfoIcon, warn: CircleAlertIcon, error: CircleXIcon };
const TONE: Record<Level, string> = { ok: "text-success", info: "text-info", warn: "text-warning", error: "text-destructive" };

export function CheckSummary({
  report,
  built,
  version,
  items,
  level,
  problems,
  line,
  checking,
  building,
  rendering,
  onScreen,
  onParam,
  onFix,
  own = false,
  compact = false,
  tucked = false,
  sessionId,
  intended = [],
  project = false,
}: {
  report: BuildReport | null;
  built?: BuildReport;
  /** The version the geometry on screen is, 1-based. */
  version: number;
  /** What the checks say about the build on screen, the sweep's verdict with them. */
  items: CheckItem[];
  /** The color of it all, and how many of the items are things to look at (the document's view). */
  level: Level;
  problems: number;
  /** What the build on screen is, in one line, in its kind's words (DocumentView.line). */
  line?: string;
  checking: boolean;
  /** The model is running a turn. */
  building: boolean;
  /** A hand edit is rendering. */
  rendering: boolean;
  /** A build is on screen. */
  onScreen: boolean;
  onParam: (name: string) => void;
  /** Asks for the problems to be fixed; absent when nothing can be asked now. */
  onFix?: () => void;
  /** Where Fix hands its request to an agent of the person's own rather than starting a turn: there is no rail on the page (copy.tsx). */
  own?: boolean;
  /** A phone's: all clear is a tick over the model's corner, not a row. */
  compact?: boolean;
  /** The stage's foot is a tab's own: compact and with nothing wrong, it stays out of its way. */
  tucked?: boolean;
  /** The document the marks are kept on; none, nothing is marked. */
  sessionId?: string;
  /** The faults marked intended, as kept with the document (DocumentView `intended`). */
  intended?: Intended[];
  /** The document is a project, whose build is its assembly. */
  project?: boolean;
}) {
  const undo = useUndo();
  const marking = sessionId ? marksOf(sessionId, undo.offer) : undefined;
  const failed = report?.ok === false;
  const shown = failed ? built : report;
  // The problems of the build on screen; while the program does not build, those are of an older version.
  const fix = !failed && problems && !building && !rendering ? onFix : undefined;

  // Nothing built, or its checks not in yet: no color, since nothing has passed.
  const Icon = report ? ICON[level] : CircleDashedIcon;
  const tone = report ? TONE[level] : "text-dim";
  // A check whose section has nothing yet has not been run on this build: the pass says so.
  const section = CAD_CHECKS.section;
  let headline: string;
  if (failed) headline = onScreen ? `Build failed · showing v${version}, the last good build` : "The program does not build";
  else if (!report) headline = onScreen ? "Loading checks…" : project ? "No assembly yet" : "No part yet";
  else if (problems) headline = `${plural(problems, "thing")} to look at`;
  else headline = !items.some((i) => section.mine(i)) ? `Checks passed · ${section.pending}` : "Checks passed";

  const details = (close: () => void) => (
    <Report
      failed={failed}
      error={report?.error}
      shown={shown}
      version={version}
      items={items}
      checking={checking}
      onParam={(name) => {
        close();
        onParam(name);
      }}
      onSpot={
        sessionId
          ? (spot) => {
              close();
              showSpot(sessionId, spot);
            }
          : undefined
      }
      onFix={
        fix &&
        (() => {
          close();
          fix();
        })
      }
      problems={problems}
      own={own}
      intended={intended}
      marking={marking}
      notice={undo.notice}
      project={project}
    />
  );
  const panel = "w-[min(560px,calc(100vw-24px))] max-h-[min(70vh,640px)] overflow-y-auto thin-scrollbar p-0";

  if (compact && tucked && report && !failed && !problems && !building && !rendering) return null;
  if (compact && report && !failed && !problems && !building && !rendering)
    return (
      <Popover
        side="top"
        align="end"
        className="absolute right-2 bottom-2 z-10"
        panelClassName={panel}
        title="The checks on this build, in detail"
        label={
          <span className="flex size-9 items-center justify-center rounded-full border border-border bg-surface/90 shadow-lg">
            <Icon className={cn("size-5", tone)} aria-hidden />
            <span className="sr-only" aria-live="polite">
              {headline}
            </span>
          </span>
        }
      >
        {details}
      </Popover>
    );

  return (
    <div className="flex h-10 shrink-0 items-center gap-3 border-border border-t bg-surface px-3 text-meta" role="region" aria-label="Build status">
      {building || rendering ? (
        <span className="flex shrink-0 items-center gap-1.5 text-muted-foreground" role="status" aria-live="polite">
          <LoaderIcon className="size-4 animate-spin" />
          {building ? "The model is building…" : "Rendering…"}
        </span>
      ) : null}
      <Popover
        side="top"
        align="start"
        disabled={!report && !onScreen}
        className={cn("min-w-0", compact && "flex-1")}
        panelClassName={panel}
        title="The checks on this build, in detail"
        label={
          <span className="flex h-8 min-w-0 items-center gap-2 rounded-md px-2 hover:bg-surface-3">
            <Icon className={cn("size-4 shrink-0", tone)} />
            <span className={cn("truncate font-medium", failed ? "text-destructive" : "text-foreground")} aria-live="polite">
              {headline}
            </span>
            <ListChecksIcon className={cn("size-4 shrink-0 text-dim", compact && "ml-auto")} />
          </span>
        }
      >
        {details}
      </Popover>
      {fix && (
        <Button onClick={fix} size="sm" variant="outline" title={own ? "Copy a request to fix everything the checks flag, for your agent" : "Ask the model to fix everything the checks flag, in one turn"}>
          <WrenchIcon />
          {problems === 1 ? "Fix it" : `Fix all ${problems}`}
        </Button>
      )}
      {/* The line has only the room the headline leaves, which keeps its words whole; in it the line's parts ("60 × 50 × 70 mm", "· 36.1 cm³",
          "· 1 body") give way from the end, each whole: one with no room waits on a second line the row never shows, the empty mark first
          letting even the first go there. A part cut short read as another number. */}
      {line && (
        <span data-testid="build-line" className="hidden h-[1lh] min-w-0 grow basis-0 flex-wrap justify-end gap-y-14 overflow-hidden font-mono text-muted-foreground sm:flex" title={CAD_PAGE_WORDS.status.line}>
          <span aria-hidden />
          {line.split(" · ").map((part, i) => (
            <span key={i} className="whitespace-pre">
              {i ? ` · ${part}` : part}
            </span>
          ))}
        </span>
      )}
    </div>
  );
}

/** How the report marks a fault intended and takes a mark back, each a request of the intended route, offered back with Undo. */
interface Marking {
  mark(item: CheckItem): void;
  unmark(mark: Intended): void;
}

const query = (f: Fault) => `kind=${encodeURIComponent(f.kind)}${f.place ? `&place=${encodeURIComponent(f.place)}` : ""}`;

function marksOf(sessionId: string, offer: (said: string, undo: () => unknown) => void): Marking {
  const route = `/api/session/${sessionId}/intended`;
  const put = (mark: Fault & Partial<Intended>) => sendJson(route, mark);
  const take = (f: Fault) => fetch(`${route}?${query(f)}`, { method: "DELETE" });
  return {
    mark: (item) => {
      if (!item.fault) return;
      const fault = item.fault;
      void put({ ...fault, said: item.title }).then((r) => r.ok && offer(`Marked intended: ${item.title}`, () => take(fault)));
    },
    unmark: (mark) => void take(mark).then((r) => r.ok && offer(`Unmarked: ${mark.said}`, () => put(mark))),
  };
}

function Report({ failed, error, shown, version, items: all, checking, onParam, onSpot, onFix, problems, own, intended, marking, notice, project }: { failed: boolean; error?: string; shown?: BuildReport | null; version: number; items: CheckItem[]; checking: boolean; onParam: (name: string) => void; onSpot?: (spot: Spot) => void; onFix?: () => void; problems: number; own: boolean; intended: Intended[]; marking?: Marking; notice: ReactNode; project: boolean }) {
  // Faults and facts of the build, printing advice apart from them, the parameter checks' section (`CAD_CHECKS`), and the program's own messages; what is marked intended under its own heading.
  const section = CAD_CHECKS.section;
  const mine = (i: CheckItem) => section.mine(i);
  const items = all.filter((i) => !i.intended);
  const surface = items.filter((i) => !mine(i) && !i.advice && !i.id.startsWith("diag"));
  const advice = items.filter((i) => i.advice);
  const found = items.filter((i) => i.id.startsWith("diag") && !i.advice);
  const markable = (i: CheckItem) => !!marking && !!i.fault && !i.advice && (i.level === "warn" || i.level === "error");
  const intend = (i: CheckItem) => (markable(i) ? <Button size="xs" variant="ghost" className="shrink-0" onClick={() => marking!.mark(i)} title="This is meant so: stop counting it, and leave it out of Fix">Intended</Button> : null);
  return (
    <div className="text-body">
      {notice && <div className="border-border border-b p-2">{notice}</div>}
      {failed && (
        <section className="border-border border-b bg-destructive/10 p-3">
          <h3 className="font-medium text-destructive">The current program does not build</h3>
          <p className="mt-1 text-meta text-muted-foreground">
            {shown ? `The model on screen, the checks below and every export are of version #${version}, the last successful build.` : `There is no successful build of this ${project ? "assembly" : "part"} yet.`}{" "}
            {own ? "Fix it with your coding agent, or undo." : "Ask the model to fix it, or undo."}
          </p>
          {error && <pre className="thin-scrollbar mt-2 max-h-40 overflow-auto whitespace-pre-wrap rounded-md bg-background p-2 font-mono text-destructive text-meta">{error}</pre>}
        </section>
      )}
      {shown?.ok && (
        <section className="border-border border-b p-3">
          <div className="flex items-center gap-2">
            <h3 className="font-medium text-foreground">Version #{version}</h3>
            {onFix && (
              <Button className="ml-auto" onClick={onFix} size="xs" variant="outline" title={own ? "Copy a request to fix everything flagged below, for your agent" : "Ask the model to fix everything flagged below, in one turn"}>
                <WrenchIcon />
                {problems === 1 ? "Fix the problem" : `Fix all ${problems} problems`}
              </Button>
            )}
          </div>
          <CadDetails report={shown} />
        </section>
      )}
      <Section title={CAD_PAGE_WORDS.status.items} items={surface} empty={shown?.ok ? "Nothing to report." : undefined} onSpot={onSpot} action={intend} />
      <Section title="Found in the build" items={found} onSpot={onSpot} action={intend} />
      <Section title={CAD_PAGE_WORDS.status.advice} items={advice} onSpot={onSpot} />
      <Section title={section.title} items={items.filter(mine)} empty={checking ? section.running : section.none} onParam={onParam} action={intend} />
      <Marked items={all.filter((i) => i.intended)} intended={intended} marking={marking} />
      <p className="p-3 text-dim text-meta">{CAD_PAGE_WORDS.status.caveat}</p>
    </div>
  );
}

/**
 * The faults marked intended: each the build on screen has, as its item
 * shows it; then each mark it has not as marked — gone, or changed and
 * counted again — in the words it was marked in. Each with Unmark.
 */
function Marked({ items, intended, marking }: { items: CheckItem[]; intended: Intended[]; marking?: Marking }) {
  if (!intended.length) return null;
  const covers = (mark: Intended, i: CheckItem) => !!i.fault && i.fault.kind === mark.kind && (i.fault.place ?? "") === (mark.place ?? "");
  return (
    <section className="border-border border-b p-3" aria-label="Marked intended">
      <h3 className="mb-1.5 font-medium text-foreground">Marked intended</h3>
      <ul className="space-y-1">
        {intended.map((mark) => {
          const item = items.find((i) => covers(mark, i));
          return (
            <li key={`${mark.kind}:${mark.place ?? ""}`} className="flex items-start gap-2 p-1.5">
              <CircleCheckIcon className="mt-0.5 size-4 shrink-0 text-dim" />
              <span className="min-w-0 flex-1">
                <span className="block text-foreground">{item?.title ?? mark.said}</span>
                <span className="block text-meta text-muted-foreground">Marked intended by you</span>
                {!item && <span className="block text-meta text-dim">Not on this build as it was marked: gone, or changed and counted again.</span>}
              </span>
              {marking && (
                <Button size="xs" variant="ghost" className="shrink-0" onClick={() => marking.unmark(mark)} title="Count it again, and send it with Fix">
                  Unmark
                </Button>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** What an item's detail adds to its title. A diagnostic's detail is its whole message, for the Fix request to say once (engine/checks/checks.ts fixRequest), so the first sentence, its title already, is not shown twice. */
function beyondTitle({ title, detail }: CheckItem): string | undefined {
  if (!detail || title.endsWith("…") || !detail.startsWith(title)) return detail;
  return detail.slice(title.length).replace(/^[\s.;:—-]+/, "").trim() || undefined;
}

function Section({ title, items, empty, onParam, onSpot, action }: { title: string; items: CheckItem[]; empty?: string; onParam?: (name: string) => void; onSpot?: (spot: Spot) => void; action?: (item: CheckItem) => ReactNode }) {
  if (!items.length && !empty) return null;
  return (
    <section className="border-border border-b p-3">
      <h3 className="mb-1.5 font-medium text-foreground">{title}</h3>
      {!items.length && <p className="text-meta text-muted-foreground">{empty}</p>}
      <ul className="space-y-1">
        {items.map((item) => {
          const Icon = ICON[item.level];
          const more = beyondTitle(item);
          const body = (
            <>
              <Icon className={cn("mt-0.5 size-4 shrink-0", TONE[item.level])} />
              <span className="min-w-0 flex-1">
                <span className="block text-foreground">{item.title}</span>
                {more && <span className="block text-meta text-muted-foreground">{more}</span>}
              </span>
            </>
          );
          return (
            <li key={item.id} className="flex items-start gap-1">
              {item.param && onParam ? (
                <button type="button" onClick={() => onParam(item.param!)} className="flex min-w-0 flex-1 items-start gap-2 rounded-md p-1.5 text-left hover:bg-surface-3" title={`Show ${item.param} in Parameters`}>
                  {body}
                </button>
              ) : item.spot && onSpot ? (
                <button type="button" onClick={() => onSpot(item.spot!)} className="flex min-w-0 flex-1 items-start gap-2 rounded-md p-1.5 text-left hover:bg-surface-3" title="Show where it is on the part">
                  {body}
                  <LocateFixedIcon className="mt-0.5 size-4 shrink-0 text-dim" />
                </button>
              ) : (
                <div className="flex min-w-0 flex-1 items-start gap-2 p-1.5">{body}</div>
              )}
              {action?.(item)}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
