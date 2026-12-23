import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it, vi } from "vitest";
import { sendAnswersOn } from "../document/driver";
import { addPart, makeProject } from "../document/projects";
import { newDocument, type Session } from "../document/session";
import { stopAgents } from "@platform/agent/acp/session.ts";
import type { PermissionMode } from "@platform/agent/protocol.ts";
import { harness } from "./agent";
import { agentDoc } from "./document";
import { brief } from "./lead";
import { wireAgent } from "./server";

/**
 * Turns the app starts itself (a lead's brief, a part's report to it, a
 * measuring sheet's answers) run under the permission mode the person picked,
 * never the default: no one is there to pick one.
 */
const fake = vi.hoisted(() => ({ state: "" }));

vi.mock("@platform/agent/acp/agents.ts", async (original) => {
  const real = await original<typeof import("@platform/agent/acp/agents.ts")>();
  const script = fileURLToPath(new URL("./fixtures/acp-agent.mjs", import.meta.url));
  return { ...real, AGENTS: [{ id: "fake", name: "Fake Agent", find: () => process.execPath, instructions: "process" as const, launch: () => ({ command: process.execPath, args: [script], env: { FAKE_ACP_STATE: fake.state } }) }] };
});

fake.state = mkdtempSync(join(tmpdir(), "lead-test-state-"));
wireAgent();
afterAll(() => stopAgents());

/** The mode each of a document's turns ran under, as the fake agent says it back. */
const modesOf = (s: Session) => agentDoc(s).turns.map((t) => / mode (\S+)/.exec(t.answered ?? "")?.[1]);

const turnsDone = (s: Session, n: number) => vi.waitFor(() => expect(modesOf(s).filter(Boolean)).toHaveLength(n), { timeout: 20_000, interval: 25 });

const send = async (s: Session, permissionMode: PermissionMode) => {
  const r = await (await harness()).send({ sessionId: s.id, model: "acp/fake/vendor/m2", permissionMode, messages: [{ id: crypto.randomUUID(), role: "user", parts: [{ type: "text", text: "Plan a box" }] }] });
  expect(r.status).toBe(200);
  await r.text();
};

describe("the permission mode of a turn no one sent", () => {
  it("is the lead's for a part it briefs and for the part's report back, whatever the part ran under before", async () => {
    const project = await newDocument();
    await makeProject(project);
    const made = await addPart(project, { role: "printed", title: "Lid" });
    if ("refused" in made) throw new Error(made.refused);
    const { part } = made;
    await send(part, "full-access");
    await send(project, "ask");

    expect(await brief({ project, part, text: "Plan the rim." })).toEqual({ started: true });
    await turnsDone(part, 2);
    await turnsDone(project, 2);

    expect(modesOf(part)).toEqual(["bypassPermissions", "default"]);
    expect(modesOf(project)).toEqual(["default", "default"]);
  }, 60_000);

  it("is the document's own for a measuring sheet's answers", async () => {
    const s = await newDocument();
    await send(s, "ask");
    expect(await sendAnswersOn({ doc: s, message: { text: "rim = 12 mm", files: [] }, model: "acp/fake/vendor/m2", request: new Request("http://app.test/") })).toEqual({ sent: true });
    await turnsDone(s, 2);
    expect(modesOf(s)).toEqual(["default", "default"]);
  }, 60_000);
});
