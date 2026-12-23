import { RotateCcwIcon } from "lucide-react";
import { useEffect, useRef } from "react";
import { Segments } from "@platform/ui/segments.tsx";
import { cn } from "@platform/ui/utils.ts";
import type { PrintPlan } from "../../../cad/print/file";
import { PROCESS_TABS } from "../../../cad/print/options";
import { presetSaid } from "../../../cad/print/shared";
import { type PrintJob, usePresets, usePrintSettings } from "./job";
import { Part, RESET, SELECT } from "./Part";
import { SettingList } from "./SettingList";
import { choose, useChosen } from "./shown";

/**
 * How the print is printed: the process preset it starts from, and every
 * setting of it that may be changed, of the whole print or of one piece.
 */
export function Process({ job, plan }: { job: PrintJob; plan: PrintPlan }) {
  const { sessionId, choices, change } = job;
  const chosen = useChosen(sessionId);
  const piece = plan.pieces.find((p) => p.key === chosen.piece) ?? plan.pieces[0];
  const of = chosen.scope === "piece" ? piece : undefined;
  const presets = usePresets();
  const { preset: name, under, now } = usePrintSettings(job, plan);

  // A piece's settings asked for, from its row or the stage's side of the tab: shown, wherever the panel was scrolled to.
  const head = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (of) head.current?.scrollIntoView({ block: "start", behavior: "smooth" });
  }, [of?.key]);

  return (
    <div ref={head}>
      <Part
        title="Process"
        testid="print-process"
        aside={
          plan.pieces.length > 1 && (
            <Segments
              aria-label="Settings of"
              segments={[
                { value: "print", label: "Whole print" },
                { value: "piece", label: "One piece" },
              ]}
              value={of ? "piece" : "print"}
              onChange={(scope) => choose(sessionId, { scope, ...(scope === "piece" && piece ? { piece: piece.key } : {}) })}
            />
          )
        }
      >
        {of ? (
          <select aria-label="The piece set" value={of.key} onChange={(e) => choose(sessionId, { piece: e.target.value })} className={SELECT}>
            {plan.pieces.map((p) => (
              <option key={p.key} value={p.key}>
                {p.name}
              </option>
            ))}
          </select>
        ) : (
          name && (
            <div className="flex items-center gap-1">
              <select aria-label="Process preset" data-testid="print-preset" value={name} onChange={(e) => change({ process: e.target.value })} className={cn(SELECT, choices.process && "border-primary/60")}>
                {!presets?.processes.some((p) => p.name === name) && <option value={name}>{presetSaid(name)}</option>}
                {presets?.processes.map((p) => (
                  <option key={p.name} value={p.name}>
                    {presetSaid(p.name)}
                  </option>
                ))}
              </select>
              {choices.process && (
                <button type="button" onClick={() => change({ process: null })} title="Back to the preset the print starts from by itself" aria-label="Reset the process preset" className={RESET}>
                  <RotateCcwIcon className="size-3.5" />
                </button>
              )}
            </div>
          )
        )}
        {!of && plan.settings && (
          <p className="mt-1.5 text-dim text-meta">
            {`Starts from ${plan.settings.path}, made for the ${plan.settings.printer} on ${plan.settings.process}${plan.settings.changed.length ? `, with what its maker changed: ${plan.settings.changed.join(", ")}` : ""}.`}
            {plan.settings.notes.map((n) => ` ${n[0]!.toUpperCase()}${n.slice(1)}.`).join("")}
          </p>
        )}
      </Part>

      {of ? (
        <SettingList
          job={job}
          tabs={PROCESS_TABS}
          scope="piece"
          whose={of.name}
          own={choices.pieces?.[of.key]?.changed ?? {}}
          asked={of.asked}
          under={(key) => of.asked[key] ?? now(key)}
          onChange={(changed) => change({ pieces: { [of.key]: { changed } } })}
        />
      ) : (
        <SettingList job={job} tabs={PROCESS_TABS} scope="print" whose="the whole print" own={choices.changed ?? {}} asked={plan.asked} under={under} onChange={(changed) => change({ changed })} />
      )}
    </div>
  );
}
