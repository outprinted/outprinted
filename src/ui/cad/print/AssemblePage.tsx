import { useQuery } from "@tanstack/react-query";
import { ArrowLeftIcon, ArrowRightIcon, CheckIcon, FlameIcon, PrinterIcon, RotateCcwIcon, SparklesIcon, WrenchIcon } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Button } from "@platform/ui/button.tsx";
import { getJson, sendJson } from "@platform/ui/fetch.ts";
import { useHeldWrites } from "@platform/ui/held.ts";
import { cn } from "@platform/ui/utils.ts";
import { assembleTickKey, type AssemblyGuide, type GuideKitItem, type GuideStep } from "../../../cad/print/assembly/types";
import type { Purchase } from "../../../cad/print/bom/types";
import type { ToolNeed } from "../../../cad/print/bom/tools";
import { Link } from "../../../router";

/**
 * Focused desktop/phone IKEA-style assembly guide (`/assemble/:id`): pre-build
 * "Collect these first" kit staging (off-the-shelf, 3D printed, and auto-inferred
 * tools), one-step-at-a-time progressive HLR vector wizard with 1:1 fastener
 * silhouettes, and a `@media print` PDF booklet layout.
 */

const STATUS_BADGE: Record<Purchase, { label: string; cls: string }> = {
  have: { label: "Have", cls: "bg-success/15 text-success" },
  shipping: { label: "Shipping", cls: "bg-primary/15 text-primary" },
  buy: { label: "To buy", cls: "bg-destructive/15 text-destructive" },
};

function stepListText(steps: number[]): string {
  if (!steps.length) return "";
  return steps.length === 1 ? `step ${steps[0]}` : `steps ${steps.join(", ")}`;
}

