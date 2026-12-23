/**
 * Who produced a version: the harness that drove it, and the model and effort
 * it ran on when its MCP call reports them. An in-app agent is recorded from
 * its turn; an external MCP client is identified by `whoBuilt` (resolve.ts).
 */

export interface Author {
  /** "Claude Code", "Codex", "opencode", the app's name (from brand.json) for its own agent, or the name an unknown MCP client gave. */
  harness: string;
  harnessVersion?: string;
  /** As the harness names it: "gpt-6-astra", "local/qwen3.8-27b". */
  model?: string;
  effort?: string;
}

/** What the MCP server knows about the call it is answering. */
export interface Clue {
  /** The MCP client's name and version, from initialize. */
  client: { name: string; version?: string };
  /** The tool call's _meta. */
  meta?: Record<string, unknown>;
}

/** A value read back from disk that looks like an Author, or undefined. */
export function asAuthor(x: unknown): Author | undefined {
  if (!x || typeof x !== "object" || typeof (x as Author).harness !== "string" || !(x as Author).harness) return undefined;
  const a = x as Record<string, unknown>;
  const str = (k: string) => (typeof a[k] === "string" && a[k] ? { [k]: a[k] as string } : {});
  return { harness: a.harness as string, ...str("harnessVersion"), ...str("model"), ...str("effort") };
}
