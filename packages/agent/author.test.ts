import { describe, expect, it } from "vitest";
import { whoBuilt } from "./resolve";

/** Who built a version, from what the MCP call says: its client's name and version, and its _meta (as Codex sends it). */
describe("whoBuilt", () => {
  it("Claude Code and opencode by their clients' names, without a model, which their calls do not say", () => {
    expect(whoBuilt({ client: { name: "claude-code", version: "2.1.280" }, meta: { "claudecode/toolUseId": "toolu_A" } })).toEqual({ harness: "Claude Code", harnessVersion: "2.1.280" });
    expect(whoBuilt({ client: { name: "opencode", version: "1.18.31" } })).toEqual({ harness: "opencode", harnessVersion: "1.18.31" });
  });

  it("another it knows by its own name, not its client's", () => {
    const named = (name: string) => whoBuilt({ client: { name } }).harness;
    expect(["codex-mcp-client", "Codex", "antigravity-client", "cursor-vscode", "claude-ai", "gemini-cli-mcp-client", "Visual Studio Code"].map(named)).toEqual(["Codex", "Codex", "Antigravity", "Cursor", "Claude", "Gemini CLI", "VS Code"]);
  });

  it("an unknown client by the name it gives", () => {
    expect(whoBuilt({ client: { name: "some-editor", version: "3" } })).toEqual({ harness: "some-editor", harnessVersion: "3" });
  });
});
