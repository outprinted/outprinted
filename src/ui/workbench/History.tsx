import { useQuery } from "@tanstack/react-query";
import { ChevronDownIcon, ChevronRightIcon, FileDiffIcon, History as HistoryIcon, PrinterIcon, RotateCcwIcon } from "lucide-react";
import { useState } from "react";
import { brand } from "../../shared/built";
import { changedWords } from "../../shared/changed";
import { datedClock, fmt, plural } from "@platform/shared/fmt.ts";
import { getJson } from "@platform/ui/fetch.ts";
import type { PrintRunRecord } from "../../shared/printJob";
import { type Changed, type DocumentView, type HistoryEntry, type PanelParam, settingSaid } from "../../shared/types";
import { SenderLine } from "@platform/chat/Received.tsx";
import { authorLine } from "../state/author";
import { historyChanges, versionCompared } from "../state/history";
import { Button } from "@platform/ui/button.tsx";
import { cn } from "@platform/ui/utils.ts";

/**
 * The inspector's History tab: every version, newest first, each with what
 * it changed from the one before it (the changes route: its settings, from →
 * to, and its files with the lines added and taken out) and a way back to
 * it. The versions an agent's turn wrote are folded into one row under the
 * turn, which says what the person asked and what the agent answered last
 * (the document's view, `turnsSaid`) and offers a way back to before the
 * turn, and who sent what it was asked where another document of the
 * project did (a part's report, the lead's brief), each a link that opens
 * it; a click opens it to its versions. The newest turn is open, so the
 * version on screen shows; versions made by hand are rows of their own. The
 * latest is current while the project stands at it; where the project has
 * moved on from it (`moved`: an edit that does not build, unbuilt work) it
 * is the last that built, and offered back like any other. A setting is
 * called what its slider is called (the panel's heading), in what a row
 * says it changed and in a label written of edits by hand ("set plate_t"
 * reads "set Plate thickness"); one with no slider now, by its name in the
 * program.
 */

interface Props {
  sessionId: string;
  history: HistoryEntry[];
  /** The program's controls as the panel shows them: what each setting is called. */
  controls: PanelParam[];
  /** Which turns "Revert turn" can take back, and whether each already is (the document's view). */
  turnVersions: DocumentView["turnVersions"];
  /** What each turn was asked and answered (the document's view); none in a view kept from before it said them. */
  turnsSaid: DocumentView["turnsSaid"] | undefined;
  /** The project has moved on from the latest version (state/history.ts movedOn). */
  moved: boolean;
  disabled: boolean;
  error: string | null;
  working: boolean;
  /** Ask the document route for a revert: `{ op: "revert", index }` or `{ op: "revertTurn", turn }`. */
  run: (body: unknown) => void;
  /** Open another document: the part or project that sent what a turn was asked. */
  onOpenDocument?: (id: string) => void;
}

