import type { Author } from "@platform/agent/author.ts";

/**
 * "Codex · gpt-6-astra · medium": the model as the document's view names it,
 * without the provider it went through or its maker, which a narrow column
 * has no room for (session.ts viewOf). `harness: false` leaves the harness
 * out, for a line under the app's own reply.
 */
export function authorLine(a: Author, { harness = true } = {}): string {
  return [harness && a.harness, a.model, a.effort].filter(Boolean).join(" · ");
}
