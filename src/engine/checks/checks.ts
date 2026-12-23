import type { CheckItem, Level } from "../../shared/types";

/**
 * Unified check-item helpers shared by the status bar, detailed report, and
 * Fix prompt: CAD build checks (`src/cad/checks.ts`) followed by each check's
 * `items` (`src/cad/checks/sweepReport.ts`, etc.), assembled in `src/document/view.ts`.
 * Nothing here imports Node.
 */

/** The items the status bar counts as things to look at: faults and warnings, not advice or facts, nor one marked intended (intended.ts). */
export function problemsOf(items: CheckItem[]): CheckItem[] {
  return items.filter((i) => (i.level === "warn" || i.level === "error") && !i.intended);
}

/**
 * The request the status bar's Fix button sends: every problem on the build
 * on screen, in the words the report shows them, as one turn for the agent —
 * the app's agent's (agent.ts prepare) and the MCP server's fix prompt, in
 * the same words.
 */
export function fixRequest(problems: CheckItem[], version: number): string {
  // A diagnostic's title is its detail's first sentence: said once.
  const lines = problems.map((p) => `- ${!p.detail ? p.title : p.detail.startsWith(p.title.replace(/…$/, "")) ? p.detail : `${p.title}: ${p.detail}`}`);
  return `Fix ${problems.length === 1 ? "the problem" : `all ${problems.length} problems`} the checks flag on version #${version}:\n${lines.join("\n")}`;
}

/** What Fix answers when the checks flag nothing on the build: the app's refusal and the MCP prompt's. */
export const NOTHING_TO_FIX = "The checks flag nothing on this build any more.";

/** The worst level in a list: what the summary's color says. */
export function worst(items: CheckItem[]): Level {
  const order: Level[] = ["ok", "info", "warn", "error"];
  return items.reduce<Level>((w, i) => (order.indexOf(i.level) > order.indexOf(w) ? i.level : w), "ok");
}

/** A diagnostic's message to its first sentence, as an item's title: cut at 120 characters. A sentence ending inside parentheses (a list of bodies, each a clause) is cut where they open. */
export function firstSentence(text: string): string {
  const line = text.split("\n")[0];
  let opened = -1;
  let depth = 0;
  let cut = -1;
  for (let i = 0; i < line.length && cut < 0; i++) {
    const c = line[i];
    if (c === "(" && depth++ === 0) opened = i;
    else if (c === ")") depth = Math.max(0, depth - 1);
    else if (".;—".includes(c) && (i + 1 === line.length || /\s/.test(line[i + 1]))) cut = depth > 0 ? opened : i;
  }
  const s = cut > 20 ? line.slice(0, cut).trimEnd() : line;
  return s.length > 120 ? `${s.slice(0, 117)}…` : s;
}
