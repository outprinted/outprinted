import { FocusIcon } from "lucide-react";
import { Button } from "@platform/ui/button.tsx";
import { ChangeButton, Dock } from "../tabs/Dock";

/** The way back to facing the cut, there once the view is turned off it, and the tab's Change. */
export function StudyDock({ about, ask, turned, onFace }: { about: string; ask: (words: string) => void; turned: boolean; onFace: () => void }) {
  return (
    <Dock className="flex-row items-center gap-1 p-1.5">
      {turned && (
        <Button size="sm" variant="ghost" onClick={onFace} title="Turn back to look straight at the cut">
          <FocusIcon />
          Face the cut
        </Button>
      )}
      <ChangeButton about={about} ask={ask} />
    </Dock>
  );
}