/** Render generated SVG inside an isolated `<img>` context so SVG scripts and event handlers can never run in the page DOM. */
function InlineSvg({ svg, alt = "", className }: { svg: string; alt?: string; className?: string }) {
  const src = useMemo(() => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`, [svg]);
  return <img src={src} alt={alt} className={className ?? "block"} draggable={false} />;
}

export default function AssemblePage({ id, initialStep }: { id: string; initialStep?: number }) {
  const { data, isLoading, error, refetch } = useQuery({
    queryKey: ["assembly-guide", id],
    queryFn: () => getJson<{ ok: boolean; guide: AssemblyGuide | null; error?: string }>(`/api/session/${encodeURIComponent(id)}/print/guide`),
  });

  const guide = data?.guide ?? null;
  const ticks = useHeldWrites<boolean>(guide?.rev);
  const serverTicked = useMemo(() => new Set(guide?.ticked ?? []), [guide?.ticked]);
  const isTicked = useCallback((key: string) => ticks.held(key) ?? serverTicked.has(key), [ticks, serverTicked]);

  const toggle = useCallback(
    (key: string) => {
      const next = !isTicked(key);
      ticks.write({ [key]: next }, () => sendJson(`/api/session/${encodeURIComponent(id)}/print`, { step: key, done: next }, { keepalive: true }));
    },
    [id, isTicked, ticks],
  );

  // Active view: null = "Collect these first" kit overview; 1..N = focused step number.
  const [activeStep, setActiveStep] = useState<number | null>(initialStep ?? null);

  const itemsByLetter = useMemo(() => new Map((guide?.items ?? []).map((i) => [i.letter, i])), [guide?.items]);
  const boughtItems = useMemo(() => (guide?.items ?? []).filter((i) => i.kind === "bought"), [guide?.items]);
  const printedItems = useMemo(() => (guide?.items ?? []).filter((i) => i.kind === "printed"), [guide?.items]);
  const tools = guide?.tools ?? [];
  const steps = guide?.steps ?? [];

  const allKitKeys = useMemo(
    () => [...(guide?.items ?? []).map((i) => assembleTickKey.item(i)), ...tools.map((t) => assembleTickKey.tool(t.id))],
    [guide?.items, tools],
  );
  const allStepKeys = useMemo(() => steps.map((s) => assembleTickKey.step(s)), [steps]);

  const collectedCount = allKitKeys.filter(isTicked).length;
  const stepsDoneCount = allStepKeys.filter(isTicked).length;
  const nextUndoneStep = useMemo(() => steps.find((s) => !isTicked(assembleTickKey.step(s)))?.number ?? 1, [steps, isTicked]);

  const resetProgress = useCallback(() => {
    const keys = [...allKitKeys, ...allStepKeys];
    if (!keys.length) return;
    ticks.write(Object.fromEntries(keys.map((k) => [k, false])), () =>
      sendJson(`/api/session/${encodeURIComponent(id)}/print`, { step: keys, done: false }, { keepalive: true }),
    );
  }, [allKitKeys, allStepKeys, id, ticks]);

  // Keyboard navigation in focused step mode.
  useEffect(() => {
    if (activeStep === null || !steps.length) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
      if (e.key === "ArrowRight") setActiveStep((cur) => (cur !== null && cur < steps.length ? cur + 1 : cur));
      else if (e.key === "ArrowLeft") setActiveStep((cur) => (cur !== null && cur > 1 ? cur - 1 : null));
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [activeStep, steps.length]);

  if (isLoading) {
    return (
      <main className="grid min-h-dvh place-items-center bg-background p-6 text-foreground">
        <div className="space-y-2 text-center">
          <p className="font-medium text-body">Generating assembly guide…</p>
          <p className="text-meta text-muted-foreground">Projecting progressive hidden-line drawings and 1:1 screw silhouettes from the CAD solids.</p>
        </div>
      </main>
    );
  }

  if (error || !guide) {
    return (
      <main className="grid min-h-dvh place-items-center bg-background p-6 text-foreground">
        <div className="max-w-md space-y-3 text-center">
          <h1 className="font-semibold text-title">Assembly guide unavailable</h1>
          <p className="text-body text-muted-foreground">{error instanceof Error ? error.message : data?.error ?? "Build this part first so its assembly steps can be drawn."}</p>
          <div className="flex justify-center gap-2">
            <Link to={`/?session=${encodeURIComponent(id)}`} className="inline-flex h-control items-center gap-1.5 rounded-md border border-border px-3 text-body hover:bg-surface-2">
              <ArrowLeftIcon className="size-4" /> Back to part
            </Link>
            <Button variant="outline" onClick={() => void refetch()}>
              Try again
            </Button>
          </div>
        </div>
      </main>
    );
  }

  const currentStep = activeStep !== null ? steps.find((s) => s.number === activeStep) ?? steps[0] ?? null : null;
  const trueSizeItems = guide.items.filter((i) => i.trueSizeSvg);

  return (
    <div className="min-h-dvh bg-background text-foreground">
      {/* Screen UI (hidden when printing the booklet) */}
      <div className="flex min-h-dvh flex-col print:hidden">
        <header className="sticky top-0 z-20 flex h-12 items-center gap-3 border-border border-b bg-background/95 px-4 backdrop-blur">
          <Link to={`/?session=${encodeURIComponent(id)}`} className="inline-flex items-center gap-1.5 text-meta text-muted-foreground hover:text-foreground">
            <ArrowLeftIcon className="size-4" />
            <span className="hidden sm:inline">Back to part</span>
          </Link>
          <span className="h-4 w-px bg-border" />
          <h1 className="min-w-0 flex-1 truncate font-semibold text-body">{guide.title}</h1>
          <span className="hidden font-mono text-dim text-meta tabular-nums sm:inline" data-testid="assemble-header-progress">
            {collectedCount}/{allKitKeys.length} collected · {stepsDoneCount}/{steps.length} steps
          </span>
          <div className="inline-flex rounded-md border border-border bg-surface-2 p-0.5 text-meta">
            <button
              type="button"
              aria-pressed={activeStep === null}
              onClick={() => setActiveStep(null)}
              className={cn("rounded px-2.5 py-1 font-medium transition-colors", activeStep === null ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground")}
            >
              Kit
            </button>
            <button
              type="button"
              aria-pressed={activeStep !== null}
              onClick={() => setActiveStep(activeStep ?? nextUndoneStep)}
              disabled={!steps.length}
              className={cn("rounded px-2.5 py-1 font-medium transition-colors disabled:opacity-40", activeStep !== null ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground")}
            >
              Steps
            </button>
          </div>
          <Button size="sm" variant="outline" onClick={() => window.print()} data-testid="assemble-print-pdf">
            <PrinterIcon className="size-3.5" />
            <span className="hidden sm:inline">Print / PDF</span>
          </Button>
        </header>

        {activeStep === null ? (
          <main className="mx-auto w-full max-w-5xl flex-1 space-y-8 px-4 py-6 sm:px-6" data-testid="assemble-kit-view">
            {/* Hero & progress */}
            <section className="space-y-4">
              <div>
                <h2 className="font-semibold text-2xl tracking-tight">{guide.title}</h2>
                <p className="mt-1 text-body text-muted-foreground">
                  {steps.length} {steps.length === 1 ? "step" : "steps"} · {guide.items.length} {guide.items.length === 1 ? "kind" : "kinds"} of part
                  {tools.length > 0 ? ` · ${tools.length} ${tools.length === 1 ? "tool" : "tools"}` : ""}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-6">
                <div>
                  <div className="font-mono font-semibold text-2xl tabular-nums">
                    {collectedCount} / {allKitKeys.length}
                  </div>
                  <div className="text-meta text-muted-foreground">collected</div>
                </div>
                <div className="h-9 w-px bg-border" />
                <div>
                  <div className="font-mono font-semibold text-2xl tabular-nums">
                    {stepsDoneCount} / {steps.length}
                  </div>
                  <div className="text-meta text-muted-foreground">steps done</div>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {steps.length > 0 && (
                  <Button onClick={() => setActiveStep(nextUndoneStep)} data-testid="assemble-start-btn">
                    {stepsDoneCount > 0 && stepsDoneCount < steps.length ? `Continue: step ${nextUndoneStep}` : "Start step 1"}
                    <ArrowRightIcon className="size-4" />
                  </Button>
                )}
                <Button variant="outline" onClick={() => window.print()}>
                  <PrinterIcon className="size-4" /> Print / PDF booklet
                </Button>
                {(collectedCount > 0 || stepsDoneCount > 0) && (
                  <Button variant="ghost" onClick={resetProgress}>
                    <RotateCcwIcon className="size-3.5" /> Reset progress
                  </Button>
                )}
              </div>
            </section>

            {/* Collect these first */}
            <section className="space-y-5">
              <div>
                <h3 className="font-semibold text-base">Collect these first</h3>
                <p className="text-meta text-muted-foreground">Tick each line off as you lay parts and tools out on your bench.</p>
              </div>

              {boughtItems.length > 0 && (
                <KitGroup
                  title="Off the shelf"
                  done={boughtItems.filter((i) => isTicked(assembleTickKey.item(i))).length}
                  total={boughtItems.length}
                >
                  {boughtItems.map((item) => (
                    <KitCard key={item.letter} item={item} checked={isTicked(assembleTickKey.item(item))} onToggle={() => toggle(assembleTickKey.item(item))} />
                  ))}
                </KitGroup>
              )}

              {printedItems.length > 0 && (
                <KitGroup
                  title="3D printed"
                  done={printedItems.filter((i) => isTicked(assembleTickKey.item(i))).length}
                  total={printedItems.length}
                >
                  {printedItems.map((item) => (
                    <KitCard key={item.letter} item={item} checked={isTicked(assembleTickKey.item(item))} onToggle={() => toggle(assembleTickKey.item(item))} />
                  ))}
                </KitGroup>
              )}

              {tools.length > 0 && (
                <KitGroup
                  title="Tools and supplies"
                  done={tools.filter((t) => isTicked(assembleTickKey.tool(t.id))).length}
                  total={tools.length}
                >
                  {tools.map((tool) => (
                    <ToolCard key={tool.id} tool={tool} checked={isTicked(assembleTickKey.tool(tool.id))} onToggle={() => toggle(assembleTickKey.tool(tool.id))} />
                  ))}
                </KitGroup>
              )}
            </section>

            {/* 1:1 Fastener Gauge */}
            {trueSizeItems.length > 0 && (
              <section className="space-y-2.5" data-testid="assemble-fastener-gauge">
                <div>
                  <h3 className="font-semibold text-base">Fasteners — 1:1 actual size</h3>
                  <p className="text-meta text-muted-foreground">Sized in physical millimeters; print at 100% scale to lay real screws directly on top.</p>
                </div>
                <div className="flex flex-wrap items-end gap-5 rounded-lg border border-border bg-white p-4 text-zinc-900">
                  {trueSizeItems.map((item) => (
                    <div key={item.letter} className="flex flex-col items-start gap-1">
                      <div className="flex items-center gap-1.5 text-xs font-medium text-zinc-700">
                        <span className="inline-flex size-5 items-center justify-center rounded-full bg-zinc-900 font-bold text-[11px] text-white">{item.letter}</span>
                        <span>{item.name}</span>
                        <span className="font-mono text-zinc-500">×{item.count}</span>
                      </div>
                      <InlineSvg svg={item.trueSizeSvg!} alt={`1:1 ${item.name}`} />
                    </div>
                  ))}
                </div>
              </section>
            )}

            {/* Step overview thumbnails */}
            {steps.length > 0 && (
              <section className="space-y-3">
                <h3 className="font-semibold text-base">Steps</h3>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
                  {steps.map((step) => {
                    const done = isTicked(assembleTickKey.step(step));
                    return (
                      <button
                        key={step.number}
                        type="button"
                        onClick={() => setActiveStep(step.number)}
                        data-testid={`assemble-step-thumb-${step.number}`}
                        className={cn(
                          "group flex flex-col overflow-hidden rounded-lg border text-left transition-all hover:border-primary/60",
                          done ? "border-success/50 bg-surface-2/40" : "border-border bg-surface-2/30",
                        )}
                      >
                        <div className="relative aspect-[68/50] w-full overflow-hidden border-border/60 border-b bg-white">
                          <InlineSvg svg={step.svg} alt={`Step ${step.number}: ${step.title}`} className="block size-full object-contain" />
                          {done && (
                            <span className="absolute top-2 right-2 inline-flex size-6 items-center justify-center rounded-full bg-success text-white shadow-xs">
                              <CheckIcon className="size-3.5" />
                            </span>
                          )}
                        </div>
                        <div className="p-2.5">
                          <p className="font-medium text-body text-foreground group-hover:text-primary">
                            {step.number}. {step.title}
                          </p>
                          <p className="mt-0.5 text-meta text-muted-foreground">
                            {step.items.map((it) => `${it.count}× ${it.letter}`).join(" · ")}
                          </p>
                        </div>
                      </button>
                    );
                  })}
                </div>
              </section>
            )}
          </main>
        ) : (
          currentStep && (
            <FocusedStepView
              step={currentStep}
              totalSteps={steps.length}
              steps={steps}
              itemsByLetter={itemsByLetter}
              isStepDone={(s) => isTicked(assembleTickKey.step(s))}
              onToggleDone={() => toggle(assembleTickKey.step(currentStep))}
              onSelectStep={(n) => setActiveStep(n)}
              onExit={() => setActiveStep(null)}
            />
          )
        )}
      </div>

      {/* Printable IKEA-style PDF booklet (`window.print()`) */}
      <PrintableBooklet guide={guide} trueSizeItems={trueSizeItems} itemsByLetter={itemsByLetter} />
    </div>
  );
}

function KitGroup({ title, done, total, children }: { title: string; done: number; total: number; children: React.ReactNode }) {
  return (
    <div className="space-y-2">
      <div className="flex items-baseline gap-2">
        <h4 className="font-medium text-meta text-muted-foreground uppercase tracking-wide">{title}</h4>
        <span className="font-mono text-dim text-meta tabular-nums">
          {done}/{total}
        </span>
      </div>
      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3">{children}</div>
    </div>
  );
}

function KitCard({ item, checked, onToggle }: { item: GuideKitItem; checked: boolean; onToggle: () => void }) {
  const badge = item.status ? STATUS_BADGE[item.status] : null;
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={checked}
      onClick={onToggle}
      data-testid={`assemble-kit-${item.letter}`}
      className={cn(
        "flex items-center gap-3 rounded-lg border p-2.5 text-left transition-colors",
        checked ? "border-success/50 bg-success/5 opacity-75" : "border-border bg-surface-2/40 hover:border-border-strong hover:bg-surface-2",
      )}
    >
      <span
        className={cn(
          "inline-flex size-5 shrink-0 items-center justify-center rounded border transition-colors",
          checked ? "border-success bg-success text-white" : "border-border-strong bg-background",
        )}
      >
        {checked && <CheckIcon className="size-3.5" />}
      </span>
      <div className="relative size-14 shrink-0 overflow-hidden rounded-md border border-border/70 bg-white p-1">
        <InlineSvg svg={item.thumbSvg} alt={item.name} className="block size-full object-contain" />
        <span className="absolute top-0.5 left-0.5 inline-flex size-4.5 items-center justify-center rounded-full bg-zinc-900 font-bold text-[10px] text-white">
          {item.letter}
        </span>
      </div>
      <div className="min-w-0 flex-1">
        <p className={cn("truncate font-medium text-body text-foreground", checked && "line-through")}>{item.name}</p>
        <p className="mt-0.5 text-meta text-muted-foreground">
          ×{item.count}
          {item.steps.length > 0 ? ` · ${stepListText(item.steps)}` : ""}
        </p>
        {badge && <span className={cn("mt-1 inline-block rounded px-1.5 py-0.5 font-medium text-[10px]", badge.cls)}>{badge.label}</span>}
      </div>
    </button>
  );
}

function ToolCard({ tool, checked, onToggle }: { tool: ToolNeed; checked: boolean; onToggle: () => void }) {
  const Icon = tool.category === "heat" ? FlameIcon : tool.category === "prep" ? SparklesIcon : WrenchIcon;
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={checked}
      onClick={onToggle}
      className={cn(
        "flex items-center gap-3 rounded-lg border p-2.5 text-left transition-colors",
        checked ? "border-success/50 bg-success/5 opacity-75" : "border-border bg-surface-2/40 hover:border-border-strong hover:bg-surface-2",
      )}
    >
      <span
        className={cn(
          "inline-flex size-5 shrink-0 items-center justify-center rounded border transition-colors",
          checked ? "border-success bg-success text-white" : "border-border-strong bg-background",
        )}
      >
        {checked && <CheckIcon className="size-3.5" />}
      </span>
      <span className="inline-flex size-10 shrink-0 items-center justify-center rounded-md border border-border/70 bg-background text-muted-foreground">
        <Icon className="size-4" />
      </span>
      <div className="min-w-0 flex-1">
        <p className={cn("truncate font-medium text-body text-foreground", checked && "line-through")}>{tool.name}</p>
        <p className="mt-0.5 truncate text-meta text-muted-foreground">{tool.notes}</p>
      </div>
    </button>
  );
}

function FocusedStepView({
  step,
  totalSteps,
  steps,
  itemsByLetter,
  isStepDone,
  onToggleDone,
  onSelectStep,
  onExit,
}: {
  step: GuideStep;
  totalSteps: number;
  steps: GuideStep[];
  itemsByLetter: Map<string, GuideKitItem>;
  isStepDone: (step: GuideStep) => boolean;
  onToggleDone: () => void;
  onSelectStep: (n: number) => void;
  onExit: () => void;
}) {
  const done = isStepDone(step);
  const isLast = step.number >= totalSteps;

  return (
    <div className="flex flex-1 flex-col" data-testid="assemble-step-view">
      <main className="mx-auto grid w-full max-w-6xl flex-1 grid-cols-1 gap-6 p-4 sm:p-6 lg:grid-cols-[minmax(0,1fr)_320px] lg:items-start">
        {/* Main progressive IKEA drawing */}
        <div className="overflow-hidden rounded-xl border border-border bg-white shadow-xs">
          <InlineSvg svg={step.svg} alt={`Step ${step.number}: ${step.title}`} className="block h-auto w-full" />
        </div>

        {/* Right sidebar: instructions, parts for this step, and 1:1 screw silhouettes */}
        <aside className="space-y-4">
          <div>
            <p className="font-mono text-dim text-meta">
              Step {step.number} of {totalSteps}
            </p>
            <h2 className="mt-1 font-semibold text-xl tracking-tight">{step.title}</h2>
            {step.note && <p className="mt-1.5 text-body text-muted-foreground">{step.note}</p>}
          </div>

          <div className="space-y-2.5 border-border border-t pt-4">
            {step.items.map((it) => {
              const kit = itemsByLetter.get(it.letter);
              return (
                <div key={it.letter} className="rounded-lg border border-border bg-surface-2/40 p-2.5">
                  <div className="flex items-center gap-3">
                    {kit && (
                      <div className="relative size-12 shrink-0 overflow-hidden rounded border border-border/70 bg-white p-1">
                        <InlineSvg svg={kit.thumbSvg} alt={kit.name} className="block size-full object-contain" />
                        <span className="absolute top-0.5 left-0.5 inline-flex size-4 items-center justify-center rounded-full bg-zinc-900 font-bold text-[10px] text-white">
                          {it.letter}
                        </span>
                      </div>
                    )}
                    <div className="min-w-0 flex-1">
                      <p className="font-medium text-body text-foreground">
                        <span className="font-mono">{it.count}×</span> {it.name}
                      </p>
                      <p className="text-meta text-muted-foreground">{it.kind === "printed" ? "3D printed" : "Off the shelf"}</p>
                    </div>
                  </div>
                  {kit?.trueSizeSvg && (
                    <div className="mt-2.5 overflow-x-auto rounded border border-border/70 bg-white px-3 py-2 text-zinc-900" data-testid={`step-true-size-${it.letter}`}>
                      <p className="mb-1 font-mono text-[10px] text-zinc-500 uppercase tracking-wide">1:1 gauge (true scale when printed)</p>
                      <InlineSvg svg={kit.trueSizeSvg} alt={`1:1 ${kit.name}`} />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </aside>
      </main>

      {/* Sticky bottom navigation bar */}
      <footer className="sticky bottom-0 z-20 border-border border-t bg-background/95 px-4 py-3 backdrop-blur">
        <div className="mx-auto flex max-w-6xl items-center justify-between gap-3">
          <Button variant="outline" onClick={() => (step.number > 1 ? onSelectStep(step.number - 1) : onExit())}>
            <ArrowLeftIcon className="size-4" />
            {step.number > 1 ? "Back" : "Kit"}
          </Button>

          <nav className="flex items-center gap-1.5" aria-label="Step progress">
            {steps.map((s) => {
              const sDone = isStepDone(s);
              const isCur = s.number === step.number;
              return (
                <button
                  key={s.number}
                  type="button"
                  onClick={() => onSelectStep(s.number)}
                  aria-label={`Step ${s.number}: ${s.title}`}
                  aria-current={isCur ? "step" : undefined}
                  className={cn(
                    "size-2.5 rounded-full transition-all",
                    isCur ? "w-6 bg-foreground" : sDone ? "bg-success" : "bg-border-strong hover:bg-dim",
                  )}
                />
              );
            })}
          </nav>

          <div className="flex items-center gap-2">
            <Button variant={done ? "active" : "outline"} onClick={onToggleDone} data-testid="assemble-mark-done">
              <CheckIcon className={cn("size-4", done && "text-success")} />
              {done ? "Done" : "Mark done"}
            </Button>
            <Button
              onClick={() => {
                if (!done) onToggleDone();
                if (isLast) onExit();
                else onSelectStep(step.number + 1);
              }}
              data-testid="assemble-next-btn"
            >
              {isLast ? "Finish" : "Next"}
              <ArrowRightIcon className="size-4" />
            </Button>
          </div>
        </div>
      </footer>
    </div>
  );
}

/** Clean IKEA-style white-paper booklet rendered only when printing / exporting PDF (`@media print`). */
function PrintableBooklet({
  guide,
  trueSizeItems,
  itemsByLetter,
}: {
  guide: AssemblyGuide;
  trueSizeItems: GuideKitItem[];
  itemsByLetter: Map<string, GuideKitItem>;
}) {
  return (
    <div className="hidden bg-white text-zinc-900 print:block">
      {/* Page 1: Cover, Parts Kit, Tools, and 1:1 Screw Gauge */}
      <section className="space-y-6 p-6">
        <div className="border-zinc-900 border-b-2 pb-3">
          <h1 className="font-bold text-3xl">{guide.title}</h1>
          <p className="mt-1 text-sm text-zinc-600">
            Assembly Guide · {guide.steps.length} {guide.steps.length === 1 ? "step" : "steps"} · {guide.items.length} parts
          </p>
        </div>

        <div className="space-y-2">
          <h2 className="font-bold text-sm uppercase tracking-wider">Parts checklist</h2>
          <div className="grid grid-cols-3 gap-3">
            {guide.items.map((item) => (
              <div key={item.letter} className="flex items-center gap-2.5 rounded border border-zinc-300 p-2">
                <div className="relative size-12 shrink-0">
                  <InlineSvg svg={item.thumbSvg} alt={item.name} className="block size-full object-contain" />
                  <span className="absolute top-0 left-0 inline-flex size-4 items-center justify-center rounded-full bg-zinc-900 font-bold text-[10px] text-white">
                    {item.letter}
                  </span>
                </div>
                <div className="min-w-0 text-xs">
                  <p className="font-semibold">{item.name}</p>
                  <p className="text-zinc-600">
                    ×{item.count} · {item.kind === "printed" ? "3D printed" : "Hardware"}
                  </p>
                </div>
              </div>
            ))}
          </div>
        </div>

        {guide.tools.length > 0 && (
          <div className="space-y-1.5">
            <h2 className="font-bold text-sm uppercase tracking-wider">Tools needed</h2>
            <ul className="grid grid-cols-2 gap-1.5 text-xs">
              {guide.tools.map((t) => (
                <li key={t.id} className="rounded border border-zinc-200 px-2.5 py-1.5">
                  <span className="font-semibold">{t.name}</span> — <span className="text-zinc-600">{t.notes}</span>
                </li>
              ))}
            </ul>
          </div>
        )}

        {trueSizeItems.length > 0 && (
          <div className="space-y-2 border-zinc-300 border-t pt-4">
            <h2 className="font-bold text-sm uppercase tracking-wider">Fastener gauge — 1:1 actual size (print at 100%)</h2>
            <div className="flex flex-wrap items-end gap-6">
              {trueSizeItems.map((item) => (
                <div key={item.letter} className="space-y-1">
                  <p className="font-semibold text-xs">
                    {item.letter}: {item.name} (×{item.count})
                  </p>
                  <InlineSvg svg={item.trueSizeSvg!} alt={`1:1 ${item.name}`} />
                </div>
              ))}
            </div>
          </div>
        )}
      </section>

      {/* One step per printed page */}
      {guide.steps.map((step) => (
        <section key={step.number} className="break-before-page space-y-4 p-6">
          <div className="flex items-baseline justify-between border-zinc-300 border-b pb-2">
            <h2 className="font-bold text-2xl">
              {step.number}. {step.title}
            </h2>
            <span className="font-mono text-xs text-zinc-500">
              {guide.title} · Step {step.number}/{guide.steps.length}
            </span>
          </div>
          {step.note && <p className="text-sm text-zinc-700">{step.note}</p>}
          <div className="rounded-lg border border-zinc-300 p-2">
            <InlineSvg svg={step.svg} alt={`Step ${step.number}: ${step.title}`} className="block h-auto w-full" />
          </div>
          <div className="flex flex-wrap gap-3">
            {step.items.map((it) => {
              const kit = itemsByLetter.get(it.letter);
              return (
                <div key={it.letter} className="flex items-center gap-3 rounded border border-zinc-300 px-3 py-2 text-xs">
                  <span className="inline-flex size-6 items-center justify-center rounded-full bg-zinc-900 font-bold text-white">{it.letter}</span>
                  <div>
                    <p className="font-semibold">
                      {it.count}× {it.name}
                    </p>
                    {kit?.trueSizeSvg && (
                      <div className="mt-1">
                        <InlineSvg svg={kit.trueSizeSvg} alt={`1:1 ${kit.name}`} />
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      ))}
    </div>
  );
}
