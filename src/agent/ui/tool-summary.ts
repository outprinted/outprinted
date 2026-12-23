/**
 * What a tool call did, in one line on its closed card: after a build, its few
 * numbers (words.ts `conversation.facts`, `flags`); for a tool not known here,
 * a line from its own input and output.
 */

import { plural } from "@platform/shared/fmt.ts";
import { CAD_PAGE_WORDS } from "../../ui/cad/words";

interface Report {
  ok?: boolean;
  error?: string;
  warnings?: string[];
  faults?: string[];
  lines?: number;
  format?: string;
  bytes?: number;
}

const { facts: partFacts, flags } = CAD_PAGE_WORDS.conversation;

/** "128 lines", "42.3 cm³", "2 bodies" — the facts, the part's among the general ones, joined with middots by the caller. */
function facts(out: Report): string[] {
  const bits: string[] = [];
  if (out.lines !== undefined) bits.push(plural(out.lines, "line"));
  bits.push(...partFacts(out as Record<string, unknown>));
  if (out.bytes !== undefined) bits.push(`${Math.max(1, Math.round(out.bytes / 1024))} KB`);
  if (out.format) bits.push(out.format.toUpperCase());
  return bits;
}

/** The line shown on a closed tool card, or null when there is nothing worth saying yet. */
export function toolSummary(name: string, input: unknown, output: unknown): string | null {
  const out = (output ?? null) as Report | null;
  const args = (input ?? {}) as Record<string, unknown>;

  // What was looked up says more in a line than the head of what was found, a signature.
  if (name === "library_docs" && !args.kits && typeof args.query === "string" && args.query) return args.query;

  // A command's answer (src/commands/commands.ts) leads with what it found, a line that opens a list ("…; 3 problems:") without the colon; an export that went through keeps its format.
  const said = (output as { text?: unknown } | null)?.text;
  if (typeof said === "string") return name === "export_model" && out?.ok && typeof args.format === "string" ? args.format.toUpperCase() : said.split("\n")[0].replace(/:$/, "");
  if (out && out.ok === false) return out.error ?? "failed";

  // The MCP server's own answers, which a coding agent gets (src/mcp/server.ts): the document as opened, shown, or titled.
  const opened = output as { title?: unknown; versions?: unknown; version?: unknown } | null;
  if (name === "open_document" && opened) return [typeof opened.title === "string" ? `“${opened.title}”` : "", typeof opened.versions === "number" ? (opened.versions ? `version ${opened.versions}` : "no version yet") : ""].filter(Boolean).join(" · ") || null;
  if (name === "show_document" && opened) return [typeof opened.title === "string" ? `“${opened.title}”` : "", typeof opened.version === "number" ? `version ${opened.version}` : ""].filter(Boolean).join(" · ") || null;
  if (name === "set_title" && typeof opened?.title === "string") return `“${opened.title}”`;

  if (!out) {
    // Still running: say what it was asked to do.
    if (name === "write_file" && typeof args.content === "string") return `${String(args.path ?? "")} · ${args.content.split("\n").length} lines`;
    if (name === "export_model" && typeof args.format === "string") return `exporting ${String(args.format).toUpperCase()}`;
    if (name === "set_param" && typeof args.name === "string") return `${args.name} = ${JSON.stringify(args.value)}`;
    if ((name === "Bash" || name === "bash") && typeof args.command === "string") return shorten(args.command, 60);
    if (name === "inspect_file" && typeof args.path === "string") return args.path;
    if ((name === "Read" || name === "Write" || name === "Edit") && typeof args.file_path === "string") return args.file_path;
    if ((name === "write_file" || name === "read_file" || name === "edit_file") && typeof args.path === "string") return args.path;
    return null;
  }

  const bits = facts(out);
  const faults = out.faults ?? out.warnings;
  if (faults?.length) bits.push(plural(faults.length, "fault"));
  bits.push(...flags(out as Record<string, unknown>));
  if (bits.length) return bits.join(" · ");
  return typeof out === "object" ? null : String(out);
}

/**
 * A failed call's line on its closed card: the error its answer names where
 * it names one (a build's "error: …", under a line that says only that it
 * did not build), else a command's exit code with the last line it printed,
 * where a traceback or a shell says what went wrong, else its words without
 * what the agent is told to do next ("next: …"). The open card has the
 * answer whole.
 */
export function failureSummary(text: string): string {
  const lines = text.split("\n");
  const error = lines.find((line) => line.startsWith("error: "));
  if (error) return error.slice("error: ".length);
  const last = lines.slice(1).filter((line) => line.trim()).at(-1);
  if (/^Exit code -?\d+$/.test(lines[0]) && last) return `${lines[0]} · ${last.trim()}`;
  return lines.filter((line) => !line.startsWith("next: ")).join("\n") || text;
}

/** A snippet of the model's own text, cut to something a header can hold. */
function shorten(text: string, max: number): string {
  const line = text.trim().split("\n")[0] ?? "";
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}
