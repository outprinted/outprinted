import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { block, py } from "../../../../cad/build123d/programs.testing";
import { getSession, mutateCode } from "../../../../document/session";
import { restart, installed } from "../../../../testing/restart";
import { cannotRender } from "../../../../engine/build/runner";
import { claim } from "../../../../shared/limits";
import { HANDLERS } from "./document";

// Whether anything renders here is the box's to say, which the plugins answer: installed before it is asked, as the file is collected.
await installed();

/**
 * The panel's edit route and the ceiling on renders it answers under
 * (shared/limits.ts), through the route as the server calls it (the leading
 * "-" keeps this file from being taken for a route).
 */
const get = (id: string, handlers = HANDLERS) => handlers.GET({ params: { id }, request: new Request(`http://app.test/api/session/${id}/document`) });
const post = (id: string, body: BodyInit) => HANDLERS.POST({ params: { id }, request: new Request(`http://app.test/api/session/${id}/document`, { method: "POST", headers: { "content-type": "application/json" }, body }) });

/** How many renders the API may have going at once: slots taken until one is refused, and every one given back. */
function ceiling(): number {
  const held: (() => void)[] = [];
  for (let slot = claim("render"); "release" in slot; slot = claim("render")) held.push(slot.release);
  for (const release of held) release();
  return held.length;
}

const PLATE = py(`show(${block("length", 40, 10)})`, "length = 80  # [20:1:200]");

/** The plate, whose build at one length, 90, ends by no means of its own in a test's time: a value moved on from. */
const STUCK_AT_90 = `import time\n${py(`if length == 90:\n    time.sleep(60)\nshow(${block("length", 40, 10)})`, "length = 80  # [20:1:200]")}`;

/** A value of the plate's length, as the panel posts one of a drag: when its page sent it, and what it was answered. */
const length = async (id: string, value: number, sent: number) => (await post(id, JSON.stringify({ op: "edit", edits: [{ op: "set", name: "length", value }], coalesce: "one-drag", sent }))).json();

describe.skipIf(!!cannotRender())("the panel's edit route", () => {
  it("refuses a body that is not JSON and keeps no render slot for it", async () => {
    // Were a slot taken before the body is read and not given back when the
    // body is no edit, a ceiling's worth of bad requests would hold every
    // slot: no edit and no export on this server again until it restarts.
    const s = await getSession(`document-route-${Date.now()}`);
    await mutateCode(s, () => PLATE, "write_file main.py");
    const slots = ceiling();
    expect(slots).toBeGreaterThan(0);
    for (let i = 0; i < slots; i++) {
      // The bytes themselves: JSON.stringify of this text would be a JSON string, which parses.
      const bad = await post(s.id, new TextEncoder().encode("{ this is not json"));
      expect(bad.status).toBe(400);
      expect(await bad.json()).toEqual({ ok: false, error: "body is not JSON" });
    }
    const good = await post(s.id, JSON.stringify({ op: "edit", edits: [{ op: "set", name: "length", value: 90 }] }));
    expect(good.status).toBe(200);
    expect((await good.json()).ok).toBe(true);
    expect(s.code).toBe(PLATE.replace("length = 80", "length = 90"));
  });

  it("builds the newest of a parameter's values in place of the one before it, which stops where it builds, says so and makes no version", async () => {
    const s = await getSession(`document-route-newest-${Date.now()}`);
    await mutateCode(s, () => STUCK_AT_90, "write_file main.py");
    // Were the older left to build, the newer would wait a minute behind it.
    const older = length(s.id, 90, 1);
    // Building by now, not waiting its turn.
    await new Promise((r) => setTimeout(r, 300));
    const newer = await length(s.id, 100, 2);
    expect(await older).toMatchObject({ ok: false, superseded: true });
    expect(newer.ok).toBe(true);
    expect(s.code).toBe(STUCK_AT_90.replace("length = 80", "length = 100"));
    expect(s.history.map((h) => h.label)).toEqual(["write_file main.py", "set length"]);
  }, 30_000);

  it("takes the value its page sent later for the newer, where the two arrive the other way round", async () => {
    const s = await getSession(`document-route-order-${Date.now()}`);
    await mutateCode(s, () => PLATE, "write_file main.py");
    // The later one first: the one sent before it is answered at once, and stops nothing.
    const [newer, older] = await Promise.all([length(s.id, 100, 2), length(s.id, 110, 1)]);
    expect(older).toMatchObject({ ok: false, superseded: true });
    expect(newer.ok).toBe(true);
    expect(s.code).toBe(PLATE.replace("length = 80", "length = 100"));
  });
});

