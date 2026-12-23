import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentDoc } from "./document";
import type { UIMessageChunk } from "@platform/agent/protocol.ts";

const mocks = vi.hoisted(() => ({
  buildIfChanged: vi.fn(),
  reported: vi.fn(),
  notesOf: vi.fn(),
  letGo: vi.fn(() => false),
}));

vi.mock("../commands/draft", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../commands/draft")>()),
  buildIfChanged: mocks.buildIfChanged,
  refusedByHand: (r: { refusedByHand?: boolean }) => !!r.refusedByHand,
}));
vi.mock("../engine/output/report", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../engine/output/report")>()),
  reported: mocks.reported,
  notesOf: mocks.notesOf,
}));
vi.mock("../document/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../document/session")>()),
  letGo: mocks.letGo,
}));

const { observer } = await import("./look");

function makeDoc(build?: string): AgentDoc {
  return {
    id: "look-test",
    code: "show(Box(10, 10, 10))",
    history: build ? [{ commit: "c1", label: "v1" }] : [],
    turns: [],
    shown: build ? { output: `out-${build}` } : undefined,
    report: build ? { ok: true, build } : undefined,
  } as unknown as AgentDoc;
}

describe("observer after an ACP turn", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.letGo.mockReturnValue(false);
    mocks.notesOf.mockResolvedValue([]);
    mocks.reported.mockImplementation(async (_s, built) => {
      const lines = ["volume 1000 mm³"];
      return { report: built, sections: [{ lines }], lines };
    });
  });

  it("says nothing and sends the page nothing when MCP already built during the turn and nothing was left unbuilt", async () => {
    const doc = makeDoc("build-v1");
    const chunks: UIMessageChunk[] = [];
    const observe = observer(doc, (c) => chunks.push(c), "session");

    // Simulate an MCP build_project advancing doc.report.build during the turn with no unbuilt draft remaining.
    doc.report = { ok: true, build: "build-v2" } as AgentDoc["report"];
    doc.shown = { output: "out-build-v2" } as AgentDoc["shown"];
    mocks.buildIfChanged.mockResolvedValueOnce(undefined);

    const seen = await observe({ label: "the files left unbuilt", asked: new Set() });
    expect(seen).toEqual({ notes: [] });
    expect(chunks).toEqual([]);
  });

  it("says why changes were not built when buildIfChanged refuses them, and sends the page no build", async () => {
    const doc = makeDoc("build-v1");
    const chunks: UIMessageChunk[] = [];
    const observe = observer(doc, (c) => chunks.push(c), "session");

    doc.report = { ok: true, build: "build-v2" } as AgentDoc["report"];
    mocks.buildIfChanged.mockResolvedValueOnce({ ok: false, error: "hand edit held", refusedByHand: true });

    const seen = await observe({ label: "the files left unbuilt", asked: new Set() });
    expect(seen.notes).toEqual(["(Your changes — the files left unbuilt — were not built. hand edit held)"]);
    expect(chunks).toEqual([]);
  });

  it("builds genuine unbuilt workspace changes, sends the page the build, and gives the same report only once", async () => {
    const doc = makeDoc("build-v1");
    const chunks: UIMessageChunk[] = [];
    const observe = observer(doc, (c) => chunks.push(c), "session");
    const built = async (s: AgentDoc) => {
      s.history.push({ commit: `c${s.history.length + 1}`, label: "unbuilt" } as never);
      s.report = { ok: true, build: "build-v2" } as AgentDoc["report"];
      s.shown = { output: `out-${s.history.length}` } as AgentDoc["shown"];
      return s.report;
    };

    mocks.buildIfChanged.mockImplementationOnce(built);
    const seen = await observe({ label: "the files left unbuilt", asked: new Set() });
    expect(chunks).toEqual([{ type: "data-build", data: { label: "the files left unbuilt", report: { ok: true, build: "build-v2" } } }]);
    expect(seen.notes).toEqual(["(The project was built after your changes — the files left unbuilt — ok.)\nvolume 1000 mm³"]);

    mocks.buildIfChanged.mockImplementationOnce(built);
    const again = await observe({ label: "the files left unbuilt", asked: new Set() });
    expect(again.notes).toEqual(["(The project was built after your changes — the files left unbuilt — ok.)\n(Its report is the last one you were given, line for line; build_project gives it whole.)"]);
  });
});
