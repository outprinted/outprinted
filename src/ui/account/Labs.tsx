import { useState } from "react";
import { Problem } from "@platform/ui/problem.tsx";
import { SwitchRow } from "@platform/ui/switch.tsx";
import { useDoor, useDoorChange } from "./door";

/** Settings' Labs section (`?settings=labs`): opts in to beta simulation and FEA features with one click. */
export default function LabsSection() {
  const door = useDoor().data;
  const change = useDoorChange();
  const [error, setError] = useState<string | null>(null);
  const on = door?.labs === true;

  const toggle = async (next: boolean) => {
    setError(null);
    const done = await change({ do: "labs", on: next });
    setError(done.error ?? null);
  };

  return (
    <section aria-label="Beta features" className="mt-3">
      <p className="text-meta text-muted-foreground">Early features still in beta. They are off by default and may change.</p>
      <div className="mt-2">
        <SwitchRow
          label="Simulations & FEA"
          hint="Enables Try it rigid-body physics simulation and Stress test structural FEA in the viewport, along with their agent checks."
          on={on}
          onChange={(next) => void toggle(next)}
        />
      </div>
      {error && <Problem>{error}</Problem>}
    </section>
  );
}