export function History({ sessionId, history, controls, turnVersions, turnsSaid, moved, disabled, error, working, run, onOpenDocument }: Props) {
  const { data } = useQuery(historyChanges(sessionId, history.length, history.at(-1)?.at));
  const runsQuery = useQuery({
    queryKey: ["print-send-list", sessionId],
    queryFn: () => getJson<{ runs?: PrintRunRecord[] }>(`/api/session/${encodeURIComponent(sessionId)}/print/send`),
    enabled: history.length > 0,
  });
  const runsByVersion = new Map<number, PrintRunRecord[]>();
  for (const r of runsQuery.data?.runs ?? []) {
    const list = runsByVersion.get(r.version) ?? [];
    list.push(r);
    runsByVersion.set(r.version, list);
  }
  const changes = data?.changes ?? [];
  const headings = new Map(controls.map((p) => [p.name, p.heading]));
  const called = (name: string) => headings.get(name) ?? name;
  // Which turns the person opened or folded, by their first version; the rest as they start.
  const [opened, setOpened] = useState<Record<number, boolean>>({});

  // Consecutive versions written by one agent turn are shown as a group with
  // a "revert turn" button that goes back to the version before the group.
  const groups: Array<{ turn?: string; no: number; entries: HistoryEntry[] }> = [];
  let turns = 0;
  for (const h of history) {
    const g = groups[groups.length - 1];
    if (h.turn && g?.turn === h.turn) g.entries.push(h);
    else groups.push({ turn: h.turn, no: h.turn ? ++turns : 0, entries: [h] });
  }
  const newest = [...groups].reverse().find((g) => g.turn);
  const open = (g: (typeof groups)[number]) => !g.turn || (opened[g.entries[0].index] ?? g === newest);

  return (
    <div className="thin-scrollbar min-h-0 flex-1 overflow-y-auto">
      {error && <div role="alert" className="border-destructive/40 border-b bg-destructive/10 px-3 py-2 text-destructive text-meta">{error}</div>}
      {working && <div className="border-border border-b px-3 py-2 text-meta text-muted-foreground" aria-live="polite">Rebuilding…</div>}
      {history.length === 0 && (
        <div className="flex flex-col items-center gap-2 p-6 text-center text-muted-foreground">
          <HistoryIcon className="size-5 text-dim" />
          <p className="text-body">Nothing yet. Every successful build becomes a version here, and any version can be brought back.</p>
        </div>
      )}
      {[...groups].reverse().map((g) => {
        const said = g.turn ? turnsSaid?.[g.turn] : undefined;
        const first = g.entries[0].index;
        return (
          <div key={first}>
            {g.turn && (
              <div className="flex items-start gap-2 border-border border-b bg-surface-2/60 px-3 py-1.5">
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <button
                    type="button"
                    className="flex min-w-0 items-start gap-1.5 text-left"
                    aria-expanded={open(g)}
                    title={open(g) ? "Fold this turn's versions" : "Show this turn's versions"}
                    onClick={() => setOpened((o) => ({ ...o, [first]: !open(g) }))}
                  >
                    {open(g) ? <ChevronDownIcon className="mt-0.5 size-3.5 shrink-0 text-dim" /> : <ChevronRightIcon className="mt-0.5 size-3.5 shrink-0 text-dim" />}
                    <span className="text-meta text-muted-foreground">
                      {/* A coding agent of the person's own names itself; the app's own agent is the app's name (src/author, shared/built.ts `brand`). */}
                      {g.entries[0].author && g.entries[0].author.harness !== brand().name ? g.entries[0].author.harness : "Model"} turn {g.no}
                      {g.entries[0].author ? ` · ${authorLine(g.entries[0].author, { harness: false })}` : ""} · {plural(g.entries.length, "version")}
                    </span>
                  </button>
                  {/* Out of the fold's button, which holds no other: each name opens the document that sent what the turn was asked. */}
                  {said?.from?.map((from, i) => (
                    <SenderLine key={i} from={from} onOpen={onOpenDocument} here={sessionId} className="pl-5" />
                  ))}
                  {(said?.asked || said?.answered) && (
                    // The fold's button again, for a pointer on the words; a keyboard has the one above.
                    <button type="button" tabIndex={-1} className="flex min-w-0 flex-col gap-0.5 pl-5 text-left" onClick={() => setOpened((o) => ({ ...o, [first]: !open(g) }))}>
                      {said.asked && (
                        <span className="line-clamp-2 text-body text-foreground" title={said.asked}>
                          {said.asked}
                        </span>
                      )}
                      {said.answered && (
                        <span className="truncate text-dim text-meta" title={said.answered}>
                          {said.answered}
                        </span>
                      )}
                    </button>
                  )}
                </div>
                {turnVersions[g.turn] && (
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={disabled || turnVersions[g.turn].reverted}
                    title={`Put the document back to version #${first}, as it was before this turn`}
                    onClick={() => run({ op: "revertTurn", turn: g.turn })}
                  >
                    <RotateCcwIcon />
                    Revert turn
                  </Button>
                )}
              </div>
            )}
            {open(g) && [...g.entries].reverse().map((h) => <Version key={h.index} sessionId={sessionId} entry={h} called={called} changed={changes[h.index] ?? null} runs={runsByVersion.get(h.index + 1) ?? []} current={!moved && h.index === history.length - 1} disabled={disabled} run={run} />)}
          </div>
        );
      })}
    </div>
  );
}

