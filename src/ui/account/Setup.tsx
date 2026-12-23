import { CheckIcon } from "lucide-react";
import { Suspense, useId, useRef, useState } from "react";
import { Button } from "@platform/ui/button.tsx";
import { Dialog, DialogContent, DialogTitle } from "@platform/ui/dialog.tsx";
import { tabId, Tabs } from "@platform/ui/tabs.tsx";
import { cn } from "@platform/ui/utils.ts";
import { brand } from "../../shared/built";
import { Brand } from "@platform/ui/brand.tsx";
import { useDoor, useDoorChange } from "./door";
import { Problem } from "@platform/ui/problem.tsx";
import { useSections } from "./Settings";
import { closeSetup, useSetupAgain } from "./settingsOpen";

/**
 * The Set up screen: what the desktop app's first start opens on, over the
 * whole page, until the person starts or skips it. Its steps are the
 * sections of Settings that say they are one (`SettingsSection.setup`), in Settings' order, each drawn by its own
 * component told it is a step (`setup`): where the server runs and how
 * parts are made (General), each coding agent's install/sign-in status
 * (Coding agents), and a switch for each coding agent found on this computer
 * that connects it (MCP).
 * Nothing in it is required: every step can be left as it is, Skip setup
 * ends it from any step, and what it set is Settings' to change since,
 * where General opens it again (`openSetup`).
 *
 * Whether it is done is the server's (src/store/setup.ts `asked`, kept
 * beside the library), so every browser of the person's agrees and a
 * library moved to another place (Windows or WSL) is set up there anew;
 * Start and Skip setup both say it is. Where the server answers no setup
 * (outside the desktop app) there is none.
 */
export function SetupScreen() {
  const door = useDoor().data;
  const change = useDoorChange();
  const again = useSetupAgain();
  const steps = useSections("setup");
  const [at, setStep] = useState("");
  /** The step the screen was last on, by its place, for when the one open goes from the list: the one now in its place. */
  const place = useRef(0);
  const setAt = (i: number) => setStep(steps[i]?.id ?? "");
  const [ending, setEnding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const id = useId();
  const panel = `${id}-step`;
  const first = !!door?.setup && !door.setup.asked;
  if (!(first || (again && door?.setup)) || !steps.length) return null;
  const found = steps.findIndex((s) => s.id === at);
  const n = found >= 0 ? found : Math.min(place.current, steps.length - 1);
  place.current = n;
  const step = steps[n];
  const last = n === steps.length - 1;
  const end = async () => {
    setEnding(true);
    setError(null);
    // The screen's first step says what the app counts: said before the screen ends, or the page would say it again.
    if (door?.telemetry && !door.telemetry.told) await change({ do: "telemetry", told: true });
    const done: { error?: string } = first ? await change({ do: "setup", asked: true }) : {};
    setEnding(false);
    if (done.error) return setError(done.error);
    closeSetup();
    setAt(0);
  };
  /** Back and Next: the step's tab takes the focus, as the arrow keys give it. */
  const go = (i: number) => {
    setAt(i);
    document.getElementById(tabId(panel, steps[i].id))?.focus();
  };
  const { Section } = step;
  return (
    <Dialog open>
      <DialogContent
        className="top-0 left-0 flex h-dvh w-full max-w-none translate-x-0 flex-col rounded-none border-0 bg-background shadow-none outline-none"
        aria-describedby={`${id}-about`}
        // The screen itself has the focus as it opens, not its first step's tab, whose ring would look chosen: Tab goes on from there.
        onOpenAutoFocus={(e) => (e.preventDefault(), (e.currentTarget as HTMLElement).focus())}
        onEscapeKeyDown={(e) => {
          e.preventDefault();
          if (!first) void end();
        }}
        onPointerDownOutside={(e) => e.preventDefault()}
        onInteractOutside={(e) => e.preventDefault()}
      >
        <div className="window-strip" aria-hidden />
        <div className="min-h-0 flex-1 overflow-y-auto">
          <div className="mx-auto w-full max-w-3xl px-5 pt-[max(20px,env(safe-area-inset-top))] pb-6">
            <div className="flex items-center gap-2">
              <Brand />
            </div>
            <DialogTitle className="mt-6 font-semibold text-foreground text-title">Set up {brand().name}</DialogTitle>
            <p id={`${id}-about`} className="mt-1 text-body text-muted-foreground">
              What builds your parts, and what connects to them. Every step can be skipped, and changed later in Settings.
            </p>
            <Tabs
              label="Steps"
              look="list"
              panel={panel}
              className="mt-5 flex-wrap"
              value={step.id}
              onChange={setStep}
              items={steps.map((s, i) => ({
                id: s.id,
                label: (
                  <>
                    <span aria-hidden className={cn("inline-flex size-5 items-center justify-center rounded-full border text-meta", i < n ? "border-primary bg-primary text-primary-foreground" : i === n ? "border-primary text-primary" : "border-border-strong")}>
                      {i < n ? <CheckIcon className="size-3" /> : i + 1}
                    </span>
                    {s.label}
                  </>
                ),
              }))}
            />
            <div id={panel} role="tabpanel" aria-labelledby={tabId(panel, step.id)} key={step.id} className="mt-3 rounded-xl border border-border bg-surface-2 px-5 pt-4 pb-5" data-step={step.id}>
              <h2 className="font-semibold text-body text-foreground">{step.label}</h2>
              <Suspense fallback={<p className="mt-3 text-meta text-muted-foreground">Loading…</p>}>
                <Section setup />
              </Suspense>
            </div>
            {error && <Problem>{error}</Problem>}
          </div>
        </div>
        <div className="shrink-0 border-border border-t">
          <div className="mx-auto flex w-full max-w-3xl items-center gap-2 px-5 pt-3 pb-[max(12px,env(safe-area-inset-bottom))]">
            <Button variant="ghost" disabled={ending} onClick={() => void end()}>
              {first ? "Skip setup" : "Close"}
            </Button>
            <span className="flex-1" />
            {n > 0 && (
              <Button variant="outline" onClick={() => go(n - 1)}>
                Back
              </Button>
            )}
            {last ? (
              <Button disabled={ending} onClick={() => void end()}>
                Start
              </Button>
            ) : (
              <Button onClick={() => go(n + 1)}>Next</Button>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
