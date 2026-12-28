import type { CadView } from "../../cad/shared";
import { useLabs } from "../../ui/account/door";
import { studyIdeas } from "../../ui/cad/tabs/suggest";
import type { Ask } from "../../ui/workbench/rail";

/** Lowercase a leading prose word while preserving acronyms/model codes like X2HR, FPV, or USB-C. */
const lowerLead = (s: string) => (/^[A-Z][A-Z0-9]/.test(s) ? s : `${s.charAt(0).toLowerCase()}${s.slice(1)}`);

/** What to do with a part that is built, over the message box while nothing runs: open one of its tabs, or ask the agent. */
export function NextUp({ view, asks, open, ask }: { view: CadView; /** A model can be asked. */ asks: boolean; open: (tab: string) => void; ask: (a: Ask) => void }) {
  const labs = useLabs();
  const study = view.studies?.at(-1);
  const idea = studyIdeas(view)[0];
  const says = (words: string) => () => ask({ words, send: true });
  const chips: Array<{ label: string; title: string; run: () => void; asks?: true }> = [
    ...(labs ? [{ label: "Try it", title: "Drop it, push it, work it: the part in use, on the stage", run: () => open("try") }] : []),
    { label: "See how it goes together", title: "Each step of making it, played on the stage", run: () => open("build") },
    ...(study ? [{ label: `See ${lowerLead(study.name)}`, title: "What the part does as one thing about it changes", run: () => open(`study:${study.id}`) }] : []),
    ...(!study && idea ? [{ label: `Study ${lowerLead(idea.label)}`, title: idea.why, run: () => ask({ request: "study", text: idea.about }), asks: true as const }] : []),
    { label: "Explain this design", title: "Ask why it is made the way it is", run: says("Explain this design: what each piece does, why it is shaped as it is, and which sizes matter most."), asks: true },
    { label: "More ideas", title: "Ask what else it could be", run: says("What would make this better, or take it further? Give me a few ideas, a line each, and wait for me to pick one."), asks: true },
  ];
  return (
    <section aria-label="What next" className="-mx-3 flex gap-1.5 overflow-x-auto px-3 [scrollbar-width:none] sm:flex-wrap">
      {chips
        .filter((c) => asks || !c.asks)
        .map((c) => (
          <button key={c.label} type="button" title={c.title} onClick={c.run} className="h-7 shrink-0 cursor-pointer whitespace-nowrap rounded-full border border-border bg-surface-2 px-3 text-meta text-muted-foreground outline-none transition-colors hover:border-border-strong hover:bg-surface-3 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:h-control">
            {c.label}
          </button>
        ))}
    </section>
  );
}
