import { FlaskConicalIcon, InfoIcon, PlugIcon, SettingsIcon, SlidersHorizontalIcon, UserRoundIcon } from "lucide-react";
import { type ComponentType, lazy, Suspense, useEffect, useId, useState } from "react";
import { Button } from "@platform/ui/button.tsx";
import { Dialog, DialogClose, DialogContent, DialogTitle } from "@platform/ui/dialog.tsx";
import { Problem } from "@platform/ui/problem.tsx";
import { Segments } from "@platform/ui/segments.tsx";
import { SwitchRow } from "@platform/ui/switch.tsx";
import { tabId, Tabs } from "@platform/ui/tabs.tsx";
import { AGENT_SETTINGS_SECTIONS } from "../../agent/page";
import { brand } from "../../shared/built";
import type { DesktopRuns, DoorAnswer } from "../../shared/door";
import { PrinterPicker } from "../cad/print/Printer";
import { useChime } from "@platform/ui/chime.ts";
import { Connect } from "./Connect";
import { useDoor, useDoorChange } from "./door";
import { Privacy } from "./Privacy";
import { closeSettings, openSettings, openSetup, type SettingsSection, useSettingsOpen } from "./settingsOpen";

/** Static Settings sections across build and end groups. */
const SETTINGS_SECTIONS: readonly SettingsSection[] = [
  ...AGENT_SETTINGS_SECTIONS,
  { id: "labs", label: "Labs", icon: FlaskConicalIcon, group: "end", Section: lazy(() => import("./Labs")) },
  { id: "site", label: `${brand().domain} account`, icon: UserRoundIcon, group: "end", Section: lazy(() => import("../workbench/SiteAccount")), useShown: () => !!brand().domain },
  { id: "about", label: "About", icon: InfoIcon, group: "end", Section: lazy(() => import("./About")) },
];

/**
 * Settings: one dialog, a list of its sections beside the one open (above
 * it on a phone), and one button to it in the app bar, dotted where a
 * section waits on the person. The core's two: General, and MCP
 * (Connect.tsx); the others between and after them, each where its
 * group puts it (`SETTINGS_SECTIONS`): the coding agents and the
 * model key, the agent's tools, Labs (Labs.tsx), the account at the site that
 * publishing takes (SiteAccount.tsx), About. A dialog and not a page, since it is
 * opened from inside the workbench — the model picker, the note of nothing
 * to build with — and closed, leaves the part, the conversation and the
 * message being written as they were. Which section is open is in the
 * page's address (settingsOpen.ts).
 *
 * How the person makes their documents on the desktop app: chosen at the first
 * start, on the Set up screen (Setup.tsx), whose steps are the sections that
 * say so, and changed since in Settings' General. Two switches, kept in the
 * server's home (/api/mcp-door), so every browser has the same: the agent in
 * the app (the conversation beside the document; off, the page is the viewer
 * and the workbench, src/routes/index.tsx) and their own coding agents over
 * MCP (on, the door: written into the tool's own configuration by Connect, or
 * copied for any other). Nothing of it where the server answers no setup
 * (outside the desktop app). And where the desktop app's server may run in more
 * than one place (Windows's, with WSL), where it runs (`RunsOn`): moved, the
 * page comes back on the new server by itself (packages/desktop/launcher.ts).
 */

/** The tools the door connects, by name, as a sentence lists them before "or another": the server's list (@platform/agent/connect.ts). */
const toolNames = (door: DoorAnswer | null | undefined) => (door?.door?.tools ?? []).map((t) => t.name).join(", ");

/** What each switch is, in a sentence under its name. */
const about = (door: DoorAnswer | null | undefined) => ({
  agent: "Describe what you want in the chat beside the part, and a coding agent on this computer builds it.",
  tools: `${toolNames(door) ? `${toolNames(door)} or another` : "A"} coding agent of yours, running outside ${brand().name}, builds here over MCP, and you see the part on this page as it changes.`,
  /** Under the switch in Settings: what off does to external MCP clients, which the Set up screen need not say. */
  pause: "Switching this off stops external agents from reaching MCP; switching it on lets them in again.",
});

