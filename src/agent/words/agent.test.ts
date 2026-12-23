import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { fixed, PROGRAMS, unbranded } from "../../mcp/words/pin.testing";
import type { UIMessageChunk } from "@platform/agent/protocol.ts";

/**
 * Everything a coding agent reads and sees from the in-app ACP bridge,
 * held byte for byte in agent.snap.txt beside this file: the words the harness
 * says on the app's behalf, ACP opening and guide, what observer reports when
 * workspace files are left unbuilt, and how prepareMessage formats pointed
 * faces and added files.
 */
const DOCS = mkdtempSync(join(tmpdir(), "cad-agent-words-"));
process.env.APP_DOCS = DOCS;
const { cannotRender } = await import("../../engine/build/runner");
await (await import("../../testing/restart")).installed();

const TURN = "words-turn";

describe.skipIf(!!cannotRender() || process.platform !== "linux")("what a model reads from the app's agent", () => {
  afterAll(() => rmSync(DOCS, { recursive: true, force: true }));

  it("is what agent.snap.txt holds", { timeout: 300_000 }, async () => {
    const { getSession, withDocument, withSession } = await import("../../document/session");
    const { openWorkspace } = await import("../../commands/draft");
    const { acpConfig, AGENT_WORDS, askedForTurn, prepareMessage } = await import("../cad");
    const { observer } = await import("../look");
    const { agentDoc } = await import("../document");
    const out: string[] = [];

    // ---- the fixed texts
    out.push("# fixed texts");
    const CALLS: Record<string, Array<[string, unknown[]]>> = {
      "outcome.timeout": [['"10-minute"', ["10-minute"]]],
      "outcome.incomplete": [['"the latest build has no geometry"', ["the latest build has no geometry"]]],
    };
    const words = (o: Record<string, unknown>, at: string) => {
      for (const [key, v] of Object.entries(o)) {
        const path = at ? `${at}.${key}` : key;
        if (typeof v === "string") out.push(fixed(`words ${path}`, v));
        else if (typeof v === "function") for (const [said, args] of CALLS[path] ?? [["(not called here)", []]]) out.push(fixed(`words ${path}(${said})`, String(v(...args))));
        else words(v as Record<string, unknown>, path);
      }
    };
    words(AGENT_WORDS as unknown as Record<string, unknown>, "");
    out.push(`acp server ${acpConfig.server().name}`, fixed("acp opening", acpConfig.opening("<doc>")), fixed("acp guide", acpConfig.guide()));

    // ---- observer and prepareMessage
    type Session = Awaited<ReturnType<typeof getSession>>;
    const watch = (s: Session) => {
      const sent: UIMessageChunk[] = [];
      return { see: observer(agentDoc(s), (chunk) => sent.push(chunk), "session"), sent };
    };
    const step = async (s: Session, w: ReturnType<typeof watch>, label: string, files: Record<string, string>, asked: ReadonlySet<string> = new Set()) => {
      const dir = await withDocument(s, () => openWorkspace(s));
      for (const [path, text] of Object.entries(files)) {
        mkdirSync(dirname(join(dir, path)), { recursive: true });
        writeFileSync(join(dir, path), text);
      }
      out.push(`> step: ${label}`);
      const seen = await withSession(s, () => w.see({ label, asked }), TURN);
      for (const chunk of w.sent.splice(0)) out.push(`(the page is sent ${JSON.stringify(chunk)})`);
      out.push(...seen.notes);
    };

    out.push("", "# part");
    const part = await getSession("words-part");
    const w = watch(part);
    await step(part, w, "write_file main.py", PROGRAMS.part);
    await step(part, w, "write_file main.py", { "main.py": PROGRAMS.part["main.py"].replace("Box(size, size, size,", "Box(size, size, size / 2,") });
    await step(part, w, "the files left unbuilt", { "assets/crop.txt": "a crop the agent read\n" });
    await step(part, w, "write_file how-to-print.md", { "how-to-print.md": PROGRAMS.steps["how-to-print.md"] });
    const face = { kind: "planar", area: 400, center: [10, 10, 10] };
    const plane = { axis: "y", offset: 7 };
    const message = { messages: [], asked: { faces: [face], added: ["[Image #1] assets/a.jpg"] }, section: plane };
    const prepared = await prepareMessage(part, message as never, { words: "make this taller" });
    out.push("> a message: make this taller, with a face selected and a file added", prepared instanceof Response ? `refused ${prepared.status}: ${await prepared.text()}` : prepared.text);

    out.push("", "# assembly, on a turn asked for a printed part");
    const assembly = await getSession("words-assembly");
    await step(assembly, watch(assembly), "write_file main.py", PROGRAMS.assembly, await askedForTurn(assembly, "a 3d printed box"));

    out.push("", "# thin, on a turn asked for a printed part");
    const thin = await getSession("words-thin");
    await step(thin, watch(thin), "write_file main.py", PROGRAMS.thin, await askedForTurn(thin, "a 3d printed fin"));

    out.push("", "# broken");
    const broken = await getSession("words-broken");
    await step(broken, watch(broken), "write_file main.py", PROGRAMS.broken);

    await expect(unbranded(`${out.join("\n")}\n`)).toMatchFileSnapshot("./agent.snap.txt");
  });
});
