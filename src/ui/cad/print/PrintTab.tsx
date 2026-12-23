import { useQuery } from "@tanstack/react-query";
import { Segments } from "@platform/ui/segments.tsx";
import { printsInColors } from "../../../cad/print/shared";
import type { TabProps } from "../../workbench/rail";
import { Bom } from "./Bom";
import { billQuery, usePrintJob } from "./job";
import { type PrintView, showPrintView, usePrintView } from "./shown";
import { SliceView } from "./SliceView";
import { StepsView } from "./StepsView";

/**
 * The Print tab, one view at a time: Slice, where the print is laid out, set
 * and sliced a plate at a time (SliceView.tsx); Parts, what it takes
 * (Bom.tsx); and Steps, what is done to print it, put it together and test
 * it (StepsView.tsx). The print itself is held here (job.ts), so one that
 * slices as it changes does in every view.
 */
const VIEWS: ReadonlyArray<{ value: PrintView; label: string }> = [
  { value: "slice", label: "Slice" },
  { value: "parts", label: "Parts" },
  { value: "steps", label: "Steps" },
];

export function PrintTab(props: TabProps) {
  const { sessionId, view, build, edits, ask, asks } = props;
  const shown = usePrintView();
  const job = usePrintJob(sessionId, build, view);
  const bill = useQuery(billQuery(sessionId, build)).data?.bill;
  const onAms = asks && view && printsInColors(view.report) ? () => ask({ request: "ams" }) : undefined;
  // What each color the panel sets is called, for the filaments: "#1a1a1a" → "Label".
  const colorNames = Object.fromEntries(edits.shown.params.flatMap((p) => (p.color && p.value.kind === "string" && /^#[0-9a-f]{6}$/i.test(p.value.value) ? [[p.value.value.toLowerCase(), p.heading]] : [])));
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="print">
      <div className="shrink-0 border-border border-b px-3 py-2">
        <Segments aria-label="The Print tab shows" segments={VIEWS} value={shown} onChange={showPrintView} className="*:flex-1" />
      </div>
      {shown === "slice" ? <SliceView {...props} job={job} bill={bill} colorNames={colorNames} onAms={onAms} /> : shown === "parts" ? <Bom {...props} job={job} /> : <StepsView {...props} job={job} />}
    </div>
  );
}