/** Where the desktop app's server runs, one of its places to choose: moved there, this server stops and the page comes back on the new one. */
function RunsOn({ runs, act }: { runs: DesktopRuns; act: (body: Record<string, unknown>) => Promise<DoorAnswer> }) {
  const [moving, setMoving] = useState<string | null>(null);
  const label = useId();
  return (
    <section aria-label="Where it runs" className="mt-4">
      <h3 className="font-medium text-dim text-meta">Where it runs</h3>
      <div className="flex items-start gap-3 py-2">
        <div className="min-w-0 flex-1">
          <p id={label} className="font-medium text-body text-foreground">
            Runs on
          </p>
          <p className="text-meta text-muted-foreground">
            {moving ? `Moving to ${runs.places.find((p) => p.id === moving)?.title ?? moving}: this page comes back on it in a moment.` : "Your parts, the engine and your coding agents are those of where it runs; each place keeps its own parts."}
          </p>
        </div>
        <Segments
          aria-labelledby={label}
          segments={runs.places.map((place) => ({ value: place.id, label: place.title }))}
          value={moving ?? runs.on}
          disabled={moving !== null}
          onChange={(on) => {
            setMoving(on);
            void act({ do: "runs", on }).then((done) => done.error && setMoving(null));
          }}
        />
      </div>
    </section>
  );
}

/** A section as Settings lists it now: shown, and whether it waits on the person. */
interface Listed {
  id: string;
  label: string;
  icon: ComponentType<{ className?: string }>;
  Section: ComponentType<{ setup?: boolean }>;
  wants: boolean;
  /** The first of the rest (About), at the list's foot. */
  end?: true;
  /** A step of the Set up screen too. */
  setup?: true;
}

/** Each static section with its hooks called in a fixed order. */
function useStaticSections(): Array<SettingsSection & { shown: boolean; wants: boolean }> {
  return SETTINGS_SECTIONS.map((section) => {
    const shown = section.useShown?.() ?? true;
    const wants = section.useWants?.() ?? false;
    return { ...section, shown, wants: shown && wants };
  });
}

/** The sections shown now, in their order: General, the builders, MCP, the rest; of the Set up screen (`setup`), its steps. */
export function useSections(setup?: "setup"): Listed[] {
  const door = useDoor().data;
  const listed = useStaticSections();
  const of = (group: SettingsSection["group"]) => listed.filter((s) => s.group === group && s.shown);
  const general: Listed[] = door?.setup ? [{ id: "general", label: "General", icon: SlidersHorizontalIcon, Section: General, wants: false, setup: true }] : [];
  const connect: Listed[] = door?.setup || door?.outside ? [{ id: "connect", label: "MCP", icon: PlugIcon, Section: Connect, wants: false, setup: !door?.setup || door.setup.tools ? true : undefined }] : [];
  const end = of("end").map((s, i): Listed => (i === 0 ? { ...s, end: true } : s));
  const all = [...general, ...of("build"), ...connect, ...end];
  return setup ? all.filter((s) => s.setup) : all;
}

/** The app bar's way to Settings, where it has any section, dotted where one needs setup. */
export function SettingsButton() {
  const sections = useSections();
  if (!sections.length) return null;
  const waiting = sections.filter((s) => s.wants);
  const title = waiting.length ? `Settings: ${waiting.map((s) => s.label).join(" and ")} — setup needed` : "Settings";
  return (
    <Button size="icon" variant="ghost" className="relative" onClick={() => openSettings(waiting[0]?.id)} title={title} aria-label={waiting.length ? "Settings (setup needed)" : "Settings"}>
      <SettingsIcon />
      {waiting.length > 0 && <span aria-hidden data-wants className="absolute top-1.5 right-1.5 size-2 rounded-full bg-warning" />}
    </Button>
  );
}

/** Matches Tailwind's md breakpoint (768px) so the Settings tablist reports accurate aria-orientation. */
function useWideSettings(): boolean {
  const [wide, setWide] = useState(() => (typeof window === "undefined" ? true : window.matchMedia("(min-width: 768px)").matches));
  useEffect(() => {
    const mq = window.matchMedia("(min-width: 768px)");
    const update = () => setWide(mq.matches);
    update();
    mq.addEventListener("change", update);
    return () => mq.removeEventListener("change", update);
  }, []);
  return wide;
}