/** A label written of edits by hand (panel.ts labelOf, commands.ts `set_param`'s), each setting it names as `called` calls it: "set plate_t, wall" reads "set Plate thickness, Wall". Any other is the agent's or the person's own words, as written. */
function labelCalled(label: string, called: (name: string) => string): string {
  const m = /^(set|reset|range) (.+)$/.exec(label);
  return m ? `${m[1]} ${m[2].split(", ").map((item) => item.replace(/^[A-Za-z_$][\w$]*/, called)).join(", ")}` : label;
}

/** One version's row: its number, label, what it changed, who wrote it where no turn's header says, its time, Changes (but the first's) and Restore, and the changes opened under it, which a click on the row opens too. */
function Version({ sessionId, entry: h, called, changed, runs, current, disabled, run }: { sessionId: string; entry: HistoryEntry; called: (name: string) => string; changed: Changed | null; runs: PrintRunRecord[]; current: boolean; disabled: boolean; run: (body: unknown) => void }) {
  const [showing, setShowing] = useState(false);
  const label = labelCalled(h.label, called);
  const words = changed && changedWords(changed, called);
  const said = words ? [...words.settings, ...words.files].join(" · ") : "";
  return (
    <div className={cn("border-border/70 border-b", showing && "bg-surface-2")}>
      <div className="flex min-h-11 items-center gap-2 px-3 py-1.5">
        {/* The row itself opens its changes, as Changes does: what a person clicks a version for. The first has none to open. */}
        <button
          type="button"
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left disabled:cursor-default"
          disabled={h.index === 0}
          aria-expanded={h.index > 0 ? showing : undefined}
          aria-label={`Version #${h.index + 1}, ${label}${h.index > 0 ? `: ${showing ? "fold" : "show"} what it changed` : ""}`}
          onClick={() => setShowing((v) => !v)}
        >
        <span className="w-8 shrink-0 text-right font-mono text-dim text-meta">#{h.index + 1}</span>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-body text-foreground" title={label}>
            {label}
          </span>
          {said && (
            <span className="truncate text-dim text-meta" title={said}>
              {said}
            </span>
          )}
          {h.links && (
            <span className="truncate text-dim text-meta" title="The versions of the project's other parts this one was built against">
              against {h.links.map((l) => `${l.name}${l.params ? ` at ${settingSaid(l.params)}` : ""} v${l.number}`).join(", ")}
            </span>
          )}
          {!h.turn && h.author && (
            <span className="text-dim text-meta" title={`${authorLine(h.author)}${h.author.harnessVersion ? ` (${h.author.harness} ${h.author.harnessVersion})` : ""}`}>
              {authorLine(h.author)}
            </span>
          )}
          {runs.length > 0 && (
            <span className="mt-0.5 flex flex-wrap items-center gap-1" data-testid="version-print-runs">
              {runs.slice(0, 2).map((pr) => {
                const outcomeText =
                  pr.outcome === "finished"
                    ? "Finished"
                    : pr.outcome === "printing"
                      ? pr.progress !== undefined
                        ? `Printing ${pr.progress}%`
                        : "Printing"
                      : pr.outcome === "canceled"
                        ? "Canceled"
                        : pr.outcome === "failed"
                          ? "Failed"
                          : "Sent";
                const tone =
                  pr.outcome === "finished"
                    ? "border-success/35 bg-success/10 text-success"
                    : pr.outcome === "printing"
                      ? "border-primary/40 bg-primary/10 text-primary"
                      : pr.outcome === "failed" || pr.outcome === "canceled"
                        ? "border-warning/40 bg-warning/10 text-warning"
                        : "border-border bg-surface-2 text-muted-foreground";
                return (
                  <span
                    key={pr.id}
                    className={cn("inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[11px]", tone)}
                    title={`${pr.printerName} · Plate ${pr.plate} · ${fmt(pr.totalGrams, 1)} g ${pr.materials.join("/")}`}
                  >
                    <PrinterIcon className="size-2.5 shrink-0" />
                    <span>
                      {pr.printerName} · {fmt(pr.totalGrams, pr.totalGrams < 10 ? 1 : 0)} g {pr.materials.join("/")} · {outcomeText}
                    </span>
                  </span>
                );
              })}
            </span>
          )}
        </span>
        <span className="shrink-0 font-mono text-dim text-meta" title={new Date(h.at).toLocaleString()}>
          {datedClock(h.at)}
        </span>
        </button>
        {h.index > 0 && (
          <Button size="icon-sm" variant={showing ? "active" : "ghost"} aria-label="Changes" aria-expanded={showing} title={`What version #${h.index + 1} changed from #${h.index}: its lines, and its build against the one before`} onClick={() => setShowing((v) => !v)}>
            <FileDiffIcon />
          </Button>
        )}
        {current ? (
          <span className="w-16 shrink-0 text-center text-meta text-success">current</span>
        ) : (
          <Button size="xs" variant="outline" className="w-16" disabled={disabled} title={`Make version #${h.index + 1} the current one; this is itself a new version, so it can be undone`} onClick={() => run({ op: "revert", index: h.index })}>
            Restore
          </Button>
        )}
      </div>
      {showing && <Changes sessionId={sessionId} entry={h} />}
    </div>
  );
}