describe("the person's own name for a document", () => {
  it("says why the program's own assert refused a value set, and of which slider, in the assert's words: no AssertionError, the document unchanged", async () => {
    const WALLED = py(`assert wall >= 1.2, "the wall would be thinner than 1.2 mm"\nassert length > 2 * wall\nshow(${block("length", 40, "wall")})`, "length = 80  # [20:1:200]\nwall = 2  # [0.4:0.2:4]");
    const s = await getSession(`document-route-limit-${Date.now()}`);
    await mutateCode(s, () => WALLED, "write_file main.py");
    const edit = async (edits: object[]) => (await post(s.id, JSON.stringify({ op: "edit", edits }))).json();
    const thin = await edit([{ op: "set", name: "wall", value: 0.8 }]);
    expect(thin).toMatchObject({ ok: false, limit: { why: "the wall would be thinner than 1.2 mm (line 7)", params: ["wall"] } });
    expect(thin.limit.why).not.toMatch(/AssertionError/);
    expect(s.code).toBe(WALLED);
    // Of two set at once, the one its line names; an assert with no words of its own says what it asks.
    const both = await edit([{ op: "set", name: "length", value: 3 }, { op: "set", name: "wall", value: 1.6 }]);
    expect(both).toMatchObject({ ok: false, limit: { why: "it asks that length > 2 * wall (line 8)" } });
    expect(both.limit.params.sort()).toEqual(["length", "wall"]);
    expect((await edit([{ op: "set", name: "length", value: 3 }, { op: "set", name: "wall", value: 0.6 }])).limit.params).toEqual(["wall"]);
    // A build that fails otherwise says no limit.
    expect((await edit([{ op: "source", code: WALLED.replace("show(", "show(undefined_name + ") }])).limit).toBeUndefined();
  });

  it("is kept on one line as the person's, read back as theirs, and refused where it is none or too long, the name it had staying", async () => {
    const id = `document-route-title-${Date.now()}`;
    const name = async (title: unknown) => {
      const r = await post(id, JSON.stringify({ op: "title", title }));
      return [r.status, (await r.json()).ok];
    };
    expect(await name(" Desk\n foot ")).toEqual([200, true]);
    for (const none of [" \n\t ", "", "x".repeat(61), 7]) expect(await name(none)).toEqual([400, false]);
    await restart();
    const { getSession: again } = await import("../../../../document/session");
    expect(await again(id)).toMatchObject({ title: "Desk foot", titledBy: "person" });
  });
});

describe.skipIf(!!cannotRender())("a page with a document open", () => {
  it("is told when the document is removed, held in memory or not, and reads it again", async () => {
    // The modules as this process has them: a test above starts the process again.
    const { getSession, mutateCode } = await import("../../../../document/session");
    const [{ HANDLERS: document }, { HANDLERS: events }] = await Promise.all([import("./document"), import("./events")]);
    const id = `removed-open-${Date.now()}`;
    const s = await getSession(id);
    await mutateCode(s, () => PLATE, "plate");
    const ac = new AbortController();
    const res = await events.GET({ params: { id }, request: new Request(`http://app.test/api/session/${id}/events`, { signal: ac.signal }) });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    const told: number[] = [];
    // The changes it is told, not where the person's documents stand, which the stream says too (document/listen.ts).
    const readLoop = (async () => {
      let buf = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let cut: number;
        while ((cut = buf.indexOf("\n\n")) !== -1) {
          const data = buf.slice(0, cut).split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trimStart()).join("\n");
          buf = buf.slice(cut + 2);
          if (!data) continue;
          const parsed = JSON.parse(data) as { rev?: number };
          if (typeof parsed.rev === "number") told.push(parsed.rev);
        }
      }
    })();
    try {
      await vi.waitFor(() => expect(told).toEqual([s.rev]));
      // More documents read than the process keeps idle: the page's is no longer held, as a page left open a while finds it.
      for (let i = 0; i < 64; i++) await getSession(`${id}-other-${i}`);
      const removed = await document.DELETE({ params: { id }, request: new Request(`http://app.test/api/session/${id}/document`, { method: "DELETE" }) });
      expect(await removed.json()).toEqual({ ok: true });
      await vi.waitFor(() => expect(told).toEqual([s.rev, expect.any(Number)]));
      expect(told[1]).not.toBe(s.rev);
      // Read again, it is what the id is now: on a machine nobody signs in to, a new, empty document.
      expect((await (await get(id, document)).json()).view).toMatchObject({ code: "", history: [] });
    } finally {
      ac.abort();
      await readLoop;
    }
  });
});

