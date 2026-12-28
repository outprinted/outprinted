import { Loader2Icon, PointerIcon } from "lucide-react";
import { Button } from "@platform/ui/button.tsx";
import type { CompiledPhysicsScene } from "../../../cad/physics/types";

interface Props {
  scene: Pick<CompiledPhysicsScene, "declared" | "trials">;
  /** The scene is still being made ready to play. */
  loading: boolean;
  /** The agent is at what was asked here. */
  settingUp: boolean;
  /** Why the agent cannot be asked now, where it cannot. */
  refusal?: string;
  /** No conversation takes what is asked: it is copied for the person's own agent. */
  own?: boolean;
  onSetUp: () => void;
}

/** Over the actions of a part that has none of its own: that they are guesses, and the button that asks for real ones. */
export function SetupCallout({ scene, loading, settingUp, refusal, own, onSetUp }: Props) {
  const busy = settingUp ? "Setting up Try it…" : loading ? "Preparing Try it…" : undefined;
  // Said under the button and not in its title: a button that is off takes no pointer, so its title never shows.
  const note = settingUp ? "The agent is working out how this part is used. Its actions show here when it is done." : loading ? undefined : (refusal ?? (own ? "Copies the request, for your own agent." : undefined));
  return (
    <div data-testid="physics-setup-callout" className="flex flex-col gap-2 rounded-lg border border-primary/25 bg-primary/8 p-3">
      <div className="flex items-center gap-2 font-medium text-foreground">
        <PointerIcon className="size-4 shrink-0 text-primary" />
        {scene.declared ? "No custom actions yet" : "Not set up for Try it yet"}
      </div>
      <p className="text-muted-foreground">
        {scene.trials.length === 0
          ? "No actions are declared yet. Set up Try it to test how this part actually works in use."
          : scene.declared
            ? "These actions were worked out automatically. Set up Try it to test how this part actually works in use."
            : "These actions were guessed from the part's shape, without its joints or how it moves in use."}
      </p>
      <Button size="sm" className="w-fit" disabled={!!busy || !!refusal} onClick={onSetUp}>
        {busy && <Loader2Icon className="animate-spin" />}
        {busy ?? "Set up Try it for this part"}
      </Button>
      {note && (
        <p role="status" className="text-meta text-muted-foreground">
          {note}
        </p>
      )}
    </div>
  );
}
