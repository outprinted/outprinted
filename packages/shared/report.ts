/** What a report is about: the app did something wrong, a request needed something it lacks, or a change to it would have helped. */
export const REPORT_KINDS = ["bug", "missing", "idea"] as const;

/** The harness, model, and effort that filed a report (structurally matches `@platform/agent/author.ts`). */
export interface ReportAuthor {
  harness: string;
  harnessVersion?: string;
  model?: string;
  effort?: string;
}

/**
 * A report for the people who build the app, as it is sent to the reports API
 * (`reportsStore.ts`): the agent's words, then the facts the server attaches
 * itself, never the model, which say where it came from and find the
 * conversation it was filed in. The page shows it on a review card
 * (`@platform/chat/ReportCard.tsx`).
 */
export interface Report {
  kind: (typeof REPORT_KINDS)[number];
  /** One line naming what is wrong with the app. */
  title: string;
  /** What the app did, and what it should have done. */
  happened: string;
  /** The person's own words about it, quoted, or that they said nothing about it. */
  said: string;
  /** The fewest steps that show it again. */
  repro: string;
  /** What the agent did instead, if anything. */
  workaround?: string;
  /** Which way in the agent came: the app's own agent, or a client over MCP, whose transcript is its own. */
  door: "app" | "mcp";
  /** The document it was filed on, as it was then: its conversation is /api/session/<id>/messages, its turns /api/session/<id>/turns. */
  document?: { id: string; title?: string; version: number };
  /** The app's turn it was filed in. */
  turn?: string;
  /** The harness, model and effort that filed it. */
  by?: ReportAuthor;
  /** The commit the app runs from. */
  commit?: string;
}

/** A report as the reports API keeps it: with its id and when it came in. */
export interface Filed extends Report {
  id: string;
  at: number;
  /** Where the report stands (`reportsStore.ts`): kept locally as a draft until the person sends it, or sent to the people who build the app. */
  outgoing?: "draft" | "sent";
}

/** Exact version and system metadata attached when a report is sent to the receiver. */
export interface ReportMeta {
  version: string;
  system: string;
}

/** Scrubbed fields prepared on the server using its real home directory, shown in the review UI. */
export interface ReportPreview {
  title: string;
  happened: string;
  said: string;
  repro: string;
  workaround?: string;
  by?: string;
}

/** Optional pre-filled public GitHub issue links prepared on the server. */
export interface ReportGithubLinks {
  issue: string;
  issues: string;
}

/** Terminal state kept locally after a report is removed so reloaded cards show whether it was dismissed or withdrawn. */
export type ReportOutcome = "dismissed" | "withdrawn";
