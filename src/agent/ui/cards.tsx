import type { ReactNode } from "react";
import type { PrintJobDraft } from "../../shared/printJob";
import type { Filed } from "@platform/shared/report.ts";
import { ReportCard } from "@platform/chat/ReportCard.tsx";
import { brand } from "../../shared/built";
import { measureCard } from "../../ui/cad/workbench";
import { KitCard } from "../../ui/workbench/Kits";
import { type ChatMessage as HarnessMessage, getToolName, isToolUIPart } from "@platform/agent/protocol.ts";
import { PrintSendCard } from "../../ui/cad/print/PrintSendCard";
import { ToolCard } from "./ToolCard";

/** App-specific `data-*` stream parts emitted by `look.ts`. */
type AppData = {
  build: { label: string; report: Record<string, unknown> };
};

export type ChatMessage = HarnessMessage<AppData>;

/**
 * What the app draws itself in a turn: the build after a step, as a card of
 * its own; a command's own card, as CAD draws one
 * (src/ui/cad/workbench.tsx `measureCard`: a measuring
 * sheet that was opened, which a look at its answers so far is not); a kit
 * the model put in, or offered for the person to install from Kits
 * (src/ui/workbench/Kits.tsx `KitCard`); and a report sent to the people
 * who build the app. Undefined for anything else, which the transcript draws.
 */
export function part(p: ChatMessage["parts"][number]): ReactNode | undefined {
  if (p.type === "data-build") return <ToolCard input={{ label: p.data.label }} live={false} name="build_project" output={p.data.report} state="output-available" />;
  if (!isToolUIPart(p) || p.state !== "output-available") return undefined;
  const output = p.output as { text?: string; waits?: boolean } | undefined;
  const name = getToolName(p);
  const drawn = name === "measure" ? measureCard({ input: p.input, text: output?.text ?? "", waits: !!output?.waits }) : undefined;
  if (drawn) return drawn;
  const slug = name === "offer_kit" ? (p.input as { slug?: unknown } | undefined)?.slug : undefined;
  if (typeof slug === "string" && output?.text) return <KitCard slug={slug} text={output.text} />;
  const report = name === "report_issue" ? (p.output as { report?: Filed } | undefined)?.report : undefined;
  if (report) return <ReportCard report={report} appName={brand().name} things="parts, files" />;
  const printJob = name === "send_print" ? (p.output as { printJob?: PrintJobDraft } | undefined)?.printJob : undefined;
  if (printJob) return <PrintSendCard job={printJob} />;
  return undefined;
}
