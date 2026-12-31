import { type ComponentProps, Fragment, type KeyboardEvent, type ReactNode, type Ref, useEffect, useId, useRef, useState } from "react";
import { CheckIcon, ChevronDownIcon, CircleAlertIcon, SearchIcon, StarIcon } from "lucide-react";
import { builderOfModel, type AgentInfo, type AgentLimit, type AgentSetup, type Effort, type Mark, type ModelInfo } from "@platform/agent/protocol.ts";
import { Button } from "@platform/ui/button.tsx";
import { Dialog, DialogClose, DialogContent, DialogTitle, DialogTrigger } from "@platform/ui/dialog.tsx";
import { MarkIcon } from "@platform/ui/mark.tsx";
import { cn } from "@platform/ui/utils.ts";
import { LimitLines } from "./Limits";

export interface Catalog {
  default: string | null;
  /** The effort a turn starts at when none was chosen. */
  effort?: string | null;
  /** The coding agents a turn can run on, each with the models it offers. */
  agents: AgentInfo[];
}

/** Every model the catalog offers across installed coding agents. */
export const catalogModels = (catalog: Catalog | null): Model[] => (catalog?.agents ?? []).flatMap((a) => a.models);

/**
 * Which coding agent and model answer the next message, and how hard it
 * thinks, chosen with the button under the message box, which says all three:
 * the agent's mark, the model, its effort ("Claude Opus 5.5 · High"). It
 * opens a palette of three columns: a rail, the models and their effort.
 *
 * The rail is who runs the turn, a mark each (`Mark`, its name as the
 * mark's title): a star first, the models the person starred, then each
 * coding agent the machine knows of (`agents`: Claude Code, Codex, opencode,
 * Antigravity, Hermes), in the order Settings' Coding agents lists them (`setup`).
 * One that cannot run a turn here — not installed or not signed in — is
 * dimmed, and its column says why, with the button that mends it: Install
 * and Sign in open Settings' Coding agents (`onAgents`). The tab open is the
 * chosen model's: the star's where it is starred.
 *
 * Then the models of the tab open, one row each, under a search box. An agent
 * can offer the same model through several providers of its own, so models of
 * a tab that its maker calls the same ("Claude Opus 5.5", effort.ts label)
 * are one row, with its agent's mark, the rows sorted by name, GPT-5.9 before
 * GPT-5.10. A row says on its right the account or group it is reached
 * through; with more than one, that is a button which opens the row onto
 * every route, each with the id it is served by (the right arrow key does the
 * same, the left one closes it). Its star, shown on hover and where it is
 * starred (Ctrl+D on the highlighted row), keeps that model among the
 * favorites (`favorites`, in this browser), where the first nine are picked
 * with Ctrl+1 to Ctrl+9 while the palette is open. Typing narrows the tab
 * open, by model name, id, account or provider, and what is typed stays when
 * another tab is opened, to look there; arrow keys walk the list, Enter
 * picks and closes the palette, a click picks and keeps it open to choose
 * the effort next, and the rail is walked with the up and down keys once it
 * has the focus (Tab).
 *
 * The right column is the chosen model's effort, the levels it takes
 * (../models effort.ts), the one chosen ticked; picking one keeps the
 * palette open. A model that takes none says so. The palette becomes a
 * bottom sheet on phones, with agent tabs above the models and effort below.
 */
