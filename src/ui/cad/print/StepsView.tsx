import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import { BookOpenIcon, CheckIcon, ChevronDownIcon, ListChecksIcon, TriangleAlertIcon } from "lucide-react";
import type { ReactNode } from "react";
import { Button } from "@platform/ui/button.tsx";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@platform/ui/collapsible.tsx";
import { getJson } from "@platform/ui/fetch.ts";
import { store, useStore } from "@platform/ui/store.ts";
import { useUndo } from "@platform/ui/undo.tsx";
import { cn } from "@platform/ui/utils.ts";
import { fmt, plural } from "@platform/shared/fmt.ts";
import { fitNotTested } from "../../../cad/measure/sizes";
import type { BomView } from "../../../cad/print/bom/types";
import { BAMBU_LAB } from "../../../cad/print/printers";
import type { TestPrint } from "../../../cad/print/region";
import { printTime } from "../../../cad/print/shared";
import { allSliced, sliceAt, totalsOf } from "../../../cad/print/sliced";
import { type Card, cardsOf, pausePicture, pauseWords, scopeOf, stepsOf } from "../../../cad/print/steps";
import type { CadView } from "../../../cad/shared";
import { Link } from "../../../router";
import { brand } from "../../../shared/built";
import type { DocumentView } from "../../../shared/types";
import { fileUrl, projectFiles } from "../../state/files";
import { fileQuery } from "../../workbench/FileView";
import type { TabProps } from "../../workbench/rail";
import { checksOf, worstOf } from "./checks";
import { type Fit, FitCard } from "./FitCard";
import type { PrintJob } from "./job";
import { useLoaded } from "./Loaded";
import { usePrinterMake } from "./Printer";
import { atWork, PrinterMonitor } from "./PrinterMonitor";
import { choose, showPrintView } from "./shown";
import { EditsSaid, LiveSettings, plain, StepCard, stepKey, Steps } from "./StepCards";
import { type Ticks, useTicks } from "./ticks";
import { TestCard } from "./TestCard";

/**
 * What is done to print the part, put it together and test it, in order,
 * each step ticked as it is done: the plates and their pauses as the print
 * is laid out, with the steps of how-to-print.md before, between and after
 * them (StepCards.tsx), a test print of a fit, and whether it fit.
 */

/** The instructions' file, at the project's root. */
const GUIDE = "how-to-print.md";

/** Where this browser keeps which groups of steps are folded. */
const FOLDED = `${brand().id}.printFolded`;

const NONE: ReadonlySet<string> = new Set();

function remembered(): ReadonlySet<string> {
  try {
    return new Set(JSON.parse(localStorage.getItem(FOLDED) ?? "[]") as string[]);
  } catch {
    // Storage blocked, no browser, or the value unreadable: all open.
    return NONE;
  }
}

/** Which groups of steps are folded, by title, as this browser last left them, for every document, as the page's layout is (layout.ts). */
const folds = store(remembered(), NONE);

function fold(title: string, folded: boolean): void {
  const next = new Set(folds.get());
  if (folded) next.add(title);
  else next.delete(title);
  try {
    localStorage.setItem(FOLDED, JSON.stringify([...next]));
  } catch {
    // Not remembered; still folded.
  }
  folds.set(next);
}