/** A version against the one before it (the changes route's `?version=`): the two builds compared with their picture, where the app compares builds, and each text file's changed lines. */
function Changes({ sessionId, entry: h }: { sessionId: string; entry: HistoryEntry }) {
  const { data, error, isPending } = useQuery(versionCompared(sessionId, h.index + 1, h.at));
  if (isPending) return <p className="px-3 pb-2 pl-13 text-dim text-meta">Comparing with #{h.index}…</p>;
  if (error || !data) return <p className="px-3 pb-2 pl-13 text-destructive text-meta">{error instanceof Error ? error.message : "Could not compare."}</p>;
  const { builds, patches } = data.compared;
  return (
    <div className="flex flex-col gap-2 px-3 pb-3 pl-13">
      {builds?.picture && <img src={builds.picture.dataUrl} alt={builds.picture.shows} title={builds.picture.shows} className="w-full rounded border border-border bg-surface-2" />}
      {builds?.lines.map((l) => (
        <p key={l} className="text-meta text-muted-foreground">
          {l}
        </p>
      ))}
      {patches.map((f) => (
        <details key={f.path} open={patches.length === 1}>
          <summary className="cursor-pointer font-mono text-foreground text-meta">{f.path}</summary>
          <pre className="thin-scrollbar mt-1 overflow-x-auto rounded bg-surface-2 p-2 font-mono text-meta leading-snug">
            {f.hunks.map((hunk) => (
              <span key={`${hunk.before}:${hunk.after}`} className="block">
                <span className="block text-dim">
                  @@ line {hunk.after} @@
                </span>
                {hunk.lines.map((l, i) => (
                  <span key={i} className={`block whitespace-pre ${l.startsWith("+") ? "bg-success/10 text-success" : l.startsWith("-") ? "bg-destructive/10 text-destructive" : "text-muted-foreground"}`}>
                    {l}
                  </span>
                ))}
              </span>
            ))}
          </pre>
        </details>
      ))}
    </div>
  );
}