export function ModelPicker({
  value,
  catalog,
  disabled,
  onChange,
  onOpen,
  onAgents,
  setup,
  effort,
  favorites,
  onFavorites,
  lockedBuilder,
  onNewConversation,
}: {
  value: string;
  catalog: Catalog | null;
  disabled: boolean;
  onChange: (id: string) => void;
  onOpen: () => void;
  /** Opens Settings' Coding agents (install/login commands and status). */
  onAgents?: () => void;
  /** The coding agents this machine knows of, installed or not, as Settings' Coding agents lists them: one not installed is on the rail too, dimmed. */
  setup?: AgentSetup[];
  /** The chosen model's effort: the levels it takes, the one chosen, and what thinking harder buys (`title`). */
  effort?: { levels: Effort[]; value: Effort | undefined; onChange: (effort: Effort) => void; title: string };
  /** The models starred, by id, in the order they were starred. */
  favorites: string[];
  onFavorites: (ids: string[]) => void;
  /** The coding agent locked to the current non-empty conversation (ACP agent id). */
  lockedBuilder?: string;
  /** Called when the user confirms starting a new conversation on another coding agent's model. */
  onNewConversation?: (modelId: string) => void | Promise<void>;
}) {
  const all = catalogModels(catalog);
  const none = catalog !== null && all.length === 0;
  const effective = value || catalog?.default || "";
  const shown = effective ? all.find((m) => m.id === effective) : undefined;
  const listed = !catalog || !effective || shown !== undefined;
  const off = disabled || none;
  const tabs = catalog ? tabsOf(catalog, setup, onAgents) : [];
  const tabOf = (id: string | undefined) => tabs.find((t) => t.rows.some((r) => r.routes.some((x) => x.model.id === id)));
  const by = shown && tabOf(shown.id);
  const label = none ? "No model set up" : shown ? shown.label : effective || "Choose a model";
  /** The favorites the catalog has, each with its row and the tab it is on: the first nine have their keys. */
  const starred = favorites.flatMap((id) => {
    const t = tabOf(id);
    const row = t?.rows.find((r) => r.routes.some((x) => x.model.id === id));
    const route = row?.routes.find((x) => x.model.id === id);
    return t && row && route ? [{ id, tab: t, row, route }] : [];
  });
  const isStarred = (id: string) => favorites.includes(id);
  const star = (id: string) => onFavorites(isStarred(id) ? favorites.filter((f) => f !== id) : [...favorites, id]);
  const [open, setOpen] = useState(false);
  const [narrow, setNarrow] = useState(false);
  const [query, setQuery] = useState("");
  const [tab, setTab] = useState(FAVORITES);
  const [opened, setOpened] = useState<Set<string>>(new Set());
  const [active, setActive] = useState("");
  const [pendingSwitch, setPendingSwitch] = useState<{ modelId: string; builder: string } | null>(null);
  const [panel, setPanel] = useState<HTMLDivElement | null>(null);
  const searchBox = useRef<HTMLInputElement>(null);
  const rail = useRef<HTMLDivElement>(null);
  const palette = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const small = window.matchMedia("(width < 40rem)");
    const update = () => setNarrow(small.matches);
    update();
    small.addEventListener("change", update);
    return () => small.removeEventListener("change", update);
  }, []);
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!narrow || !panel || !viewport) return;
    // A software keyboard can shrink the visual viewport while CSS viewport units stay the same.
    const update = () => {
      panel.style.setProperty("--picker-height", `${viewport.height}px`);
      panel.style.setProperty("--picker-bottom", `${Math.max(0, document.documentElement.clientHeight - viewport.height - viewport.offsetTop)}px`);
    };
    update();
    viewport.addEventListener("resize", update);
    viewport.addEventListener("scroll", update);
    return () => {
      viewport.removeEventListener("resize", update);
      viewport.removeEventListener("scroll", update);
      panel.style.removeProperty("--picker-height");
      panel.style.removeProperty("--picker-bottom");
    };
  }, [panel, narrow]);
  const focusSearch = () => {
    if (window.matchMedia("(pointer: coarse)").matches) searchBox.current?.blur();
    else searchBox.current?.focus({ preventScroll: true });
  };
  const builderName = (b: string) => tabs.find((t) => t.id === `acp/${b}`)?.name ?? setup?.find((s) => s.id === b)?.name ?? b;
  const close = () => {
    setOpen(false);
    setQuery("");
    setPendingSwitch(null);
  };
  /** Picks a model; a click keeps the palette open, to choose its effort next, and a key (Enter, Ctrl+1 to 9) closes it. */
  const pick = (id: string, stay = false) => {
    const nextBuilder = builderOfModel(id || catalog?.default || undefined);
    if (lockedBuilder && nextBuilder !== lockedBuilder && onNewConversation) {
      setPendingSwitch({ modelId: id, builder: nextBuilder });
      return;
    }
    onChange(id);
    if (!stay) close();
    else if (window.matchMedia("(pointer: coarse)").matches) searchBox.current?.blur();
  };
  const current = tab === FAVORITES ? undefined : (tabs.find((t) => t.id === tab) ?? tabs[0]);
  /** What a tab's list starts with, highlighted as it opens: its first row, or its first match for what is typed. */
  const firstOf = (id: string, typed = "") => {
    if (id === FAVORITES) return starred.find((f) => fits(keywordsOf(f.row), typed))?.id ?? "";
    const t = tabs.find((x) => x.id === id);
    return t?.rows.find((r) => fits(keywordsOf(r), typed))?.value ?? "";
  };
  const toggle = (row: string, to = !opened.has(row)) =>
    setOpened((was) => {
      const next = new Set(was);
      if (to) next.add(row);
      else next.delete(row);
      return next;
    });
  /** The model the highlighted item picks: a favorite's, an account's, or a row's on the account it shows. */
  const activeModel = () => {
    if (tab === FAVORITES) return starred.find((f) => f.id === active)?.id;
    const row = rowOfValue(tabs, active);
    return row && (row.value === active ? (row.routes.find((x) => x.model.id === effective) ?? row.routes[0]).model.id : active);
  };
  /**
   * The palette's keys besides its list's (`Palette`): the right arrow opens
   * the highlighted row onto its accounts, the left one closes it, from the
   * row or one of its accounts, in the search box only at the end of what is
   * typed; Ctrl+1 to Ctrl+9 pick a favorite; Ctrl+D stars the highlighted model.
   */
  const keys = (e: KeyboardEvent) => {
    if (e.key === "Escape" && pendingSwitch) {
      e.preventDefault();
      e.stopPropagation();
      setPendingSwitch(null);
      focusSearch();
      return;
    }
    const mod = e.ctrlKey || e.metaKey;
    if (mod && /^[1-9]$/.test(e.key)) {
      const f = starred[Number(e.key) - 1];
      e.preventDefault();
      if (f) pick(f.id);
      return;
    }
    if (mod && e.key.toLowerCase() === "d") {
      const id = activeModel();
      e.preventDefault();
      if (id) star(id);
      return;
    }
    if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
    const input = e.target as HTMLElement;
    if (!palette.current?.contains(input) || (input instanceof HTMLInputElement && input.selectionStart !== input.value.length)) return;
    const row = rowOfValue(tabs, active);
    if (tab === FAVORITES || !row || row.routes.length < 2) return;
    if (e.key === "ArrowRight" && !opened.has(row.value)) toggle(row.value, true);
    else if (e.key === "ArrowLeft" && opened.has(row.value)) {
      toggle(row.value, false);
      setActive(row.value);
    } else return;
    e.preventDefault();
  };
  const choose = (id: string) => {
    // What is typed stays, to look for it in this tab.
    setPendingSwitch(null);
    setTab(id);
    setActive(firstOf(id, query));
  };
  /** The rail's tabs: the star, then each coding agent. */
  const railTabs: Array<{ id: string; name: string; title: string; mark: ReactNode; dim: boolean }> = [
    { id: FAVORITES, name: "Favorites", title: "Favorites: the models you starred", mark: <StarIcon className="size-[18px] fill-current" />, dim: false },
    ...tabs.map((t) => ({ id: t.id, name: t.name, title: t.about, mark: <AgentMark tab={t} className="size-[18px]" />, dim: !!t.problem })),
  ];
  const railKeys = (e: KeyboardEvent<HTMLDivElement>) => {
    const at = railTabs.findIndex((t) => t.id === tab);
    const previous = narrow ? "ArrowLeft" : "ArrowUp";
    const nextKey = narrow ? "ArrowRight" : "ArrowDown";
    const to = { [previous]: at - 1, [nextKey]: at + 1, Home: 0, End: railTabs.length - 1 }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    const next = railTabs[(to + railTabs.length) % railTabs.length];
    choose(next.id);
    (rail.current?.querySelector(`[data-tab="${CSS.escape(next.id)}"]`) as HTMLElement | null)?.focus();
  };
  const starButton = (id: string) => (
    <button
      type="button"
      tabIndex={-1}
      aria-label={isStarred(id) ? "Unstar" : "Star"}
      aria-pressed={isStarred(id)}
      title={isStarred(id) ? "Starred: Ctrl+1 to 9 picks it (Ctrl+D unstars it)" : "Star it, to keep it among the favorites (Ctrl+D)"}
      className={cn(
        "inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded text-muted-foreground hover:bg-surface-2 hover:text-foreground pointer-coarse:size-10",
        isStarred(id) ? "text-foreground" : "opacity-0 group-hover/row:opacity-100 group-data-[selected=true]/row:opacity-100 pointer-coarse:opacity-60",
      )}
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => {
        e.stopPropagation();
        star(id);
      }}
    >
      <StarIcon className={cn("size-3.5", isStarred(id) && "fill-current")} />
    </button>
  );
  const rowsOf = (t: Tab): Item[] =>
    t.rows.flatMap((row) => {
      const at = row.routes.find((x) => x.model.id === effective) ?? row.routes[0];
      const isOpen = opened.has(row.value);
      const words = keywordsOf(row);
      const head: Item = {
        value: row.value,
        words,
        onSelect: (stay) => pick(at.model.id, stay),
        children: (
          <>
            <AgentMark tab={t} />
            <Name>{row.label}</Name>
            {row.routes.length > 1 ? (
              <button
                type="button"
                tabIndex={-1}
                aria-expanded={isOpen}
                title={`Reached through ${at.via || served(at.model.id)}; ${row.routes.length} ways in all`}
                className="inline-flex min-w-0 max-w-[45%] shrink cursor-pointer items-center gap-0.5 rounded px-1 text-meta text-muted-foreground hover:bg-surface-2 hover:text-foreground pointer-coarse:min-h-10"
                onPointerDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  toggle(row.value);
                }}
              >
                <span className="min-w-0 truncate">{at.via || served(at.model.id)}</span>
                <ChevronDownIcon className={`size-3.5 shrink-0 transition-transform ${isOpen ? "rotate-180" : ""}`} />
              </button>
            ) : (
              at.via && (
                <span className="min-w-0 max-w-[45%] truncate text-meta text-muted-foreground" title={`Reached through ${at.via}`}>
                  {at.via}
                </span>
              )
            )}
            {row.routes.some((x) => x.model.id === effective) && <CheckIcon className="size-4 shrink-0 text-primary" />}
            {starButton(at.model.id)}
          </>
        ),
      };
      const routes = row.routes.map(
        (x): Item => ({
          value: x.model.id,
          words,
          onSelect: (stay) => pick(x.model.id, stay),
          className: "py-1.5 pl-8",
          children: (
            <>
              <Name>{x.via || served(x.model.id)}</Name>
              {x.via && <span className="min-w-0 max-w-[50%] truncate text-meta text-muted-foreground">{served(x.model.id)}</span>}
              {x.model.id === effective && <CheckIcon className="size-4 shrink-0 text-primary" />}
              {starButton(x.model.id)}
            </>
          ),
        }),
      );
      return [head, ...(isOpen ? routes : [])];
    });
  const favoriteRows = starred.map(
    (f, i): Item => ({
      value: f.id,
      words: keywordsOf(f.row),
      onSelect: (stay) => pick(f.id, stay),
      children: (
        <>
          <AgentMark tab={f.tab} />
          <Name>{f.row.label}</Name>
          <span className="min-w-0 max-w-[40%] truncate text-meta text-muted-foreground">{[f.tab.name, f.route.via].filter(Boolean).join(" · ")}</span>
          {f.id === effective && <CheckIcon className="size-4 shrink-0 text-primary" />}
          {i < 9 && <kbd className="shrink-0 rounded border border-border bg-surface px-1.5 font-sans text-meta text-muted-foreground pointer-coarse:hidden">Ctrl+{i + 1}</kbd>}
          {starButton(f.id)}
        </>
      ),
    }),
  );
  /** The tab open's list: the favorites, or the agent's models, and the model chosen where the agent no longer offers it. */
  const items: Item[] =
    tab === FAVORITES
      ? favoriteRows
      : [
          ...(current ? rowsOf(current) : []),
          ...(!listed && !query && value
            ? [
                {
                  value,
                  onSelect: close,
                  children: (
                    <>
                      <Name>{value}</Name>
                      <span className="text-meta text-muted-foreground">Not available right now</span>
                    </>
                  ),
                },
              ]
            : []),
        ];
  const level = effort?.levels.includes(effort.value as Effort) ? effort.value : undefined;
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) {
          const opening = effective && isStarred(effective) && listed ? FAVORITES : (by?.id ?? tabs[0]?.id ?? FAVORITES);
          setTab(opening);
          setOpened(new Set());
          setPendingSwitch(null);
          // The chosen model's row is the one highlighted; with none, the list's first.
          setActive(opening === FAVORITES ? effective : (rowOfValue(tabs, effective)?.value ?? firstOf(opening)));
          onOpen();
        } else {
          setQuery("");
          setPendingSwitch(null);
        }
      }}
    >
      <DialogTrigger
        aria-label="Model"
        disabled={off}
        title={
          none
            ? "No model is set up; see the note above"
            : listed
              ? `${by ? `${by.name} · ` : ""}${shown?.name ?? "Which model answers"}${value ? "" : " (the default)"}${level ? ` · effort ${effortWord(level)}` : ""}`
              : `${effective} is not available right now: its coding agent is not offering it`
        }
        className="inline-flex h-control min-w-0 max-w-72 cursor-pointer @max-[32rem]/composer:max-w-full items-center gap-1.5 rounded-md border border-transparent px-2 text-meta text-muted-foreground hover:border-border hover:text-foreground disabled:pointer-events-none disabled:opacity-60"
      >
        {!listed && <CircleAlertIcon className="size-3.5 shrink-0 text-warning" />}
        {listed && shown && by && <AgentMark tab={by} className="size-3.5" />}
        <span className="min-w-0 truncate text-left">{label}</span>
        {listed && level && <span className="shrink-0">{` · ${effortWord(level)}`}</span>}
        <ChevronDownIcon className="size-4 shrink-0 opacity-70" />
      </DialogTrigger>
      <DialogContent
        ref={setPanel}
        aria-describedby={undefined}
        className="flex max-h-[calc(88dvh-0.75rem)] max-w-2xl flex-col sm:top-[12dvh] max-sm:top-auto max-sm:bottom-[var(--picker-bottom,0px)] max-sm:w-full max-sm:max-h-[calc(var(--picker-height,100dvh)-0.75rem)] max-sm:rounded-b-none max-sm:pb-[env(safe-area-inset-bottom)]"
        onKeyDown={keys}
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          (e.target as HTMLElement).focus({ preventScroll: true });
          focusSearch();
        }}
      >
        <div className="@container/picker flex min-h-0 flex-col overflow-y-auto overscroll-contain">
          <div className="flex shrink-0 items-center justify-between border-b border-border py-1 pr-2 pl-3 sm:sr-only">
            <DialogTitle className="font-medium text-foreground text-title">Model</DialogTitle>
            <DialogClose className="static sm:hidden" />
          </div>
          <div className="flex h-[min(70dvh,26rem)] min-h-0 max-sm:min-h-72 max-sm:flex-col">
            <div ref={rail} role="tablist" aria-label="Agent" aria-orientation={narrow ? "horizontal" : "vertical"} className="flex shrink-0 items-center gap-1 border-border max-sm:overflow-x-auto max-sm:border-b max-sm:px-2 max-sm:py-1 sm:w-12 sm:flex-col sm:overflow-y-auto sm:border-r sm:py-1.5" onKeyDown={railKeys}>
              {railTabs.map((t, i) => (
                <Fragment key={t.id}>
                  <button
                    type="button"
                    role="tab"
                    data-tab={t.id}
                    aria-selected={t.id === tab}
                    aria-label={t.name}
                    title={t.title}
                    tabIndex={t.id === tab ? 0 : -1}
                    className={cn(
                      "relative flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground outline-none hover:bg-surface-3 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring aria-selected:bg-surface-3 aria-selected:text-foreground",
                      "pointer-coarse:size-10 after:absolute after:rounded-full aria-selected:after:bg-primary max-sm:after:inset-x-2 max-sm:after:-bottom-1 max-sm:after:h-0.5 sm:after:top-2 sm:after:-right-[5px] sm:after:bottom-2 sm:after:w-0.5",
                      t.dim && "opacity-45 grayscale",
                    )}
                    onClick={() => {
                      choose(t.id);
                      focusSearch();
                    }}
                  >
                    {t.mark}
                  </button>
                  {i === 0 && <div className="shrink-0 bg-border max-sm:mx-0.5 max-sm:h-7 max-sm:w-px sm:my-0.5 sm:h-px sm:w-7" />}
                </Fragment>
              ))}
            </div>
            <div className="flex min-h-0 min-w-0 flex-1 flex-col @[36rem]/picker:flex-row">
              <div role="tabpanel" aria-label={current?.name ?? "Favorites"} className="flex min-h-0 min-w-0 flex-1 flex-col">
                <Palette
                  ref={palette}
                  items={items}
                  query={query}
                  onQuery={setQuery}
                  active={active}
                  onActive={setActive}
                  search={current?.problem && current.rows.length === 0 ? undefined : searchBox}
                  empty={
                    tab === FAVORITES ? (
                      starred.length ? (
                        <Empty>No favorite matches</Empty>
                      ) : (
                        <p className="px-2.5 py-2 text-meta text-muted-foreground">No favorites yet. Use the star on a model’s row to add it here.<span className="pointer-coarse:hidden"> Ctrl+D stars the highlighted model, and Ctrl+1 to Ctrl+9 picks a favorite.</span></p>
                      )
                    ) : (
                      !current?.problem && <Empty>No models match</Empty>
                    )
                  }
                >
                  {current?.problem && (
                    <div className={cn("flex items-start gap-2 px-3 text-meta text-foreground", current.rows.length ? "py-2" : "flex-col py-4")} role="note">
                      <p className="flex min-w-0 items-start gap-1.5">
                        <CircleAlertIcon className="mt-px size-3.5 shrink-0 text-warning" />
                        <span className="min-w-0 flex-1">{current.problem}</span>
                      </p>
                      {current.fix && (
                        <Button
                          size="xs"
                          variant="outline"
                          className="shrink-0"
                          onClick={() => {
                            close();
                            current.fix!.run();
                          }}
                        >
                          {current.fix.label}
                        </Button>
                      )}
                    </div>
                  )}
                  {current?.limits?.length ? <LimitLines limits={current.limits} /> : null}
                </Palette>
              </div>
              {effort && <EffortPane effort={effort} model={shown?.label} />}
            </div>
          </div>
          {pendingSwitch && lockedBuilder && (
            <div className="flex shrink-0 flex-wrap items-center gap-2 border-t border-warning/30 bg-warning/10 px-3 py-2 text-meta text-foreground" role="status">
              <p className="min-w-0 flex-1">
                This conversation is on <span className="font-medium">{builderName(lockedBuilder)}</span>. Switching to <span className="font-medium">{builderName(pendingSwitch.builder)}</span> starts a new conversation.
              </p>
              <div className="flex min-w-0 items-center gap-1.5 max-sm:w-full max-sm:justify-end">
                <Button size="xs" variant="ghost" onClick={() => setPendingSwitch(null)}>
                  Cancel
                </Button>
                <Button
                  size="xs"
                  variant="default"
                  className="max-sm:h-auto max-sm:min-h-control max-sm:shrink max-sm:whitespace-normal max-sm:py-1"
                  autoFocus
                  onClick={() => {
                    const next = pendingSwitch.modelId;
                    close();
                    void onNewConversation?.(next);
                  }}
                >
                  Start a new conversation with {builderName(pendingSwitch.builder)}
                </Button>
              </div>
            </div>
          )}
          {onAgents && (
            <div className="flex shrink-0 justify-end border-t border-border px-1.5 py-1.5">
              <Button
                size="sm"
                variant="ghost"
                className="text-muted-foreground"
                onClick={() => {
                  close();
                  onAgents();
                }}
              >
                Coding agents…
              </Button>
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** The effort the chosen model takes, a level a line, beside the models; under them, a row, where the palette is narrow. */
function EffortPane({ effort, model }: { effort: NonNullable<ComponentProps<typeof ModelPicker>["effort"]>; model: string | undefined }) {
  const at = effort.levels.indexOf(effort.value as Effort);
  const go = (i: number) => {
    const next = effort.levels[Math.max(0, Math.min(effort.levels.length - 1, i))];
    if (next !== effort.value) effort.onChange(next);
  };
  return (
    <div className="flex shrink-0 flex-col border-border border-t @[36rem]/picker:w-48 @[36rem]/picker:border-t-0 @[36rem]/picker:border-l" title={effort.title}>
      <div className="flex h-10 shrink-0 items-center gap-2 border-border px-3 @[36rem]/picker:border-b">
        <span className="text-body text-muted-foreground">Effort</span>
        <span className="ml-auto min-w-0 truncate text-meta text-muted-foreground">{model}</span>
      </div>
      {effort.levels.length ? (
        <div
          role="radiogroup"
          aria-label="Effort"
          className="flex flex-wrap gap-1 px-1.5 pb-1.5 @[36rem]/picker:flex-col @[36rem]/picker:flex-nowrap @[36rem]/picker:overflow-y-auto @[36rem]/picker:py-1.5"
          onKeyDown={(e) => {
            const step = { ArrowUp: -1, ArrowLeft: -1, ArrowDown: 1, ArrowRight: 1 }[e.key];
            const to = step !== undefined ? at + step : e.key === "Home" ? 0 : e.key === "End" ? effort.levels.length - 1 : undefined;
            if (to === undefined) return;
            e.preventDefault();
            e.stopPropagation();
            go(to);
            const group = e.currentTarget;
            requestAnimationFrame(() => (group.querySelector('[aria-checked="true"]') as HTMLElement | null)?.focus());
          }}
        >
          {effort.levels.map((l, i) => (
            <button
              key={l}
              type="button"
              role="radio"
              aria-checked={i === at}
              tabIndex={i === Math.max(at, 0) ? 0 : -1}
              className="flex shrink-0 cursor-pointer items-center gap-2 rounded-md px-2.5 py-2 text-body text-foreground outline-none hover:bg-surface-3 focus-visible:ring-2 focus-visible:ring-ring aria-checked:bg-surface-3 @max-[36rem]/picker:py-1.5 pointer-coarse:min-h-10"
              onClick={() => go(i)}
            >
              <span className="flex-1 text-left">{effortWord(l)}</span>
              {i === at && <CheckIcon className="size-4 shrink-0 text-primary" />}
            </button>
          ))}
        </div>
      ) : (
        <p className="px-3 py-2 text-meta text-muted-foreground">No reasoning effort options for this model.</p>
      )}
    </div>
  );
}

/** A level as a person reads it: "xhigh" is "Extra high". */
const effortWord = (level: Effort) => ({ minimal: "Minimal", low: "Low", medium: "Medium", high: "High", xhigh: "Extra high", max: "Max" })[level] ?? level;

/** The coding agent's mark, on the rail, its models' rows and the button; with none, its initial in a rounded square, drawn by CSS so it stays out of the row's name. */
function AgentMark({ tab, className = "size-4" }: { tab: Pick<Tab, "name" | "mark">; className?: string }) {
  return tab.mark ? <MarkIcon mark={tab.mark} className={className} /> : <i aria-hidden="true" data-initial={tab.name.slice(0, 1).toUpperCase()} className={cn("flex shrink-0 items-center justify-center rounded border border-current text-[10px] font-semibold not-italic leading-none", className)} />;
}

/** The star's tab of the rail, the favorites. */
const FAVORITES = "*";

/** One way to a model: the model as a provider serves it, and the account or group it is reached through. */
interface Route {
  model: Model;
  /** The account or group its agent names it under (`ModelInfo.group`); empty where it names none. */
  via: string;
}

/** A model its maker calls by one name, with every way the tab has to it. */
interface Row {
  /** The list item's value: the tab's and the name's. */
  value: string;
  label: string;
  routes: Route[];
}

/** Who runs the turn: a coding agent on this machine. */
interface Tab {
  id: string;
  name: string;
  /** What a turn on it means, in a sentence that starts with its name: its mark's title on the rail. */
  about: string;
  mark?: Mark;
  rows: Row[];
  /** Why the agent cannot run a turn here — not installed or not signed in — which its tab says, dimmed on the rail; it then has no models. */
  problem?: string;
  /** What gets it what it waits for: its install or sign-in. */
  fix?: { label: string; run: () => void };
  /** Its subscription's windows, as the agent last said them (Limits.tsx). */
  limits?: AgentLimit[];
}

/**
 * Each coding agent as a tab, in the order the machine's setup lists them;
 * a tab with no models is left out unless it says why it cannot be used, or
 * the setup lists it as not installed.
 */
function tabsOf(catalog: Catalog, setup: AgentSetup[] | undefined, onAgents?: () => void): Tab[] {
  const known = new Map((setup ?? []).map((s) => [`acp/${s.id}`, s]));
  const agents: Tab[] = (catalog.agents ?? []).map((a) => ({
    id: a.id,
    name: a.name,
    about: a.about,
    mark: a.mark ?? known.get(a.id)?.mark,
    rows: rowsOf(a.id, a.models.map((m) => ({ model: m, via: m.group ?? "" }))),
    ...(a.problem ? { problem: a.problem } : {}),
    ...(a.signIn && onAgents ? { fix: { label: "Sign in", run: () => onAgents() } } : {}),
    ...(a.limits?.length ? { limits: a.limits } : {}),
  }));
  const missing: Tab[] = [...known]
    .filter(([id, s]) => !s.installed && !agents.some((a) => a.id === id))
    .map(([id, s]) => ({ id, name: s.name, about: `${s.name} is not installed on this computer.`, mark: s.mark, rows: [], problem: `${s.name} is not installed on this computer.`, ...(onAgents ? { fix: { label: "Install", run: () => onAgents() } } : {}) }));
  const order = [...known.keys()];
  const at = (t: Tab) => (order.includes(t.id) ? order.indexOf(t.id) : order.length);
  return [...agents, ...missing].sort((a, b) => at(a) - at(b)).filter((t) => t.rows.length > 0 || t.problem);
}

/** A tab's models, a row per name, by name; in each, sorted by route and id. */
function rowsOf(tab: string, routes: Route[]): Row[] {
  const byName = new Map<string, Route[]>();
  for (const r of routes) {
    const key = r.model.label.toLowerCase();
    byName.set(key, [...(byName.get(key) ?? []), r]);
  }
  const order = (a: Route, b: Route) => compare(a.via, b.via) || compare(a.model.id, b.model.id);
  return [...byName].map(([key, rs]) => ({ value: `${tab}#${key}`, label: rs[0].model.label, routes: rs.sort(order) })).sort((a, b) => compare(a.label, b.label));
}

/** What typing finds a row by, and each of its accounts when it is open: its name, and each account's model id, maker/model and account. */
const keywordsOf = (row: Row) => [row.label, ...row.routes.flatMap((x) => [x.model.id, x.model.name, x.via])];

/** The row a highlighted list item is, or is one of the accounts of. */
function rowOfValue(tabs: Tab[], value: string): Row | undefined {
  for (const t of tabs) for (const r of t.rows) if (r.value === value || r.routes.some((x) => x.model.id === value)) return r;
  return undefined;
}


/** "claude/claude-opus-4-5-20251101" → "claude-opus-4-5-20251101", the id its provider serves it by. */
const served = (id: string) => id.slice(id.indexOf("/") + 1);

type Model = ModelInfo;

/** Case aside, and numbers as numbers: GPT-5.9 before GPT-5.10. */
const compare = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });

