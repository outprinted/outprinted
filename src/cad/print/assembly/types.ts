import type { Purchase } from "../bom/types";
import type { ToolNeed } from "../bom/tools";

/**
 * Browser-safe types and stable tick-key helpers for the progressive
 * assembly guide (`/assemble/:id` and `GET /api/session/:id/print/guide`).
 */

export interface GuideKitItem {
  letter: string;
  name: string;
  kind: "printed" | "bought";
  count: number;
  steps: number[];
  thumbSvg: string;
  /** Purchase list classification for bought items (`buy` / `shipping` / `have`). */
  status?: Purchase;
  /** Optional 1:1 physical-scale SVG silhouette for standard screws and heat-set inserts. */
  trueSizeSvg?: string;
}

interface GuideStepItem {
  letter: string;
  name: string;
  kind: "printed" | "bought";
  count: number;
}

export interface GuideStep {
  number: number;
  title: string;
  note: string;
  items: GuideStepItem[];
  /** Progressive HLR SVG: prior parts in grey, new parts in black, dashed trails, lettered balloons. */
  svg: string;
}

export interface AssemblyGuide {
  title: string;
  rev: number;
  items: GuideKitItem[];
  tools: ToolNeed[];
  steps: GuideStep[];
  ticked: string[];
}

/**
 * Stable tick keys persisted via `POST /api/session/:id/print`, keyed by part
 * identity rather than shifting callout letters or step indices across rebuilds.
 */
export const assembleTickKey = {
  item: (item: Pick<GuideKitItem, "kind" | "name">) => `assemble-kit:${item.kind}:${item.name}`,
  tool: (id: string) => `assemble-tool:${id}`,
  step: (step: Pick<GuideStep, "items">) =>
    `assemble-step:${step.items.map((it) => `${it.kind}:${it.name}`).sort().join("|")}`,
};