/** Settings: its sections listed, the one open beside them. */
export function SettingsDialog() {
  const { refetch } = useDoor();
  const open = useSettingsOpen();
  const sections = useSections();
  const wide = useWideSettings();
  const panel = `${useId()}-panel`;
  // Opened, it reads the door again, for a tool installed since the page did.
  useEffect(() => {
    if (open !== null) void refetch();
  }, [open !== null, refetch]);
  if (!sections.length) return null;
  const current = sections.find((s) => s.id === open) ?? sections[0];
  const { Section } = current;
  return (
    <Dialog open={open !== null} onOpenChange={(now) => !now && closeSettings()}>
      <DialogContent className="top-[4dvh] flex h-[min(680px,92dvh)] max-w-3xl flex-col p-0 max-md:w-[calc(100%-1rem)]" aria-describedby={undefined}>
        <div className="flex h-12 shrink-0 items-center justify-between border-border border-b pr-3 pl-5">
          <DialogTitle className="font-semibold text-doc text-foreground">Settings</DialogTitle>
          <DialogClose className="static" />
        </div>
        <div className="flex min-h-0 flex-1 max-md:flex-col">
          <Tabs
            label="Sections"
            look="list"
            orientation={wide ? "vertical" : "horizontal"}
            panel={panel}
            className="shrink-0 items-stretch gap-0.5 border-border p-2 max-md:overflow-x-auto max-md:border-b md:w-56 md:flex-col md:border-r"
            value={current.id}
            onChange={openSettings}
            items={sections.map((s) => ({
              id: s.id,
              className: s.end ? "md:mt-auto" : undefined,
              label: (
                <>
                  <s.icon className="size-4 shrink-0" />
                  <span className="min-w-0 flex-1">{s.label}</span>
                  {s.wants && (
                    <span className="size-2 shrink-0 rounded-full bg-warning" title="Setup needed">
                      <span className="sr-only">, setup needed</span>
                    </span>
                  )}
                </>
              ),
            }))}
          />
          <div id={panel} role="tabpanel" aria-labelledby={tabId(panel, current.id)} key={current.id} className="min-h-0 min-w-0 flex-1 overflow-y-auto px-5 pt-4 pb-6" data-section={current.id}>
            <h2 className="font-semibold text-body text-foreground">{current.label}</h2>
            <Suspense fallback={<p className="mt-3 text-meta text-muted-foreground">Loading…</p>}>
              <Section />
            </Suspense>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** This browser's sound and notice when a long job ends elsewhere (@platform/ui/chime.ts), and a way to let the system's notices in, which a browser asks of a click alone. */
function LongJobs() {
  const chime = useChime();
  return (
    <section aria-label="When a long job ends" className="mt-4">
      <h3 className="font-medium text-dim text-meta">When a long job ends</h3>
      <SwitchRow label="Play a sound and show a notification" hint="When an agent's turn or a build that took over half a minute ends while you are in another window or tab. Quick replies stay quiet. For this browser." on={chime.on} onChange={chime.set} />
      {chime.on && chime.notices === "default" && (
        <Button size="sm" variant="outline" onClick={chime.allow}>
          Let this browser show notices
        </Button>
      )}
      {chime.on && chime.notices === "denied" && <p className="text-meta text-muted-foreground">This browser blocks the page's notices: the sound alone plays.</p>}
    </section>
  );
}

/** General: how parts are made, what the app sends of its use, and where the desktop server runs; in Settings, also long-job alerts, printer, and re-running setup. */
function General({ setup: first }: { setup?: boolean }) {
  const door = useDoor().data;
  const change = useDoorChange();
  const [error, setError] = useState<string | null>(null);
  const setup = door?.setup;
  if (!setup) return null;
  const hints = about(door);
  const act = async (body: Record<string, unknown>) => {
    setError(null);
    const done = await change(body);
    setError(done.error ?? done.left ?? null);
    return done;
  };
  const runs = door.runs && <RunsOn runs={door.runs} act={act} />;
  return (
    <>
      <section aria-label="How you make parts" className="mt-3">
        <h3 className="font-medium text-dim text-meta">How you make parts</h3>
        <SwitchRow label="The agent in the app" hint={hints.agent} on={setup.agent} onChange={(agent) => void act({ do: "setup", agent })} />
        <SwitchRow label="My own coding agents over MCP" hint={first ? hints.tools : `${hints.tools} ${hints.pause}`} on={setup.tools} onChange={(tools) => void act({ do: "setup", tools })} />
        {!setup.agent && !setup.tools && <p className="text-meta text-warning">With both off, the page shows your parts and their controls, and nothing builds them in words.</p>}
      </section>
      <Privacy door={door} act={act} />
      {runs}
      {!first && <LongJobs />}
      {!first && (
        <section aria-label="Your printer" className="mt-4">
          <h3 className="font-medium text-dim text-meta">Your printer</h3>
          <p className="py-2 text-meta text-muted-foreground">Every part's plates are laid out and sliced for it. The Print tab asks for it the first time it opens.</p>
          <PrinterPicker />
        </section>
      )}
      {error && <Problem>{error}</Problem>}
      {!first && (
        <div className="mt-4 flex items-center gap-3 border-border border-t pt-3">
          <p className="min-w-0 flex-1 text-meta text-muted-foreground">Run the setup wizard again.</p>
          <Button size="sm" variant="outline" className="shrink-0" onClick={() => (closeSettings(), openSetup())}>
            Set up again
          </Button>
        </div>
      )}
    </>
  );
}
