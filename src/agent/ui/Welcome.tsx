import { BoxesIcon, FolderOpenIcon, SparklesIcon } from "lucide-react";
import { Button } from "@platform/ui/button.tsx";
import type { Example } from "../../shared/examples";
import type { DocumentView } from "../../shared/types";
import { CAD_PAGE_WORDS } from "../../ui/cad/words";
import { PartOfSaid } from "../../ui/workbench/Parts";

const { welcome, suggestions } = CAD_PAGE_WORDS.conversation;

/**
 * The conversation before anything is said: what the app does, examples to
 * open without a model, and a few requests to try (words.ts). Documents to
 * pick up again are in the app bar's switcher, not here. A project's says
 * what its lead does instead, and a part of one what it is in its project and
 * the ways it gets made: an example opens a document outside the project.
 */
export function Welcome({ newcomer, project, partOf, onSuggestion, examples, onOpenExample }: { newcomer: boolean; project: boolean; partOf?: DocumentView["partOf"]; onSuggestion: (text: string) => void; examples: Example[]; onOpenExample: (id: string) => void }) {
  if (project)
    return (
      <div className="flex size-full flex-col items-stretch justify-start gap-1.5 p-0 py-1 text-left">
        <h2 className="flex items-start gap-2 font-semibold text-foreground text-title">
          <FolderOpenIcon className="h-[1lh] w-4 shrink-0 text-primary" />
          Describe the project, and its lead plans the parts
        </h2>
        <p className="text-body text-muted-foreground">Say what you are making, with photos and links. The lead writes the plan in PROJECT.md, makes each part, gives it to its own agent, and fits what they build together here.</p>
      </div>
    );
  if (partOf)
    return (
      <div className="flex size-full flex-col items-stretch justify-start gap-1.5 p-0 py-1 text-left">
        <h2 className="flex items-start gap-2 font-semibold text-foreground text-title">
          <BoxesIcon className="h-[1lh] w-4 shrink-0 text-primary" />
          Describe this part, and it gets built
        </h2>
        <p className="text-body text-muted-foreground">
          This is <PartOfSaid partOf={partOf} />. Describe it here with photos and sizes, drop a STEP or STL here to import a model of it, or let the project's lead brief it.
        </p>
      </div>
    );
  return (
    // The empty state reads from the top and fills the width, rather than AI Elements' centered placard.
    <div className="flex size-full flex-col items-stretch justify-start gap-5 p-0 py-1 text-left">
      <div className="space-y-1.5">
        <h2 className="flex items-center gap-2 font-semibold text-foreground text-title">
          <SparklesIcon className="size-4 text-primary" />
          Describe a part, and it gets built
        </h2>
        {/* Said to someone new. */}
        {newcomer && <p className="text-body text-muted-foreground">{welcome}</p>}
      </div>
      {examples.length > 0 && (
        <section className="space-y-2">
          <h3 className="flex items-center gap-2 font-medium text-body text-foreground">
            <BoxesIcon className="size-4 text-muted-foreground" />
            Or start from an example — no model needed
          </h3>
          <div className="grid grid-cols-2 gap-2">
            {examples.map((e) => (
              <button key={e.id} type="button" onClick={() => onOpenExample(e.id)} className="group overflow-hidden rounded-lg border border-border bg-surface-2 text-left transition-colors hover:border-border-strong" title={e.description}>
                {e.thumbnail ? <img src={e.thumbnail} alt="" className="aspect-[3/2] w-full bg-[var(--viewport)] object-cover" /> : <span className="block aspect-[3/2] w-full bg-[var(--viewport)]" />}
                <span className="block px-2.5 py-2 font-medium text-body text-foreground">{e.title}</span>
              </button>
            ))}
          </div>
        </section>
      )}
      {suggestions.length > 0 && (
        <section className="space-y-1.5">
          <h3 className="font-medium text-body text-foreground">Try asking for</h3>
          <div className="flex flex-col gap-1.5">
            {suggestions.map((text) => (
              <Button
                className="h-auto w-full cursor-pointer justify-start whitespace-normal rounded-lg bg-surface-2 px-3 py-2 text-left font-normal text-body text-muted-foreground leading-snug hover:bg-surface-2 hover:text-foreground"
                key={text}
                onClick={() => onSuggestion(text)}
                size="sm"
                type="button"
                variant="outline"
              >
                {text}
              </Button>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
