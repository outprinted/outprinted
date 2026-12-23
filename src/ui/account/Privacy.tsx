import { ChartColumnIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { countsSaid } from "@platform/shared/telemetry.ts";
import { SwitchRow } from "@platform/ui/switch.tsx";
import { Toast } from "@platform/ui/toast.tsx";
import { brand } from "../../shared/built";
import type { DoorAnswer } from "../../shared/door";
import { useDoor, useDoorChange } from "./door";

/**
 * What the desktop app sends to the people who build it, on a build that
 * does: usage counts, on unless turned off, and crash reports, off unless
 * turned on. Settings' General has a switch for each, which the Set up
 * screen shows on its first step; whoever was past that screen before there
 * were counts is told of them once (`CountsNotice`).
 */
export function Privacy({ door: { telemetry, reports }, act }: { door: DoorAnswer; act: (body: Record<string, unknown>) => Promise<unknown> }) {
  if (!telemetry && reports === undefined) return null;
  const { name, domain } = brand();
  const privacyUrl = domain ? `https://${domain}/privacy` : undefined;
  return (
    <section aria-label="Privacy" className="mt-4">
      <div className="flex items-baseline justify-between gap-2">
        <h3 className="font-medium text-dim text-meta">Privacy</h3>
        {privacyUrl && (
          <a href={privacyUrl} target="_blank" rel="noreferrer" className="text-meta text-primary hover:underline">
            Privacy policy
          </a>
        )}
      </div>
      {telemetry && (
        <SwitchRow
          label="Share anonymous usage counts"
          hint={telemetry.held ? `Off, as ${telemetry.held} is set where ${name} was started.` : `${countsSaid(name)} Turning this off also deletes what was sent.`}
          on={telemetry.on}
          disabled={!!telemetry.held}
          onChange={(on) => void act({ do: "telemetry", on })}
        />
      )}
      {/* What the desktop app sends in a crash report: @platform/desktop/reports.ts. */}
      {reports !== undefined && (
        <SwitchRow
          label="Send anonymous crash reports"
          hint={`When ${name} does not start or the CAD engine crashes, it sends what went wrong with the app's version and your system: never your parts, and your home folder written as ~.`}
          on={reports}
          onChange={(on) => void act({ do: "reports", on })}
        />
      )}
    </section>
  );
}

/** That the app counts, said once and before it does, with the way to turn it off. */
export function CountsNotice() {
  const door = useDoor().data;
  const change = useDoorChange();
  const [shown, setShown] = useState(false);
  const [error, setError] = useState<string>();
  const due = !!door?.setup?.asked && !!door.telemetry?.on && !door.telemetry.told;
  useEffect(() => {
    if (!due) return;
    setShown(true);
    void change({ do: "telemetry", told: true });
    // As it comes due, not again as the page draws.
  }, [due]);
  if (!shown) return null;
  const turnOff = async () => {
    const done = await change({ do: "telemetry", on: false });
    setError(done.error);
    if (!done.error) setShown(false);
  };
  const { name, domain } = brand();
  const privacyUrl = domain ? `https://${domain}/privacy` : undefined;
  return (
    <Toast icon={<ChartColumnIcon className="mt-0.5 size-4 shrink-0 text-primary" />} onClose={() => setShown(false)}>
      {countsSaid(name)}{" "}
      {privacyUrl && (
        <>
          <a href={privacyUrl} target="_blank" rel="noreferrer" className="text-primary hover:underline">
            Privacy policy
          </a>
          {" · "}
        </>
      )}
      <button type="button" onClick={() => void turnOff()} className="cursor-pointer text-primary hover:underline">
        Turn it off
      </button>
      {error && <span className="text-destructive"> {error}</span>}
    </Toast>
  );
}
