import { ChevronLeftIcon, ChevronRightIcon, PlusIcon, ShieldAlertIcon, SquarePenIcon } from "lucide-react";
import { type KeyboardEvent, type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { MenuItem, Popover } from "@platform/ui/popover.tsx";
import { cn } from "@platform/ui/utils.ts";
import type { Ask } from "../../workbench/rail";
import { type Adding, type StageTab, type StageTabItem } from "./stageTab";
import type { StudyIdea } from "./suggest";

/** The panel the bar's tabs show: the stage, whichever is open. */
export const STAGE_PANEL = "stage-panel";
export const stageTabId = (tab: StageTab) => `${STAGE_PANEL}-${tab.replace(/[^\w-]+/g, "-")}`;

const PILL = "inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-lg px-3 text-body outline-none transition-colors pointer-coarse:h-control focus-visible:ring-2 focus-visible:ring-ring [&_svg]:size-4 [&_svg]:shrink-0";

/** What the bar's + asks for besides the kinds' own tabs. */
const SAFETY = { request: "safety", label: "A safety check", about: "What could hurt someone: heat, mains voltage, a load overhead, sharp edges. Advice, not a certification" };
const ELSE = "Add to the tabs over this part: ";

/** How far the bar is scrolled: whether more tabs are out of sight at either end. */
function useOverflow() {
  const row = useRef<HTMLDivElement>(null);
  const [more, setMore] = useState({ left: false, right: false });
  const look = () => {
    const el = row.current;
    if (!el) return;
    const left = el.scrollLeft > 4;
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 4;
    setMore((was) => (was.left === left && was.right === right ? was : { left, right }));
  };
  // Every time the bar is drawn: a tab more, or a name that says more, takes room without the row being resized.
  useLayoutEffect(look);
  useEffect(() => {
    const el = row.current;
    if (!el) return;
    const seen = new ResizeObserver(look);
    seen.observe(el);
    return () => seen.disconnect();
  }, []);
  return { row, more, look };
}

/**
 * The bar over the stage: what it is given over to, then what it could be
 * and is not yet — a study the part asks for, dashed, and a + with what else
 * there is to add, each asking the agent. It scrolls sideways where the tabs
 * do not fit, the open one kept in sight. A dot marks a tab with something
 * new since it was last open; one the agent is writing says so, a study that
 * is not built yet among them. At its end, what the page has to say of the
 * agent (`atWork`).
 */
export function StageTabs({
  tabs,
  tab,
  onTab,
  unseen,
  writing,
  ideas,
  adds,
  ask,
  refusal,
  own,
  atWork,
  boundary,
}: {
  tabs: readonly StageTabItem[];
  tab: StageTab;
  onTab: (tab: StageTab) => void;
  /** Those with something new since they were last open. */
  unseen: ReadonlySet<StageTab>;
  /** Those the agent is writing, built or not. */
  writing: readonly StageTabItem[];
  ideas: readonly StudyIdea[];
  /** The rows of its +. */
  adds: readonly Adding[];
  /** Asks the agent; none on a part there is nothing to add to. */
  ask?: (a: Ask) => void;
  /** Why the agent cannot be asked now, where it cannot. */
  refusal?: string;
  /** No conversation takes what is asked: it is copied for the person's own agent. */
  own: boolean;
  atWork?: ReactNode;
  boundary: HTMLElement | null;
}) {
  const { row, more, look } = useOverflow();
  const buttons = useRef(new Map<StageTab, HTMLButtonElement | null>());
  const coming = writing.filter((w) => !tabs.some((t) => t.id === w.id));

  // The open tab in the middle of what shows, as far as the row goes, with a sight of its neighbors.
  const count = tabs.length + coming.length;
  useEffect(() => {
    const el = row.current;
    const open = buttons.current.get(tab);
    if (el && open) el.scrollTo({ left: open.offsetLeft - (el.clientWidth - open.offsetWidth) / 2, behavior: "smooth" });
  }, [tab, count]);

  const press = (e: KeyboardEvent) => {
    const at = tabs.findIndex((t) => t.id === tab);
    const to = { ArrowRight: at + 1, ArrowLeft: at - 1 + tabs.length, Home: 0, End: tabs.length - 1 }[e.key];
    if (to === undefined || e.altKey || e.ctrlKey || e.metaKey) return;
    e.preventDefault();
    const next = tabs[to % tabs.length]!.id;
    buttons.current.get(next)?.focus();
    onTab(next);
  };
  const scroll = (by: 1 | -1) => row.current?.scrollBy({ left: by * row.current.clientWidth * 0.7, behavior: "smooth" });
  const chevron = (way: 1 | -1) => (
    <div className={cn("pointer-events-none absolute inset-y-0 flex w-12 items-center from-surface via-60% via-surface to-transparent", way > 0 ? "right-0 justify-end bg-linear-to-l" : "left-0 bg-linear-to-r")}>
      {/* The arrow keys and a drag do the same: this is for the mouse, and for a finger to see there is more. */}
      <button type="button" tabIndex={-1} aria-hidden onClick={() => scroll(way)} className="pointer-events-auto flex size-7 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:text-foreground pointer-coarse:size-control">
        {way > 0 ? <ChevronRightIcon className="size-4" /> : <ChevronLeftIcon className="size-4" />}
      </button>
    </div>
  );

  return (
    <div data-testid="stage-tabs" className="flex h-11 shrink-0 items-center gap-1 border-border border-b bg-surface px-2 pointer-coarse:h-12 pointer-coarse:px-1">
      <div className="relative flex min-w-0 items-center self-stretch">
        <div ref={row} onScroll={look} className="flex min-w-0 items-center gap-1 self-stretch overflow-x-auto px-0.5 [scrollbar-width:none]">
          <div role="tablist" aria-label="Stage" className="flex items-center gap-1" onKeyDown={press}>
            {tabs.map((t) => {
              const open = t.id === tab;
              const now = writing.some((w) => w.id === t.id);
              const fresh = !now && unseen.has(t.id);
              return (
                <button
                  key={t.id}
                  ref={(el) => void buttons.current.set(t.id, el)}
                  id={stageTabId(t.id)}
                  type="button"
                  role="tab"
                  aria-selected={open}
                  aria-controls={STAGE_PANEL}
                  tabIndex={open ? 0 : -1}
                  title={now ? "The agent is writing this now" : fresh ? "New since you last looked" : undefined}
                  onClick={() => onTab(t.id)}
                  className={cn(PILL, open ? "bg-surface-3 font-medium text-foreground ring-1 ring-border-strong ring-inset" : "text-muted-foreground hover:bg-surface-2 hover:text-foreground")}
                >
                  {t.icon && <t.icon className={open ? "text-primary" : undefined} />}
                  {t.label}
                  {now && <Writing />}
                  {fresh && (
                    <span data-testid="tab-new" className="size-1.5 rounded-full bg-primary">
                      <span className="sr-only">new</span>
                    </span>
                  )}
                </button>
              );
            })}
          </div>
          {coming.map((t) => (
            <span key={t.id} data-testid="tab-coming" title="The agent is writing this now: it opens once it is built" className={cn(PILL, "cursor-default border border-border-strong border-dashed text-muted-foreground")}>
              {t.label}
              <Writing />
            </span>
          ))}
          {ask &&
            !coming.length &&
            ideas.map((idea) => (
              <button
                key={idea.id}
                type="button"
                data-testid="tab-idea"
                disabled={!!refusal}
                title={`${idea.why}. ${refusal ?? (own ? "Copies the request, for your own agent" : "Asks the agent for a study of it")}`}
                onClick={() => ask({ request: "study", text: idea.about })}
                className={cn(PILL, "border border-border-strong border-dashed text-dim hover:border-primary/60 hover:text-foreground disabled:pointer-events-none disabled:opacity-50")}
              >
                {idea.label}
              </button>
            ))}
        </div>
        {more.left && chevron(-1)}
        {more.right && chevron(1)}
      </div>
      {ask && (
        <Popover
          label={
            <span className="flex size-8 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-surface-2 hover:text-foreground pointer-coarse:size-control">
              <PlusIcon className="size-4" />
              <span className="sr-only">Add a tab</span>
            </span>
          }
          title="Add to what this part shows"
          className="shrink-0 rounded-lg"
          panelClassName="w-80"
          boundary={boundary}
        >
          {(close) => (
            <>
              <p className="px-2.5 pt-1.5 pb-1 text-meta text-muted-foreground">{refusal ?? (own ? "Copies the request, for your own agent" : "Ask the agent to add")}</p>
              {adds.map((a) => (
                <MenuItem key={a.request} hint={a.about} disabled={!!refusal} onSelect={() => (close(), ask({ request: a.request }))}>
                  <a.icon className="size-4 text-muted-foreground" />
                  {a.label}
                </MenuItem>
              ))}
              <div className="my-1 h-px bg-border" role="separator" />
              <MenuItem hint={SAFETY.about} disabled={!!refusal} onSelect={() => (close(), ask({ request: SAFETY.request }))}>
                <ShieldAlertIcon className="size-4 text-muted-foreground" />
                {SAFETY.label}
              </MenuItem>
              <MenuItem hint="Say it in your own words" onSelect={() => (close(), ask({ words: ELSE }))}>
                <SquarePenIcon className="size-4 text-muted-foreground" />
                Something else…
              </MenuItem>
            </>
          )}
        </Popover>
      )}
      <span className="flex-1" />
      {atWork}
    </div>
  );
}

/** On a tab the agent is writing: three dots, one after the other, and the word for it. */
function Writing() {
  return (
    <span data-testid="tab-writing" className="inline-flex items-center gap-1 text-meta text-primary">
      <span aria-hidden className="inline-flex gap-0.5">
        {[0, 200, 400].map((late) => (
          <span key={late} className="size-1 animate-pulse rounded-full bg-primary" style={{ animationDelay: `${late}ms` }} />
        ))}
      </span>
      writing
    </span>
  );
}