describe("invalid document ids and path traversal", () => {
  it("refuses DELETE on traversal document ids and leaves DOCS and sibling paths intact", async () => {
    const [{ HANDLERS: document }, { removeDocument }, { workspaceDir }, { DOCS }, { NoSuchDocument }] = await Promise.all([
      import("./document"),
      import("../../-remove"),
      import("../../../../commands/workspace"),
      import("../../../../store/store"),
      import("../../../../document/session"),
    ]);
    const canaryInside = join(DOCS, `canary-inside-${Date.now()}.txt`);
    const canaryOutside = join(dirname(DOCS), `canary-${Date.now()}`);
    mkdirSync(DOCS, { recursive: true });
    writeFileSync(canaryInside, "keep-inside");
    mkdirSync(canaryOutside, { recursive: true });
    writeFileSync(join(canaryOutside, "sentinel.txt"), "keep-outside");

    const del = HANDLERS.DELETE;
    const delFresh = document.DELETE;
    try {
      for (const bad of ["..", "%2e%2e", "../../canary", "..%2f..%2fcanary", `../${canaryOutside.split("/").pop()}`]) {
        const encoded = encodeURIComponent(bad);
        const res = await delFresh({ params: { id: bad }, request: new Request(`http://app.test/api/session/${encoded}/document`, { method: "DELETE" }) });
        expect(res.status).toBe(404);
        expect(await res.json()).toEqual({ ok: false, error: "no such document" });
        await expect(removeDocument(bad)).rejects.toThrow(NoSuchDocument);
        expect(() => workspaceDir(bad)).toThrow(NoSuchDocument);
      }
      // Also verify the originally imported route module refuses "%2e%2e" and "..".
      const origRes = await del({ params: { id: ".." }, request: new Request("http://app.test/api/session/%2e%2e/document", { method: "DELETE" }) });
      expect(origRes.status).toBe(404);
      expect(existsSync(canaryInside)).toBe(true);
      expect(existsSync(join(canaryOutside, "sentinel.txt"))).toBe(true);
    } finally {
      rmSync(canaryInside, { force: true });
      rmSync(canaryOutside, { recursive: true, force: true });
    }
  });

  it("refuses GET /api/session/..%2f..%2f/media/<hash> and never reads outside DOCS/blobs", async () => {
    const [{ handleApi }, { harness }, { DOCS }] = await Promise.all([
      import("../../router"),
      import("../../../../agent/agent"),
      import("../../../../store/store"),
    ]);
    const hash = "a".repeat(64);
    const outsideBlob = join(DOCS, hash);
    const parentBlob = join(DOCS, "blobs", hash);
    mkdirSync(dirname(parentBlob), { recursive: true });
    writeFileSync(outsideBlob, "secret-outside");
    writeFileSync(parentBlob, "secret-blobs-root");
    try {
      const res = await handleApi(new Request(`http://app.test/api/session/..%2f..%2f/media/${hash}`));
      expect(res.status).toBe(404);
      expect(await res.text()).not.toContain("secret-");

      // Direct conversation route call with traversal id is also refused.
      const h = await harness();
      const direct = await h.routes.media.GET(new Request(`http://app.test/api/session/..%2f..%2f/media/${hash}`), "../../", hash);
      expect(direct.status).toBe(404);
      expect(await direct.text()).not.toContain("secret-");
    } finally {
      rmSync(outsideBlob, { force: true });
      rmSync(parentBlob, { force: true });
    }
  });
});