export function StepsView({ job, ...tab }: TabProps & { job: PrintJob }) {
  const { sessionId, view, build, project, edits, busy, ask, own } = tab;
  const { ticked, values, rev } = (view ?? {}) as Partial<DocumentView> & { ticked?: string[] };
  const { plan, laid, slices } = job;
  const base = `/api/session/${encodeURIComponent(sessionId)}`;
  const fit = useQuery({ queryKey: ["fit", sessionId, build], queryFn: () => getJson<Fit>(`${base}/fit`), enabled: !!build }).data;
  // The document's rev moves as test_print names a box, which builds nothing.
  const tested = ["print-test", sessionId, build, rev];
  const test = useQuery({ queryKey: tested, queryFn: () => getJson<{ test: TestPrint | null }>(`${base}/print/test`), enabled: !!build, placeholderData: keepPreviousData }).data?.test ?? null;
  const client = useQueryClient();
  const { data: listed } = useQuery(projectFiles(sessionId, project));
  const written = listed?.files.some((f) => f.path === GUIDE);
  const note = useQuery(fileQuery(fileUrl(sessionId, GUIDE), GUIDE, project, !!written)).data?.text;
  // What the steps name: what the build on screen echoes, under each parameter's own value as it is turned.
  const scope = scopeOf(values ?? {}, edits.shown.params.map((p) => edits.valued(p)));
  const [print, ...others] = cardsOf(written && note !== undefined ? stepsOf(note, scope) : "");
  const plates = laid?.plates ?? [];
  const pauses = plates.flatMap((plate, i) => plate.pauses.map((pause, j) => ({ ...pause, plate: i, n: j })));
  const all = [print!, ...others].flatMap((g) => g.cards);
  // Until the plan is in, a step that words a pause waits for its card rather than standing as one of its own and moving.
  const { words, rest } = plan === undefined && !job.lost ? { words: [], rest: all.filter((c) => pausePicture(c) === null) } : pauseWords(pauses, all);
  const standing = (cards: Card[]) => cards.filter((c) => rest.includes(c));
  // Print's steps written before its first that pictures a pause, all of them when none does, are done before printing: above the plates.
  const first = print!.cards.findIndex((c) => pausePicture(c) !== null);
  const before = standing(first < 0 ? print!.cards : print!.cards.slice(0, first));
  const after = standing(first < 0 ? [] : print!.cards.slice(first));
  const groups = others.map((g) => ({ ...g, cards: standing(g.cards) })).filter((g) => g.cards.length || g.intro);
  const ticks = useTicks(sessionId, ticked, rev);
  const steps = (cards: Card[]) => cards.map((c) => stepKey.step(c.title));
  const printed = [...plates.map((_, i) => stepKey.plate(i + 1)), ...pauses.map((p) => stepKey.pause(p.plate + 1, p.n + 1))];
  const keys = [[...steps(before), ...printed, ...steps(after)], ...groups.map((g) => steps(g.cards))];
  const done = keys.flat().filter(ticks.done).length;
  /** Start over, with Undo ticking again what was ticked: one tap unticked every step for good. */
  const undo = useUndo();
  const startOver = () => {
    const was = ticks.clear();
    undo.offer(`Started over: ${plural(done, "step")} unticked.`, () => ticks.restore(was));
  };
  /** Each group's first card's number: one list through every group. */
  const from = keys.map((_, i) => keys.slice(0, i).flat().length + 1);
  const pictureOf = (spec: string) => `${base}/print/picture?of=${encodeURIComponent(spec)}&build=${encodeURIComponent(build ?? "")}`;
  let n = before.length;
  const printer = useLoaded(usePrinterMake() === BAMBU_LAB);
  const assembled = view as (DocumentView & CadView & BomView) | null;

  return (
    <div className="thin-scrollbar min-h-0 flex-1 overflow-y-auto" data-testid="print-steps">
      <LiveSettings edits={edits} busy={busy}>
        <EditsSaid edits={edits} busy={busy} />
        {printer.optIn?.enabled && atWork(printer.loaded) && (
          <div className="border-border border-b px-3 py-2.5">
            <PrinterMonitor sessionId={sessionId} title={view?.title ?? undefined} plate={1} enabled prominent onAsk={ask} busy={busy} />
          </div>
        )}
        {build && (!!assembled?.explode || !!assembled?.bought?.length) && (
          <Link to={`/assemble/${encodeURIComponent(sessionId)}`} className="flex items-center gap-2.5 border-border border-b px-3 py-2 hover:bg-surface-2" data-testid="print-assemble-link">
            <BookOpenIcon className="size-4 shrink-0 text-dim" />
            <span className="min-w-0">
              <span className="block font-medium text-body text-foreground">Assembly guide</span>
              <span className="block text-meta text-muted-foreground">The kit, a drawing of each step, and the booklet to print</span>
            </span>
          </Link>
        )}
        <Group title={print!.title} keys={keys[0]!} ticks={ticks}>
          <Steps intro={print!.intro} cards={before} from={1} pictureOf={pictureOf} ticks={ticks} />
          {job.lost && <p role="alert" className="border-destructive/40 border-b bg-destructive/10 px-3 py-2 text-destructive text-meta">The plates could not be worked out: {job.lost}</p>}
          {build && !!fit?.unconfirmed.length && (
            <p className="border-warning/40 border-b bg-warning/10 px-3 py-2 text-meta text-warning" data-testid="print-untested">
              {fitNotTested(fit.unconfirmed)}: marked not sure on the measuring sheet. Print it, then say below whether it fit.
            </p>
          )}
          {build && <TestCard sessionId={sessionId} test={test} seconds={slices && allSliced(slices) ? totalsOf(slices).seconds : null} fitted={!!fit?.fitted} busy={busy} own={own} ask={ask} cleared={() => void client.invalidateQueries({ queryKey: tested })} />}
          {plan === undefined && !job.lost && (
            <p className="border-border/70 border-b px-3 py-2 text-meta text-muted-foreground" aria-live="polite">
              Laying the part out…
            </p>
          )}
          {plan === null && <p className="border-border/70 border-b px-3 py-3 text-body text-muted-foreground">Once the part builds, its plates and the steps to print it show here.</p>}
          {plan && "refused" in plan && (
            <p role="alert" className="border-destructive/40 border-b bg-destructive/10 px-3 py-2 text-destructive text-meta">
              It cannot be laid out to print: {plan.refused}
            </p>
          )}
          {plates.map((plate, i) => {
            const slice = sliceAt(slices, i);
            const worst = laid && worstOf(checksOf(view?.report, laid, job.said, i));
            return (
              <div key={i}>
                <StepCard
                  n={++n}
                  title={plates.length > 1 ? `Print plate ${i + 1}` : "Print"}
                  aside={
                    slice && (
                      <span className="shrink-0 font-mono text-meta" title="How long it prints, as sliced">
                        {printTime(slice.seconds)}
                      </span>
                    )
                  }
                  facts={
                    <>
                      <p className="text-meta text-muted-foreground">{plate.pieces.join(", ")}</p>
                      {worst && (
                        <button
                          type="button"
                          onClick={() => {
                            choose(sessionId, { plate: i, drawer: "checks" });
                            showPrintView("slice");
                          }}
                          className={cn("mt-1 inline-flex cursor-pointer items-center gap-1 text-left text-meta hover:underline", worst === "failed" ? "text-destructive" : "text-warning")}
                        >
                          <TriangleAlertIcon className="size-3.5 shrink-0" />
                          See its checks before you print it
                        </button>
                      )}
                    </>
                  }
                  picture={plate.picture ? { src: plate.picture, alt: `Plate ${i + 1}` } : null}
                  tick={stepKey.plate(i + 1)}
                  ticks={ticks}
                  testid="print-plate"
                />
                {plate.pauses.map((pause, j) => {
                  const said = words[pauses.findIndex((p) => p.plate === i && p.n === j)];
                  return (
                    <StepCard
                      key={j}
                      n={++n}
                      title={said ? plain(said.title) : `Pause at ${fmt(pause.z, 1)} mm`}
                      facts={
                        <p className="text-meta text-warning" data-testid="print-pause">
                          {said ? `Pauses at ${fmt(pause.z, 1)} mm: ` : ""}
                          {plural(pause.parts, "part")} go{pause.parts === 1 ? "es" : ""} into the {pause.pieces.join(" and ")}, then resume
                        </p>
                      }
                      body={said?.body}
                      picture={pause.picture ? { src: pause.picture, alt: `The ${pause.pieces.join(" and ")} at ${fmt(pause.z, 1)} mm` } : null}
                      tick={stepKey.pause(i + 1, j + 1)}
                      ticks={ticks}
                      testid="print-pause-card"
                    />
                  );
                })}
              </div>
            );
          })}
          <Steps cards={after} from={from[0]! + before.length + printed.length} pictureOf={pictureOf} ticks={ticks} />
        </Group>

        {groups.map((g, i) => (
          <Group key={g.title} title={g.title} keys={keys[i + 1]!} ticks={ticks}>
            <Steps intro={g.intro} cards={g.cards} from={from[i + 1]!} pictureOf={pictureOf} ticks={ticks} />
          </Group>
        ))}

        {build !== null && listed && (!written || note !== undefined) && !all.length && (
          <div className="flex flex-col items-center gap-2 border-border border-b p-6 text-center text-muted-foreground">
            <ListChecksIcon className="size-5 text-dim" />
            <p className="text-body">No steps yet. With a part to print the agent writes {GUIDE}: what is done before printing, which way round each part goes in at a pause, how it goes together and how to test it.</p>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => ask({ words: `Write ${GUIDE} for this part.` })}>
              {own ? "Copy a request for your agent" : "Ask the agent for them"}
            </Button>
          </div>
        )}

        {build && fit && (fit.sizes > 0 || fit.last || test) && <FitCard sessionId={sessionId} fit={fit} test={!!test} busy={busy} own={own} ask={ask} />}

        {done > 0 && (
          <div className="flex items-center gap-2 px-3 py-2 text-dim text-meta" data-testid="print-progress">
            <span className="flex-1">
              {done} of {keys.flat().length} steps done
            </span>
            <Button size="xs" variant="ghost" onClick={startOver}>
              Start over
            </Button>
          </div>
        )}
        {undo.notice && <div className="px-3 py-2">{undo.notice}</div>}
      </LiveSettings>
    </div>
  );
}

