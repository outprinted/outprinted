import { afterEach, describe, expect, it, vi } from "vitest";
import { block, broken, cube, py } from "../cad/build123d/programs.testing";
import { setPurchase } from "../cad/print/bom/shopping";
import { putStock } from "../cad/print/inventory/store";
import { unmetIn } from "../commands/gate";
import { getSession, mutateCode, type Session } from "../document/session";
import { brand } from "../shared/built";
import { askedForTurn, forModel, prepareMessage } from "./cad";
import { userParts } from "@platform/agent/protocol.ts";
import { agentDoc } from "./document";
import { wireAgent } from "./server";

/** The app's name as a pattern matches it. */
const NAME = brand().name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

afterEach(() => {
  vi.unstubAllGlobals();
});

wireAgent();

/** A message a page's button sends, with the words after its command, as the chat route prepares it for the model: what the model reads, or the refusal. */
const prepared = (s: Session, asked: Record<string, unknown>, words = "") => prepareMessage(s, { messages: [], asked } as never, { words });

/** What the model reads of one that is not refused. */
const asks = async (...args: Parameters<typeof prepared>) => {
  const r = await prepared(...args);
  if (r instanceof Response) throw new Error(await r.text());
  return r.text;
};

describe("a finished part", () => {
  it("is built, the version on screen is the latest, and it has geometry", async () => {
    const s = agentDoc(await getSession(`finished-${Date.now()}`));
    const none = new Set<string>();
    await mutateCode(s, () => broken(cube(10)), "write program");
    expect((await unmetIn(s, none)).unmet).toEqual([expect.stringMatching(/^the latest version does not build/)]);
    await mutateCode(s, () => py(`show(${block(10)} - Pos(-5, -5, -5) * ${block(20)})`), "write program");
    expect((await unmetIn(s, none)).unmet).toEqual(["the latest build has no geometry"]);
    await mutateCode(s, () => cube(10), "write program");
    const labels: string[] = [];
    expect(await unmetIn(s, none, s, (label) => labels.push(label))).toMatchObject({ unmet: [] });
    expect(labels).toEqual(["Checking the part…", "Checking assembly…", "Checking parameters…", "Checking printability…", "Checking motion…"]);
    const ruledOutLabels: string[] = [];
    expect(await unmetIn(s, new Set(["!printing"]), {}, (label) => ruledOutLabels.push(label))).toMatchObject({ unmet: [] });
    expect(ruledOutLabels).toEqual(["Checking the part…", "Checking assembly…", "Checking parameters…", "Checking motion…"]);
  });
});

