import { CheckIcon, ChevronDownIcon, ChevronRightIcon, EyeIcon, EyeOffIcon, FocusIcon, FolderIcon, PrinterIcon, SearchIcon, ShoppingCartIcon, TruckIcon, XIcon } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { ReadinessStatus } from "./print/readiness";
import type { PartEntry } from "../../cad/shared";
import { cn } from "@platform/ui/utils.ts";
import { matchesPart, type PartRef } from "./partFocus";

/**
 * Collapsible viewport Parts Tree drawer listing printed pieces and bought
 * hardware grouped by assembly hierarchy, with live search, kind filters,
 * per-part and per-group hide/isolate toggles, Hidden (N) reset, readiness
 * status cues, scroll overflow hint, and two-way hover/click focus linked to
 * the 3D scene and Print tab BOM.
 */

type KindFilter = "all" | "printed" | "bought";

interface Props {
  parts: readonly PartEntry[];
  hiddenIds: ReadonlySet<string>;
  onToggleHidden: (id: string) => void;
  onToggleHiddenMany?: (ids: readonly string[]) => void;
  onIsolate?: (ids: readonly string[]) => void;
  onShowAll: () => void;
  hovered: PartRef | null;
  onHover: (ref: PartRef | null) => void;
  onFocus: (part: PartEntry) => void;
  onClose: () => void;
  /** Readiness status per part id for dot and icon cues. */
  statusById?: ReadonlyMap<string, ReadinessStatus>;
  /** Short readiness reason per part id for row tooltips. */
  reasonById?: ReadonlyMap<string, string>;
  /** Part ids currently ghosted by the active Readiness availability filter. */
  ghostIds?: ReadonlySet<string>;
  /** Whether bought hardware is currently drawn in 3D (dims hardware rows when off). */
  hardwareOn: boolean;
}

interface SubGroup {
  key: string;
  label: string;
  items: PartEntry[];
}

const DOT_CLASS: Record<ReadinessStatus, string> = {
  have: "bg-success",
  printed: "bg-success",
  shipping: "bg-primary",
  buy: "bg-destructive",
  to_print: "bg-warning",
};

function StatusIcon({ status }: { status: ReadinessStatus }) {
  if (status === "have" || status === "printed") return <CheckIcon aria-hidden="true" className="size-3 shrink-0 text-success" />;
  if (status === "shipping") return <TruckIcon aria-hidden="true" className="size-3 shrink-0 text-primary" />;
  if (status === "buy") return <ShoppingCartIcon aria-hidden="true" className="size-3 shrink-0 text-destructive" />;
  return <PrinterIcon aria-hidden="true" className="size-3 shrink-0 text-warning" />;
}

/** Group parts by their optional `group` assembly prefix while preserving original order. */
function bucketBySubGroup(items: PartEntry[]): { ungrouped: PartEntry[]; subgroups: SubGroup[] } {
  const ungrouped: PartEntry[] = [];
  const byGroup = new Map<string, PartEntry[]>();
  for (const p of items) {
    if (!p.group) {
      ungrouped.push(p);
      continue;
    }
    const list = byGroup.get(p.group);
    if (list) list.push(p);
    else byGroup.set(p.group, [p]);
  }
  const subgroups: SubGroup[] = [];
  for (const [key, groupItems] of byGroup) {
    // Only create a collapsible folder when a group has multiple parts or multiple distinct groups exist.
    if (groupItems.length === 1 && byGroup.size === 1 && ungrouped.length === 0) {
      ungrouped.push(...groupItems);
    } else {
      subgroups.push({ key, label: key, items: groupItems });
    }
  }
  return { ungrouped, subgroups };
}

