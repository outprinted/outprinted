import type { Author, Clue } from "./author";

const str = (x: unknown): string | undefined => (typeof x === "string" && x ? x : undefined);

/**
 * The harnesses the app knows by the name their MCP client gives, and how
 * the one whose calls say its model reads it from the call (`resolve`). The
 * others send none, so a version they build names the harness alone. One
 * the app connects has the name connect.ts gives it.
 */
const HARNESSES: Array<{ harness: string; client: RegExp; resolve?: (clue: Clue) => Partial<Author> | undefined }> = [
  { harness: "Claude Code", client: /^claude-code$/ },
  {
    harness: "Codex",
    client: /^codex/i,
    // Codex says it outright: every MCP call carries the turn's model and effort (_meta "x-codex-turn-metadata").
    resolve: (clue) => {
      const turn = clue.meta?.["x-codex-turn-metadata"] as Record<string, unknown> | undefined;
      return turn && str(turn.model) ? { model: str(turn.model), effort: str(turn.reasoning_effort), harnessVersion: str(turn.codex_version) } : undefined;
    },
  },
  { harness: "opencode", client: /^opencode$/ },
  { harness: "Antigravity", client: /^antigravity/ },
  { harness: "Cursor", client: /^cursor/i },
  { harness: "Hermes", client: /^hermes/i },
  { harness: "Claude", client: /^claude-ai$/ },
  { harness: "Gemini CLI", client: /^gemini-cli/ },
  { harness: "VS Code", client: /^visual.studio.code/i },
  { harness: "Copilot CLI", client: /^github-copilot/ },
  { harness: "Windsurf", client: /^windsurf/i },
];

const harnessOf = (client: string) => HARNESSES.find((h) => h.client.test(client));

/** The harness an MCP client is of, where the app knows it. */
export const knownHarness = (client: string): string | undefined => harnessOf(client)?.harness;

/** Who is building: the harness by its MCP client's name and version, and what the call says of its model. */
export function whoBuilt(clue: Clue): Author {
  const client = clue.client;
  const known = harnessOf(client.name);
  const found = known?.resolve?.(clue);
  const version = client.version;
  const kept = Object.fromEntries(Object.entries(found ?? {}).filter(([, v]) => v !== undefined));
  return { harness: known?.harness ?? client.name, ...(version ? { harnessVersion: version } : {}), ...kept };
}
