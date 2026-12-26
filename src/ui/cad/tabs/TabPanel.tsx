import { Component, type ReactNode, Suspense } from "react";
import { Button } from "@platform/ui/button.tsx";
import { Spinner } from "@platform/ui/spinner.tsx";
import { cn } from "@platform/ui/utils.ts";

/** What stands beside the stage while a tab other than the editor is open: docked at its right, or under it on a phone. */
export function TabPanel({ label, phone, children, className }: { label: string; phone: boolean; children: ReactNode; className?: string }) {
  return (
    <aside aria-label={label} className={cn("flex min-h-0 flex-col overflow-y-auto bg-surface text-body text-foreground", phone ? "max-h-[45%] w-full border-border border-t" : "h-full w-[320px] shrink-0 border-border border-l", className)}>
      {children}
    </aside>
  );
}

/** What a tab draws, while its code loads and where it breaks: the editor under it, and the conversation, go on. */
export class TabFrame extends Component<{ label: string; phone: boolean; children: ReactNode }, { error?: unknown }> {
  override state: { error?: unknown } = {};
  static getDerivedStateFromError(error: unknown) {
    return { error };
  }
  override render() {
    const { label, phone, children } = this.props;
    const { error } = this.state;
    if (error === undefined) return <Suspense fallback={<TabPanel label={label} phone={phone}><Spinner className="m-auto" /></TabPanel>}>{children}</Suspense>;
    return (
      <TabPanel label={label} phone={phone}>
        <div role="alert" className="m-auto grid max-w-[260px] justify-items-center gap-3 p-6 text-center text-muted-foreground">
          <p>This tab could not be shown: {error instanceof Error ? error.message : String(error)}</p>
          <Button variant="outline" onClick={() => window.location.reload()}>
            Load the page again
          </Button>
        </div>
      </TabPanel>
    );
  }
}

/** What every tab over the stage is handed. Each draws what goes beside the stage (`TabPanel`), and puts its scene in the part's place (`useShowOnStage`). */
export interface StageTabProps {
  sessionId: string;
  /** The build on screen (BuildReport.build): what the tab shows is of it. */
  build: string;
  phone: boolean;
  /** What the person has ticked off (print/assembly/types.ts and print/steps.ts have the keys), as of the document's `rev`th write. */
  ticked?: string[];
  rev: number;
  /** Ask the agent for a change, from the tab's Change button. */
  ask: (words: string) => void;
  /** Ask it one of the requests the server words for the document, by its name (rail.ts Ask): "shop". */
  request: (name: string) => void;
  /** No conversation takes what is asked: it is copied, for an agent of the person's own. */
  own: boolean;
  /** Leave the tab for the Print tab beside the editor. */
  showPrint: () => void;
}
