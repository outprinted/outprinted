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
  /** What it is ticked off by, shared with the Build it tab (making/plan.ts ticksOf). */
  tick: string;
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
  /** What to know before starting, read. */
  before: "assemble-before",
  tool: (id: string) => `assemble-tool:${id}`,
  /** A step by what it puts in, or by its words where it puts nothing in. Two of a guide may come to the same: ask `ticksOf` (making/plan.ts) for all of them. */
  step: (step: { title: string; items: ReadonlyArray<Pick<GuideStepItem, "kind" | "name">> }) =>
    `assemble-step:${step.items.map((it) => `${it.kind}:${it.name}`).sort().join("|") || step.title}`,
};