export function PartsTree({ parts, hiddenIds, onToggleHidden, onToggleHiddenMany, onIsolate, onShowAll, hovered, onHover, onFocus, onClose, statusById, reasonById, ghostIds, hardwareOn }: Props) {
  const [query, setQuery] = useState("");
  const [kindFilter, setKindFilter] = useState<KindFilter>("all");
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const needle = query.trim().toLowerCase();
  const listRef = useRef<HTMLDivElement>(null);
  const [moreBelow, setMoreBelow] = useState(false);

  const printedCount = useMemo(() => parts.filter((p) => p.kind === "printed").length, [parts]);
  const boughtCount = parts.length - printedCount;

  const sections = useMemo(() => {
    const match = (p: PartEntry) =>
      !needle || p.name.toLowerCase().includes(needle) || (p.group?.toLowerCase().includes(needle) ?? false);
    const printed = kindFilter !== "bought" ? parts.filter((p) => p.kind === "printed" && match(p)) : [];
    const bought = kindFilter !== "printed" ? parts.filter((p) => p.kind === "bought" && match(p)) : [];
    return [
      { id: "printed", label: "Printed", items: printed, ...bucketBySubGroup(printed) },
      { id: "bought", label: "Hardware", items: bought, ...bucketBySubGroup(bought) },
    ].filter((g) => g.items.length > 0);
  }, [parts, needle, kindFilter]);

  useEffect(() => {
    const el = listRef.current;
    if (!el) return;
    const sync = () => setMoreBelow(el.scrollHeight - el.scrollTop - el.clientHeight > 4);
    sync();
    el.addEventListener("scroll", sync, { passive: true });
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(sync) : null;
    ro?.observe(el);
    return () => {
      el.removeEventListener("scroll", sync);
      ro?.disconnect();
    };
  }, [sections, collapsed]);

  const toggleFold = (key: string) =>
    setCollapsed((cur) => {
      const next = new Set(cur);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  const isIsolated = (ids: readonly string[]) =>
    parts.length > ids.length && ids.every((id) => !hiddenIds.has(id)) && hiddenIds.size === parts.length - ids.length;

  const hiddenCount = hiddenIds.size;

  const renderRow = (p: PartEntry, indent: boolean) => {
    const hidden = hiddenIds.has(p.id);
    const solo = isIsolated([p.id]);
    const ghosted = !!ghostIds?.has(p.id);
    const inactive = hidden || ghosted || (p.kind === "bought" && !hardwareOn);
    const isHovered = matchesPart(p, hovered);
    const status = statusById?.get(p.id);
    const reason = reasonById?.get(p.id);
    const title =
      p.kind === "bought" && !hardwareOn
        ? `${p.name} — click to show Hardware and focus`
        : ghosted
          ? `${p.name}${reason ? ` (${reason})` : ""} — filtered out; hover to highlight in 3D`
          : `${p.name}${reason ? ` · ${reason}` : ""}`;
    return (
      <div
        key={p.id}
        data-testid="parts-tree-row"
        data-ghosted={ghosted || undefined}
        onMouseEnter={() => onHover({ kind: p.kind, name: p.name, purchase: p.purchase })}
        onMouseLeave={() => onHover(null)}
        className={cn(
          "group/row flex items-center gap-1 py-1 pr-2 text-meta transition-colors",
          indent ? "pl-5" : "pl-2",
          isHovered && "bg-select/15",
          !isHovered && "hover:bg-surface-3/60",
          inactive && "opacity-45",
        )}
      >
        <button type="button" onClick={() => onFocus(p)} title={title} className="flex min-w-0 flex-1 items-center gap-1.5 text-left">
          <span className={cn("size-1.5 shrink-0 rounded-full", status ? DOT_CLASS[status] : p.kind === "bought" ? "bg-muted-foreground" : "bg-primary/70")} />
          {status && <StatusIcon status={status} />}
          <span className="min-w-0 flex-1 truncate text-foreground">{p.name}</span>
          {p.count > 1 && <span className="shrink-0 font-mono text-[11px] text-dim">×{p.count}</span>}
        </button>
        {onIsolate && parts.length > 1 && (
          <button
            type="button"
            onClick={() => onIsolate([p.id])}
            aria-label={solo ? `Show all (un-isolate ${p.name})` : `Isolate ${p.name}`}
            aria-pressed={solo}
            title={solo ? "Show all parts" : `Isolate ${p.name}`}
            className={cn(
              "inline-flex size-5 shrink-0 items-center justify-center rounded transition-opacity hover:bg-surface-3 hover:text-foreground",
              solo ? "text-primary opacity-100" : "text-dim opacity-0 group-hover/row:opacity-100 focus-visible:opacity-100",
            )}
          >
            <FocusIcon className="size-3.5" />
          </button>
        )}
        <button
          type="button"
          onClick={() => onToggleHidden(p.id)}
          aria-label={`${hidden ? "Show" : "Hide"} ${p.name}`}
          aria-pressed={hidden}
          title={hidden ? `Show ${p.name}` : `Hide ${p.name}`}
          className="inline-flex size-5 shrink-0 items-center justify-center rounded text-dim hover:bg-surface-3 hover:text-foreground"
        >
          {hidden ? <EyeOffIcon className="size-3.5" /> : <EyeIcon className="size-3.5" />}
        </button>
      </div>
    );
  };

  return (
    <aside
      aria-label="Parts tree"
      data-testid="parts-tree"
      className="pointer-events-auto flex max-h-[min(400px,calc(100vh-240px))] w-64 max-w-[calc(100vw-24px)] flex-col overflow-hidden rounded-lg border border-border-strong bg-surface/95 shadow-lg shadow-black/40 backdrop-blur"
    >
      <div className="flex items-center justify-between border-border border-b px-2.5 py-1.5">
        <span className="font-semibold text-meta text-foreground">
          Parts Tree <span className="ml-1 font-mono font-normal text-dim">({parts.length})</span>
        </span>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close parts tree"
          title="Close parts tree"
          className="inline-flex size-5 items-center justify-center rounded text-dim hover:bg-surface-3 hover:text-foreground"
        >
          <XIcon className="size-3.5" />
        </button>
      </div>

      <div className="flex flex-col gap-1.5 border-border border-b p-2">
        <label className="flex h-7 items-center gap-1.5 rounded border border-border bg-background px-2 focus-within:border-ring">
          <SearchIcon className="size-3.5 shrink-0 text-dim" />
          <input
            data-framed
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter parts…"
            aria-label="Filter parts"
            className="min-w-0 flex-1 bg-transparent text-meta text-foreground outline-none placeholder:text-dim"
          />
        </label>
        {printedCount > 0 && boughtCount > 0 && (
          <div className="grid grid-cols-3 gap-0.5 rounded border border-border bg-background p-0.5" role="radiogroup" aria-label="Part kind filter">
            {(
              [
                ["all", `All (${parts.length})`],
                ["printed", `Printed (${printedCount})`],
                ["bought", `HW (${boughtCount})`],
              ] as const
            ).map(([id, text]) => (
              <button
                key={id}
                type="button"
                role="radio"
                aria-checked={kindFilter === id}
                onClick={() => setKindFilter(id)}
                className={cn(
                  "cursor-pointer truncate rounded px-1 py-0.5 font-medium text-[11px] transition-colors",
                  kindFilter === id ? "bg-primary/15 text-primary" : "text-muted-foreground hover:text-foreground",
                )}
              >
                {text}
              </button>
            ))}
          </div>
        )}
        {hiddenCount > 0 ? (
          <button
            type="button"
            onClick={onShowAll}
            data-testid="parts-tree-hidden"
            className="inline-flex w-full cursor-pointer items-center justify-between rounded-full border border-primary/40 bg-primary/10 px-2.5 py-0.5 text-meta text-primary transition-colors hover:bg-primary/15"
          >
            <span>Hidden ({hiddenCount})</span>
            <span className="font-medium">Show all</span>
          </button>
        ) : (
          <div data-testid="parts-tree-hidden" className="px-0.5 text-dim text-meta">
            Hidden (0)
          </div>
        )}
      </div>

      <div className="relative flex min-h-0 flex-1 flex-col">
        <div ref={listRef} className="thin-scrollbar flex-1 overflow-y-auto py-1">
          {sections.length === 0 && <p className="px-2.5 py-2 text-dim text-meta">No matching parts.</p>}
          {sections.map((sec) => {
            const secIds = sec.items.map((p) => p.id);
            const secAllHidden = secIds.every((id) => hiddenIds.has(id));
            const secSolo = isIsolated(secIds);
            return (
              <div key={sec.id} role="group" aria-label={sec.label}>
                <div className="group/sec flex items-center gap-1 px-2 pt-1.5 pb-0.5">
                  <span className="flex-1 font-semibold text-[10px] text-dim uppercase tracking-wider">
                    {sec.label} ({sec.items.length})
                  </span>
                  {onIsolate && parts.length > secIds.length && (
                    <button
                      type="button"
                      onClick={() => onIsolate(secIds)}
                      aria-label={secSolo ? `Show all (un-isolate ${sec.label})` : `Isolate ${sec.label}`}
                      title={secSolo ? "Show all parts" : `Isolate ${sec.label}`}
                      className={cn(
                        "inline-flex size-4 items-center justify-center rounded hover:bg-surface-3 hover:text-foreground",
                        secSolo ? "text-primary opacity-100" : "text-dim opacity-0 group-hover/sec:opacity-100 focus-visible:opacity-100",
                      )}
                    >
                      <FocusIcon className="size-3" />
                    </button>
                  )}
                  {onToggleHiddenMany && secIds.length > 1 && (
                    <button
                      type="button"
                      onClick={() => onToggleHiddenMany(secIds)}
                      aria-label={`${secAllHidden ? "Show" : "Hide"} all ${sec.label}`}
                      title={`${secAllHidden ? "Show" : "Hide"} all ${sec.label}`}
                      className="inline-flex size-4 items-center justify-center rounded text-dim opacity-0 hover:bg-surface-3 hover:text-foreground group-hover/sec:opacity-100 focus-visible:opacity-100"
                    >
                      {secAllHidden ? <EyeOffIcon className="size-3" /> : <EyeIcon className="size-3" />}
                    </button>
                  )}
                </div>

                {sec.subgroups.map((sg) => {
                  const foldKey = `${sec.id}:${sg.key}`;
                  const isFolded = collapsed.has(foldKey) && !needle;
                  const sgIds = sg.items.map((p) => p.id);
                  const sgAllHidden = sgIds.every((id) => hiddenIds.has(id));
                  const sgSolo = isIsolated(sgIds);
                  return (
                    <div key={foldKey} data-testid="parts-tree-group">
                      <div className="group/grp flex items-center gap-1 px-1.5 py-1 text-meta hover:bg-surface-3/40">
                        <button
                          type="button"
                          onClick={() => toggleFold(foldKey)}
                          aria-expanded={!isFolded}
                          className="flex min-w-0 flex-1 items-center gap-1 text-left font-medium text-muted-foreground hover:text-foreground"
                        >
                          {isFolded ? <ChevronRightIcon className="size-3.5 shrink-0 text-dim" /> : <ChevronDownIcon className="size-3.5 shrink-0 text-dim" />}
                          <FolderIcon className="size-3 shrink-0 text-dim" />
                          <span className="min-w-0 flex-1 truncate">{sg.label}</span>
                          <span className="shrink-0 font-mono text-[10px] text-dim">{sg.items.length}</span>
                        </button>
                        {onIsolate && parts.length > sgIds.length && (
                          <button
                            type="button"
                            onClick={() => onIsolate(sgIds)}
                            aria-label={sgSolo ? `Show all (un-isolate ${sg.label})` : `Isolate ${sg.label}`}
                            title={sgSolo ? "Show all parts" : `Isolate group ${sg.label}`}
                            className={cn(
                              "inline-flex size-5 shrink-0 items-center justify-center rounded hover:bg-surface-3 hover:text-foreground",
                              sgSolo ? "text-primary opacity-100" : "text-dim opacity-0 group-hover/grp:opacity-100 focus-visible:opacity-100",
                            )}
                          >
                            <FocusIcon className="size-3.5" />
                          </button>
                        )}
                        {onToggleHiddenMany && (
                          <button
                            type="button"
                            onClick={() => onToggleHiddenMany(sgIds)}
                            aria-label={`${sgAllHidden ? "Show" : "Hide"} group ${sg.label}`}
                            title={`${sgAllHidden ? "Show" : "Hide"} group ${sg.label}`}
                            className="inline-flex size-5 shrink-0 items-center justify-center rounded text-dim hover:bg-surface-3 hover:text-foreground"
                          >
                            {sgAllHidden ? <EyeOffIcon className="size-3.5" /> : <EyeIcon className="size-3.5" />}
                          </button>
                        )}
                      </div>
                      {!isFolded && sg.items.map((p) => renderRow(p, true))}
                    </div>
                  );
                })}

                {sec.ungrouped.map((p) => renderRow(p, false))}
              </div>
            );
          })}
        </div>
        {moreBelow && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0 bottom-0 flex h-7 items-end justify-center bg-gradient-to-t from-surface via-surface/85 to-transparent pb-0.5 text-dim"
          >
            <ChevronDownIcon className="size-3.5 opacity-80" />
          </div>
        )}
      </div>
    </aside>
  );
}