/** Steps under their group's title, which folds them away and opens them again, with how many of them are done either way. */
function Group({ title: written, keys, ticks, children }: { title: string; keys: string[]; ticks: Ticks; children: ReactNode }) {
  const title = plain(written);
  const folded = useStore(folds).has(title);
  const done = keys.filter(ticks.done).length;
  const finished = keys.length > 0 && done === keys.length;
  return (
    <Collapsible asChild open={!folded} onOpenChange={(open) => fold(title, !open)}>
      <section aria-label={title} data-testid="print-group">
        <h3>
          <CollapsibleTrigger className="flex min-h-10 w-full cursor-pointer items-center gap-1.5 border-border border-b px-3 py-1.5 text-left hover:bg-surface-2">
            <ChevronDownIcon className={cn("size-4 shrink-0 text-dim", folded && "-rotate-90")} />
            <span className="min-w-0 flex-1 truncate font-semibold text-body text-foreground">{title}</span>
            {keys.length > 0 && (
              <span className={cn("flex shrink-0 items-center gap-1 font-mono text-meta tabular-nums", finished ? "text-primary" : "text-dim")} data-testid="print-group-done" title={`${done} of ${keys.length} done`}>
                {finished && <CheckIcon className="size-3.5" />}
                {done}/{keys.length}
              </span>
            )}
          </CollapsibleTrigger>
        </h3>
        <CollapsibleContent>{children}</CollapsibleContent>
      </section>
    </Collapsible>
  );
}
