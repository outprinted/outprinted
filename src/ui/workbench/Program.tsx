import { ChevronDownIcon, ChevronRightIcon, RotateCcwIcon, SearchIcon } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { PanelEdits } from "../state/panel";
import { useKeptSwitch } from "@platform/ui/keptSwitch.ts";
import { groupsShown } from "./groups";
import { MeasuredRow } from "./MeasuredRow";
import { ParamRow } from "./ParamRow";
import { PickedFace, type PickedFaces } from "./PickedFace";
import { CAD_CHECKS } from "../cad/workbench";
import { MATERIALS, type Material } from "../../cad/print/settings";
import { Button } from "@platform/ui/button.tsx";
import { DropdownMenu, DropdownMenuContent, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from "@platform/ui/dropdown-menu.tsx";
import { cn } from "@platform/ui/utils.ts";
import { brand } from "../../shared/built";
import { plural } from "@platform/shared/fmt.ts";
import type { PanelParam } from "../../shared/types";

/**
 * The program as a thing to use, not only to read: its parameters as
 * controls that re-render as they move (the program itself is read in
 * Files, FileView.tsx). The edits go on the inspector's one queue
 * (state/panel.ts), which a setting named in the Print tab's steps uses too.
 *
 * It stays mounted while the inspector shows another tab, so a search or an
 * open group survives switching tabs.
 */

interface Props {
  sessionId: string;
  /** The panel and its edits (state/panel.ts usePanelEdits), held by the inspector. */
  edits: PanelEdits;
  /** The faces picked on the stage and what they are made by: shown alone, until every parameter is asked for. */
  picked: PickedFaces | null;
  busy: boolean;
  /** The version Reset goes back to (session.ts Session `baseline`); the values are on the panel's controls. */
  baseline?: { version: number; label: string };
  /** A check's own work on this shape of the program is running (DocumentView `checking`). */
  checking: boolean;
  /** A parameter the check report asked to show; `n` changes on every request. */
  focus: { param: string; n: number } | null;
  /** The latest edit does not build: the version on screen, the last good one (null: none has built). Said once over the controls, which apply once the program builds, where each edit would say the build's error again. */
  failed: { shown: number | null } | null;
  /** Where the render control goes: the inspector's tab bar, while Parameters is showing. */
  slot: HTMLElement | null;
}

/** Flip one key in a Set, for a setState updater. */
const toggle = (k: string) => (s: Set<string>) => {
  const n = new Set(s);
  n.has(k) ? n.delete(k) : n.add(k);
  return n;
};

export function Program({ sessionId, edits, picked, busy, baseline, checking, focus, failed, slot }: Props) {
  const { shown, shownCode, valued, setValue, commit, cancel, setRange, reset, error, limits, working, unrendered, waiting, auto, switchAuto, renderStaged } = edits;
  const baseTitle = baseline ? `version #${baseline.version} (${baseline.label})` : "";

  /** The button: the document's checks asked for whole — the sweep, even of a part too slow for the server to sweep unasked. Its verdict comes with the document; asked once until it is in, as each ask is a whole check. */
  const [asked, setAsked] = useState(false);
  const [checkError, setCheckError] = useState<string | null>(null);
  const check = () => {
    setAsked(true);
    setCheckError(null);
    void fetch(`/api/session/${sessionId}/params`, { method: "POST" })
      .then(async (res) => {
        if (res.ok) return;
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        setCheckError(body.error ?? `Could not check ranges (${res.status}).`);
      })
      .catch(() => setCheckError("Could not reach the server to check ranges."))
      .finally(() => setAsked(false));
  };
  const said = CAD_CHECKS.panel;
  const sweep = shown.sweep;
  const stale = !!sweep?.stale;

  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const toggleGroup = (g: string) => setCollapsed(toggle(g));
  const [query, setQuery] = useState("");
  /** The advanced controls unfolded at the foot: the person's own choice, kept for every part. */
  const [unfolded, setUnfolded] = useKeptSwitch(`${brand().id}.advancedParams`, false);

  // The check report asked to see a parameter: clear the search, open its group, scroll to it and flash it.
  const rows = useRef(new Map<string, HTMLDivElement>());
  useEffect(() => {
    if (!focus) return;
    const p = shown.params.find((x) => x.name === focus.param);
    if (!p) return;
    setQuery("");
    if (p.advanced) setUnfolded(true);
    else
      setCollapsed((c) => {
        const n = new Set(c);
        n.delete(p.group);
        return n;
      });
    // Twice: once for the group to open, once for the row to be laid out.
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        const el = rows.current.get(p.name);
        if (!el) return;
        el.scrollIntoView({ block: "center" });
        el.classList.remove("flash");
        void el.offsetWidth;
        el.classList.add("flash");
        (document.getElementById(`param-${p.name}`) ?? el.querySelector<HTMLElement>("input, select"))?.focus({ preventScroll: true });
      }),
    );
  }, [focus]);

  /** Every parameter, though a face is picked: until none is, and the next one picked shows its own again. */
  const [all, setAll] = useState(false);
  const some = !!picked;
  useEffect(() => {
    if (!some) setAll(false);
  }, [some]);
  useEffect(() => {
    if (focus) setAll(true);
  }, [focus]);

  const q = query.trim().toLowerCase();
  const alone = !all && !q && picked;
  const { groups, advanced } = useMemo(() => (alone ? { groups: [], advanced: [] } : groupsShown(shown, query)), [shown, query, !alone]);
  const advancedParams = advanced.flatMap((g) => g.params);
  const advancedChanged = advancedParams.filter((p) => p.was !== undefined).length;
  const advancedOpen = q !== "" || unfolded;

  const counts = { params: shown.params.length };
  const hasMaterialParam = shown.params.some((p) => p.name === "material");
  const heldMaterial = edits.held("material");
  const heldMaterialVal = heldMaterial?.kind === "string" ? heldMaterial.value : "";
  const showPrintMaterial = shown.params.length > 0 && !hasMaterialParam && (!q || "material filament print".includes(q));
  const hasPrintGroup = groups.some((g) => /^print$/i.test(g.name));

  const materialControl = (
    <div className="-mx-2 rounded-md px-2" data-param="material">
      <div className="py-1.5">
        <label htmlFor="param-print-material" className="mb-1 block font-medium text-body text-foreground">
          Material
        </label>
        <select
          id="param-print-material"
          data-testid="param-print-material"
          value={heldMaterialVal}
          disabled={busy || working}
          onChange={(e) => {
            const v = e.target.value;
            if (v) edits.material(v as Material);
          }}
          className="h-control w-full cursor-pointer rounded-md border border-border bg-surface-2 px-2 text-body text-foreground outline-none focus:border-border-strong"
        >
          {!heldMaterialVal && <option value="">Auto (from printer, else PLA)</option>}
          {MATERIALS.map((m) => (
            <option key={m} value={m}>
              {m}
            </option>
          ))}
        </select>
      </div>
    </div>
  );
  const row = (p: PanelParam) => (
    <div
      key={p.name}
      data-param={p.name}
      ref={(el) => {
        if (el) rows.current.set(p.name, el);
        else rows.current.delete(p.name);
      }}
      className="-mx-2 rounded-md px-2"
    >
      <ParamRow
        p={valued(p)}
        disabled={busy}
        stale={stale}
        resetTitle={p.was !== undefined ? `Back to ${p.was}, as in ${baseTitle}. Undo brings this value back.` : undefined}
        onReset={() => reset({ op: "reset", name: p.name })}
        onChange={(v) => setValue(p, v)}
        onCommit={() => commit(p)}
        onCancel={() => cancel(p)}
        onRange={(r) => setRange(p, r)}
        // While the program as it stands does not build, the line over the controls says why, once.
        limit={failed ? undefined : limits.get(p.name)}
      />
    </div>
  );
  const modeMenu = (trigger: ReactNode) => (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>{trigger}</DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-56">
        <DropdownMenuLabel className="font-normal text-meta text-muted-foreground">Panel edits; remembered here.</DropdownMenuLabel>
        <DropdownMenuRadioGroup value={auto ? "auto" : "manual"} onValueChange={(v) => switchAuto(v === "auto")}>
          <DropdownMenuRadioItem value="auto">Render as you edit</DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="manual">Render on click</DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
  const renderControl = !shownCode.trim() ? null : auto || !unrendered ? (
    modeMenu(
      <Button size="xs" variant="ghost" aria-label="Render mode" title={auto ? "Changes render as you make them" : "Changes wait for Render"}>
        {auto ? "Auto" : "Manual"}
        <ChevronDownIcon />
      </Button>,
    )
  ) : (
    <span className="inline-flex">
      <Button size="xs" className="rounded-r-none" disabled={busy || working} onClick={renderStaged} title="Render the changes made in the panel since the last render, as one version">
        Render{waiting ? <span className="tabular-nums opacity-70">· {waiting}</span> : null}
      </Button>
      {modeMenu(
        <Button size="xs" className="rounded-l-none border-primary-foreground/20 border-l px-1" aria-label="Render mode" title="Render mode">
          <ChevronDownIcon />
        </Button>,
      )}
    </span>
  );

  const checkButton = said && (
    <Button size="sm" variant="outline" onClick={check} disabled={busy || asked} title={said.title}>
      {said.ask}
    </Button>
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {slot && renderControl && createPortal(renderControl, slot)}
      {/* In the status bar's words of a failed build (CheckSummary.tsx). */}
      {failed && (
        <div className="border-destructive/40 border-b bg-destructive/10 px-3 py-2 text-destructive text-meta">
          {failed.shown ? `Build failed · showing v${failed.shown}, the last good build. The latest edit does not build; the sliders apply once it does.` : "The program does not build; the sliders apply once it does."}
        </div>
      )}
      {error && !(failed && error.built) && (
        <div role="alert" className="whitespace-pre-wrap border-destructive/40 border-b bg-destructive/10 px-3 py-2 font-mono text-destructive text-meta">
          Not applied — the document is unchanged. {error.text}
        </div>
      )}
      {checkError && (
        <div role="alert" className="border-destructive/40 border-b bg-destructive/10 px-3 py-2 text-destructive text-meta">
          {checkError}
        </div>
      )}

      <div className="flex items-center gap-2 border-border border-b px-3 py-2">
        <label className="relative flex min-w-0 flex-1 items-center">
          <SearchIcon className="pointer-events-none absolute left-2 size-4 text-dim" />
          <input
            type="search"
            name="search-parameters"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={counts.params ? `Search ${plural(counts.params, "parameter")}` : "Search parameters"}
            aria-label="Search parameters"
            className="h-control w-full min-w-0 rounded-md border border-border bg-surface-2 pr-2 pl-8 text-body text-foreground outline-none placeholder:text-dim focus:border-border-strong"
          />
        </label>
        {counts.params > 0 &&
          said &&
          (checking ? (
            <span className="text-meta text-muted-foreground" aria-live="polite">
              {said.running}
            </span>
          ) : sweep?.sampled ? (
            <span className="text-dim text-meta" title={sweep.sampled}>
              {said.done}
            </span>
          ) : (
            checkButton
          ))}
      </div>

      {sweep?.note && !(sweep.note.failed && error) && (
        <div className={cn("border-border border-b px-3 py-2 text-meta", sweep.note.warn ? "bg-warning/10 text-warning" : "text-muted-foreground")}>{sweep.note.text}</div>
      )}

      {alone && (
        <div className="thin-scrollbar min-h-0 flex-1 overflow-y-auto">
          <PickedFace key={alone.n} picked={alone} edits={edits} busy={busy} row={row} onAll={() => setAll(true)} />
        </div>
      )}
      <div className={cn("thin-scrollbar min-h-0 flex-1 overflow-y-auto", alone && "hidden")}>
        {shown.params.length === 0 && (
          <p className="p-4 text-body text-muted-foreground">
            {shownCode.trim() ? "No parameters: this program sets no name to a plain value at its top level, as width = 60 does. Ask for named dimensions at the top and they appear here as controls." : "No program yet: a part's parameters show here once it has one."}
          </p>
        )}
        {shown.params.length > 0 && groups.length === 0 && advanced.length === 0 && !showPrintMaterial && <p className="p-4 text-body text-muted-foreground">No parameter matches “{query}”.</p>}
        {groups.map((g) => {
          const open = q !== "" || !collapsed.has(g.name);
          const groupChanged = g.params.filter((p) => p.was !== undefined);
          const isPrint = /^print$/i.test(g.name);
          return (
            <section key={g.name || "(top)"} className="border-border border-b">
              {g.name && (
                <div className="flex items-center gap-1 pr-2">
                  <button type="button" aria-expanded={open} onClick={() => toggleGroup(g.name)} className="flex h-10 min-w-0 flex-1 items-center gap-1.5 px-3 text-left font-medium text-body text-foreground">
                    {open ? <ChevronDownIcon className="size-4 shrink-0 text-dim" /> : <ChevronRightIcon className="size-4 shrink-0 text-dim" />}
                    <span className="truncate">{g.name}</span>
                    <span className="font-normal text-dim text-meta">{g.params.length + (isPrint && showPrintMaterial ? 1 : 0)}</span>
                  </button>
                  {groupChanged.length > 0 && (
                    <Button size="xs" variant="ghost" disabled={busy} onClick={() => reset({ op: "reset", group: g.name })} title={`Put the ${groupChanged.length} changed value${groupChanged.length > 1 ? "s" : ""} in ${g.name} back to ${baseTitle}. Undo brings them back.`}>
                      <RotateCcwIcon />
                      Reset group
                    </Button>
                  )}
                </div>
              )}
              {open && (
                <div className={cn("px-3 pb-2", !g.name && "pt-1")}>
                  {isPrint && showPrintMaterial && materialControl}
                  {g.params.map(row)}
                </div>
              )}
            </section>
          );
        })}
        {showPrintMaterial && !hasPrintGroup && (
          <section className="border-border border-b">
            <div className="flex items-center gap-1 pr-2">
              <button type="button" aria-expanded={q !== "" || !collapsed.has("Print")} onClick={() => toggleGroup("Print")} className="flex h-10 min-w-0 flex-1 items-center gap-1.5 px-3 text-left font-medium text-body text-foreground">
                {q !== "" || !collapsed.has("Print") ? <ChevronDownIcon className="size-4 shrink-0 text-dim" /> : <ChevronRightIcon className="size-4 shrink-0 text-dim" />}
                <span className="truncate">Print</span>
                <span className="font-normal text-dim text-meta">1</span>
              </button>
            </div>
            {(q !== "" || !collapsed.has("Print")) && <div className="px-3 pb-2">{materialControl}</div>}
          </section>
        )}
        {advancedParams.length > 0 && (
          <section className="border-border border-b" aria-label="Advanced">
            <button type="button" aria-expanded={advancedOpen} onClick={() => setUnfolded(!unfolded)} title="Settings most people leave as they are. Open or folded, it stays so for every part." className="flex h-10 w-full items-center gap-1.5 px-3 text-left font-medium text-body text-foreground">
              {advancedOpen ? <ChevronDownIcon className="size-4 shrink-0 text-dim" /> : <ChevronRightIcon className="size-4 shrink-0 text-dim" />}
              Advanced
              <span className="font-normal text-dim text-meta">{advancedParams.length}</span>
              <span className="flex-1" />
              {advancedChanged > 0 && <span className="font-normal text-meta text-muted-foreground">{advancedChanged} changed</span>}
            </button>
            {advancedOpen && (
              <div className="px-3 pb-2">
                {/* The sweep a new version starts by itself leaves these: while it is all there is, they are checked from here. */}
                {sweep?.unswept && !checking && checkButton && (
                  <div className="flex items-center gap-2 pb-1">
                    <p className="min-w-0 flex-1 text-dim text-meta">The ranges of these are not checked yet.</p>
                    {checkButton}
                  </div>
                )}
                {advanced.map((g) => (
                  <div key={g.name || "(top)"}>
                    {g.name && <h4 className="pt-1 text-dim text-meta">{g.name}</h4>}
                    {g.params.map(row)}
                  </div>
                ))}
              </div>
            )}
          </section>
        )}
        {shown.measured.length > 0 && !q && (
          <section className="border-border border-b" aria-label="Measured">
            <button type="button" aria-expanded={!collapsed.has("__measured")} onClick={() => toggleGroup("__measured")} className="flex h-10 w-full items-center gap-1.5 px-3 text-left font-medium text-body text-muted-foreground hover:text-foreground">
              {collapsed.has("__measured") ? <ChevronRightIcon className="size-4 text-dim" /> : <ChevronDownIcon className="size-4 text-dim" />}
              Measured
              <span className="font-normal text-dim text-meta">{shown.measured.length}</span>
            </button>
            {!collapsed.has("__measured") && (
              <div className="px-3 pb-3">
                <p className="mb-1.5 text-dim text-meta">
                  Read from the measuring sheets: a new sheet, or your correction, changes them.{shown.measured.some((m) => m.of) ? " The project's are every part's." : ""}
                </p>
                {/* Keyed by the document too: the panel stays mounted from one document to the next, and a correction being typed, or its note, is its document's. */}
                {shown.measured.map((m) => (
                  <MeasuredRow key={`${sessionId}:${m.step}`} sessionId={sessionId} size={m} busy={busy} />
                ))}
              </div>
            )}
          </section>
        )}
        {shown.derived.length > 0 && !q && (
          <section className="border-border border-b">
            <button type="button" aria-expanded={!collapsed.has("__derived")} onClick={() => toggleGroup("__derived")} className="flex h-10 w-full items-center gap-1.5 px-3 text-left font-medium text-body text-muted-foreground hover:text-foreground">
              {collapsed.has("__derived") ? <ChevronRightIcon className="size-4 text-dim" /> : <ChevronDownIcon className="size-4 text-dim" />}
              Computed
              <span className="font-normal text-dim text-meta">{shown.derived.length}</span>
            </button>
            {!collapsed.has("__derived") && (
              <div className="px-3 pb-3">
                <p className="mb-1.5 text-dim text-meta">Worked out from other values.</p>
                {shown.derived.map((d) => (
                  <div key={`${d.name}:${d.line}`} className="flex min-w-0 items-baseline gap-2 py-0.5 font-mono text-meta" title={`line ${d.line}`}>
                    <span className="shrink-0 text-muted-foreground">{d.name}</span>
                    <span className="text-dim">=</span>
                    <span className="truncate text-dim">{d.expr}</span>
                  </div>
                ))}
              </div>
            )}
          </section>
        )}
      </div>
    </div>
  );
}
