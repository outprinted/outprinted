import { type LucideIcon, MousePointer2Icon, PencilIcon, RulerIcon } from "lucide-react";
import { Button } from "@platform/ui/button.tsx";
import { ChangeButton, Dock } from "./tabs/Dock";
import type { ViewMode } from "./Viewport";
import { Divide } from "./ViewportToolbar";

const TOOLS: ReadonlyArray<{ id: ViewMode; label: string; icon: LucideIcon; title: string }> = [
  { id: "select", label: "Select", icon: MousePointer2Icon, title: "Select faces to point the model at them. Shift-click adds a face." },
  { id: "measure", label: "Measure", icon: RulerIcon, title: "Click an edge for its length or diameter, two edges for angle and gap, two points for their distance; on a part built exact, a round face for its diameter or radius. Esc clears." },
  { id: "draw", label: "Draw", icon: PencilIcon, title: "Draw in 3D — on the part or on a blank canvas: ink and labels that stay where you put them as the view turns, kept with the document for you and the model to see until you erase them. Right-drag orbits; on a touch screen, two fingers. Esc finishes." },
];

/** The editor's dock, where every tab has its own: what a click on the part does, and Change, which goes with what is picked and drawn. */
export function EditorDock({ mode, onMode, off, ask }: { mode: ViewMode; onMode: (mode: ViewMode) => void; /** The tools that have nothing to work on. */ off: (mode: ViewMode) => boolean; /** Asks the agent for a change to the part; none before there is one. */ ask?: (words: string) => void }) {
  return (
    <Dock className="flex-row items-center gap-0.5 p-1">
      <div className="flex items-center gap-0.5" role="radiogroup" aria-label="What a click does">
        {TOOLS.map((t) => {
          const on = mode === t.id && !off(t.id);
          return (
            <Button key={t.id} size="sm" variant={on ? "active" : "ghost"} role="radio" aria-checked={on} title={t.title} onClick={() => onMode(t.id)} disabled={off(t.id)} className="pointer-coarse:min-w-control">
              <t.icon />
              {/* The one in use says its name, the others on hover: the dock stays small over the part. */}
              <span className={on ? undefined : "sr-only"}>{t.label}</span>
            </Button>
          );
        })}
      </div>
      {ask && (
        <>
          <Divide />
          <ChangeButton about="" ask={ask} placeholder="What should change on the part?" />
        </>
      )}
    </Dock>
  );
}