describe("Fix", () => {
  it("asks for what the checks flag on the build the document holds as the turn starts", async () => {
    const s = await getSession(`fix-${Date.now()}`);
    await mutateCode(s, () => py(`echo("WARNING: the lid is loose")\necho("WARNING: the hinge is weak")\nshow(${block(10)})`), "write program");
    const text = await asks(s, { fix: true });
    expect(text).toMatch(/^Fix all 2 problems the checks flag on version #1:\n- /);
    expect(text).toContain("the lid is loose");
    expect(text).toContain("the hinge is weak");
  });
});

describe("Adversarial review", () => {
  it("reviews the version the document holds, the words after the command first, and turns no printing advice on", async () => {
    const s = await getSession(`review-${Date.now()}`);
    await mutateCode(s, () => cube(10), "write program");
    const text = await forModel("the lid fit", { review: true }, s);
    expect(text).toBe(
      [
        "Review version #1 of the part adversarially: assume it is wrong somewhere, and find where before the person does. Look first at: the lid fit",
        "Hold it against everything it has to be: what was asked across this conversation; the photos, drawings and measurements given; the sizes it must fit and the hardware it takes; walls, clearances, threads and fits; every setting of its panel; how it prints, if it is for a printer — overhangs, supports, how it lies on the plate, the pieces made apart, pauses for hardware; and any motion or assembly.",
        "Check each suspicion before you report it — read the program, run check_params, check_print or check_motion where they apply, compare_model against a reference, look at the views — and report only what a check confirms. Change nothing in the project during the review.",
        "Then write the report, as text the person reads — they never see your thinking: the confirmed problems worst first, each with where it is, what is wrong, the evidence and the fix you would make, then one line on what you checked and found sound. This turn the reply is that report, as long as the findings need, not the short handover.",
        "End the reply, after the report, with one question to the person: what to do about them, with these choices: Fix them — fix every confirmed problem and build; Save as a note — write the findings as reported to a new Markdown note in notes/, changing nothing else; Talk it over — answer questions about them, changing nothing until asked; Dismiss — leave everything as it is. With no problem found, say so with what you checked, and ask nothing.",
      ].join("\n\n"),
    );
    expect((await forModel("  ", { review: true }, s)).split("\n\n")[0]).toBe("Review version #1 of the part adversarially: assume it is wrong somewhere, and find where before the person does.");
    expect([...(await askedForTurn(s, text, "a 10 mm cube"))]).toEqual([]);
  });
});

describe("/shop", () => {
  it("asks for a page for each part under To buy without one, at the shop named, and turns no printing advice on", async () => {
    const s = await getSession(`shop-${Date.now()}`);
    const magnet = `Disc magnet 6 × 3 mm, ${s.id}`;
    await putStock({ kind: "Magnets", name: magnet, amount: { n: 10 } });
    await mutateCode(
      s,
      () =>
        py(`for _ in range(4):
    echo(bom="M3 heat-set insert, 5.7 mm long")
echo(bom="M3×10 socket head screw, ISO 4762", url="https://shop.example/m3")
echo(bom="608 bearing")
echo(bom="shower head washer", have=True)
echo(bom="${magnet}")
show(${block(10)})`),
      "write program",
    );
    await setPurchase(s, "608 bearing", "shipping");
    const text = await asks(s, { shop: true }, "aliexpress");
    expect(text).toMatch(/^Find a shop's listing for each part under To buy in the BOM that has no link yet, at aliexpress:\n- 4× M3 heat-set insert, 5\.7 mm long\n\nSearch only aliexpress\.\n/);
    expect(await asks(s, { shop: true })).toMatch(/:\n- 4× M3 heat-set insert, 5\.7 mm long\n\nNo shop was named/);
    expect([...(await askedForTurn(s, text, "a 10 mm cube"))]).toEqual([]);
  });
});

describe("/bug", () => {
  it("asks for a report in the person's words, drafted for them to send, and turns no printing advice on", async () => {
    const s = await getSession(`bug-${Date.now()}`);
    const text = await forModel("the Hebrew label came out reversed", { bug: true }, s);
    expect(text).toMatch(new RegExp(`^The user is reporting a problem with ${NAME} itself, in their words: "the Hebrew label came out reversed"\n\nWrite it up .* draft it once with report_issue`));
    // report_issue only drafts (commands.ts reportIssue): the person sends it from its card.
    expect(text).toMatch(/say in one sentence that it is drafted: they review it on its card, and send it from there or dismiss it\.$/);
    expect(await forModel("", { bug: true }, s)).toMatch(new RegExp(`^The user is reporting a problem with ${NAME} itself, and added no words: find it in this conversation\\.`));
    expect([...(await askedForTurn(s, text, "a 10 mm cube"))]).toEqual([]);
  });
});

describe("/ams", () => {
  it("is refused for a part that prints in one filament, and otherwise asks for the rework with printing advice on", async () => {
    const s = await getSession(`ams-${Date.now()}`);
    await mutateCode(s, () => py(`body = ${block(10)}\nbody.color = Color("#2f4f4f")\nshow(body)`), "write program");
    const refused = await prepared(s, { ams: true });
    expect(refused instanceof Response && refused.status).toBe(409);
    await mutateCode(s, () => py(`body = ${block(10)}\nbody.color = Color("#2f4f4f")\ncap = Pos(0, 0, 10) * ${block(4)}\ncap.color = Color("#f2c14e")\nshow(body, cap)`), "write program");
    const text = await asks(s, { ams: true });
    expect(text).toMatch(/^Rework the part so an AMS wastes less filament/);
    expect([...(await askedForTurn(s, text, "a 10 mm cube"))]).toEqual(["printing"]);
  });
});

describe("the request a document is named from", () => {
  it("names an attachment-only first message so the document still gets a title", async () => {
    const s = await getSession(`named-${Date.now()}`);
    /** The first message, its words and then a label and a file for each attachment as the page sends them, as the namer is given it. */
    const named = async (words: string, mediaTypes: string[]) => {
      const files = mediaTypes.map((mediaType, i) => ({ url: `data:${mediaType};base64,`, label: `[${mediaType.startsWith("video/") ? "Video" : "Image"} #${i + 1}]` }));
      const first = { id: "first", role: "user" as const, parts: userParts(words, files) };
      const r = await prepareMessage(s, { messages: [first], asked: {} } as never, { words, first });
      if (r instanceof Response) throw new Error(await r.text());
      return r.request;
    };
    expect(await named("phone stand", [])).toBe("phone stand");
    expect(await named("", ["video/mp4", "video/mp4"])).toContain("2 videos");
    expect(await named("  ", ["image/png"])).toMatch(/^\(no text; 1 photo/);
    expect(await named("[Image #1]", ["image/png"])).toMatch(/^\(no text; 1 photo/);
    expect(await named("like this", ["image/png", "video/mp4"])).toBe("like this\n(with 1 photo and 1 video of the object attached)");
  });

  it("tells the agent when a measuring sheet is still open so it can dismiss it if the user declines", async () => {
    const { setSheet } = await import("../cad/measure/measurements");
    const s = await getSession(`open-sheet-note-${Date.now()}`);
    await setSheet(s, {
      n: 1,
      title: "Rim",
      steps: [{ id: "rim", kind: "number", title: "Across the rim", how: "Measure it." }],
      answers: {},
      at: 1,
      door: "app",
    });
    const open = await prepareMessage(s, { messages: [], asked: {} } as never, { words: "I don't have calipers, manage without it" });
    if (open instanceof Response) throw new Error(await open.text());
    expect(open.text).toContain('Measuring sheet 1 ("Rim") is still open (0 of 1 steps answered).');
    expect(open.text).toContain("measure({ dismiss: true })");

    // Once dismissed, no open-sheet note is appended.
    await setSheet(s, { ...s.sheet!, dismissed: Date.now() });
    const after = await prepareMessage(s, { messages: [], asked: {} } as never, { words: "make it taller" });
    if (after instanceof Response) throw new Error(await after.text());
    expect(after.text).toBe("make it taller");
  });
});

describe("runtime agent toggle", () => {
  it("returns 404 from /api/chat and /api/agent/* while setup.agent is false", async () => {
    const { changeSetup } = await import("../store/setup");
    const { chat, codingAgents, setup } = await import("./routes");
    changeSetup((s) => ({ ...s, agent: false }));
    try {
      for (const res of await Promise.all([
        chat({ request: new Request("http://app.test/api/chat", { method: "POST", body: "{}" }) }),
        codingAgents.GET(),
        setup.GET({ request: new Request("http://app.test/api/agent/setup") }),
      ])) {
        expect([res.status, await res.json()]).toEqual([404, { ok: false, error: "agent is off" }]);
      }
    } finally {
      changeSetup((s) => ({ ...s, agent: true }));
    }
    const restored = await codingAgents.GET();
    expect(restored.status).toBe(200);
  });
});

describe("between-turn ACP MCP guard", () => {
  it("blocks tools/call in both single requests and JSON-RPC batch arrays when no turn is active", async () => {
    const [{ fromCodingAgent }, { ACP_HEADER, dropSecret, holdSecret }] = await Promise.all([import("./routes"), import("@platform/agent/acp/binding.ts")]);
    const secret = `secret-batch-${Date.now()}`;
    holdSecret(secret, "doc-batch");
    let answered = 0;
    const answer = async () => {
      answered++;
      return new Response(JSON.stringify({ ok: true }), { headers: { "content-type": "application/json" } });
    };
    const post = (body: unknown) =>
      fromCodingAgent(
        new Request("http://app.test/api/mcp", {
          method: "POST",
          headers: { "content-type": "application/json", [ACP_HEADER]: secret },
          body: JSON.stringify(body),
        }),
        answer,
      );
    try {
      const single = await post({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "build_project" } });
      expect(await single.json()).toMatchObject({ jsonrpc: "2.0", id: 1, result: { isError: true } });
      expect(answered).toBe(0);

      const batch = await post([
        { jsonrpc: "2.0", id: 2, method: "tools/list" },
        { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "build_project" } },
      ]);
      const batchJson = (await batch.json()) as Array<{ id: number; result: { isError: boolean } }>;
      expect(batchJson).toHaveLength(2);
      expect(batchJson.map((r) => [r.id, r.result.isError])).toEqual([
        [2, true],
        [3, true],
      ]);
      expect(answered).toBe(0);

      // A batch with no tools/call still passes through.
      const listOnly = await post([{ jsonrpc: "2.0", id: 4, method: "tools/list" }]);
      expect(listOnly.status).toBe(200);
      expect(answered).toBe(1);
    } finally {
      dropSecret(secret);
    }
  });
});