/**
 * Whether `typed` is in one of an item's words — a model's name, id, account
 * or provider — case aside; all fit nothing typed. Not a fuzzy match: across
 * forty long ids, "llama" would find Claude letter by letter.
 */
const fits = (words: readonly string[], typed: string) => words.some((w) => w.toLowerCase().includes(typed.trim().toLowerCase()));

/** An item of the palette's list: its value, what typing finds it by (its value where it gives none), what picking it does, and its row. */
interface Item {
  value: string;
  words?: readonly string[];
  /** `stay` where it was clicked, which keeps the palette open. */
  onSelect: (stay: boolean) => void;
  className?: string;
  children: ReactNode;
}

/**
 * The search box over a tab's list: typing narrows the list to the items it
 * fits and highlights the first; the up and down arrows (Ctrl+N and Ctrl+P,
 * Ctrl+J and Ctrl+K too) walk it, Home and End or Cmd with an arrow go to
 * its ends, Enter picks, and a pointer highlights the item it is over.
 * `empty` says that nothing fits, `children` sit between the box and the list.
 */
function Palette({ ref, items, query, onQuery, active, onActive, search, empty, children }: { ref: Ref<HTMLDivElement>; items: Item[]; query: string; onQuery: (q: string) => void; active: string; onActive: (value: string) => void; search?: Ref<HTMLInputElement>; empty: ReactNode; children: ReactNode }) {
  const id = useId();
  const results = useRef<HTMLDivElement>(null);
  const shown = items.filter((i) => fits(i.words ?? [i.value], query));
  const at = shown.findIndex((i) => i.value === active);
  useEffect(() => {
    const scroller = results.current;
    const selected = scroller?.querySelector('[aria-selected="true"]');
    if (!scroller || !selected) return;
    const view = scroller.getBoundingClientRect();
    const row = selected.getBoundingClientRect();
    // Keep keyboard navigation within the results, even when the sheet itself can scroll.
    if (row.top < view.top) scroller.scrollTop += row.top - view.top;
    else if (row.bottom > view.bottom) scroller.scrollTop += row.bottom - view.bottom;
  }, [active]);
  const keys = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.defaultPrevented || e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === "Enter") {
      e.preventDefault();
      shown[at]?.onSelect(false);
      return;
    }
    const step = e.key === "ArrowDown" || (e.ctrlKey && (e.key === "n" || e.key === "j")) ? 1 : e.key === "ArrowUp" || (e.ctrlKey && (e.key === "p" || e.key === "k")) ? -1 : 0;
    const to = step ? (e.metaKey ? (step > 0 ? shown.length - 1 : 0) : at + step) : e.key === "Home" ? 0 : e.key === "End" ? shown.length - 1 : undefined;
    if (to === undefined) return;
    e.preventDefault();
    if (shown[to]) onActive(shown[to].value);
  };
  return (
    <div ref={ref} className="flex min-h-0 flex-1 flex-col text-foreground" onKeyDown={keys}>
      {search && (
        <div className="flex shrink-0 items-center gap-2 border-b border-border px-3">
          <SearchIcon className="size-4 shrink-0 text-muted-foreground" />
          <input
            ref={search}
            data-framed
            type="text"
            role="combobox"
            aria-label="Search models"
            aria-expanded
            aria-controls={`${id}list`}
            aria-autocomplete="list"
            aria-activedescendant={at >= 0 ? `${id}${at}` : undefined}
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
            placeholder="Search models"
            value={query}
            onChange={(e) => {
              onQuery(e.target.value);
              onActive(items.find((i) => fits(i.words ?? [i.value], e.target.value))?.value ?? "");
            }}
            className="h-10 w-full bg-transparent text-body outline-none placeholder:text-muted-foreground pointer-coarse:text-base"
          />
        </div>
      )}
      <div ref={results} className="flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-y-contain">
        {children}
        <div id={`${id}list`} role="listbox" aria-label="Models" className="flex-1 p-1.5">
          {!shown.length && empty}
          {shown.map((i, n) => (
            <div
              key={i.value}
              id={`${id}${n}`}
              role="option"
              aria-selected={n === at}
              data-selected={n === at}
              className={cn("group/row flex cursor-pointer items-center gap-2 rounded-md px-2.5 py-2 text-body data-[selected=true]:bg-surface-3 pointer-coarse:py-1", i.className)}
              onPointerMove={(e) => e.pointerType === "mouse" && n !== at && onActive(i.value)}
              onClick={() => {
                onActive(i.value);
                i.onSelect(true);
              }}
            >
              {i.children}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

function Empty({ children }: { children: ReactNode }) {
  return (
    <div role="presentation" className="px-2.5 py-2 text-meta text-muted-foreground">
      {children}
    </div>
  );
}


function Name({ children }: { children: ReactNode }) {
  return <span className="min-w-0 flex-1 truncate text-left">{children}</span>;
}
