import { describe, expect, it } from "vitest";
import { cannotRender } from "../../engine/build/runner";
import { installed } from "../../testing/restart";
import type { CadReport, CadView } from "../shared";

await installed();

/**
 * A two-piece build123d assembly (red base + yellow pin standing on it):
 * measured as an assembly of its two pieces in their own colors, pulled apart
 * with the pin up and base down, keeping objects until STEP/3MF/STL export is
 * asked for, and passing CAD completion checks.
 */
const PINNED_BASE = (tag = "") => `from build123d import *
from ocp_vscode import show
${tag ? `# ${tag}\n` : ""}base = Box(25.4, 25.4, 6.35, align=(Align.CENTER, Align.CENTER, Align.MIN))
base.label = "base"
base.color = Color("#d93333")
pin = Pos(0, 0, 6.35) * Cylinder(3.175, 12.7, align=(Align.CENTER, Align.CENTER, Align.MIN))
pin.label = "pin"
pin.color = Color("#e5cc19")
show(base, pin)
`;
const id = `exact-${Date.now()}`;

describe.skipIf(!!cannotRender())("an exact build", () => {
  it("builds a two-piece assembly by labels and colors, pulls apart, exports STEP/3MF/STL on demand, and passes checks", { timeout: 120_000 }, async () => {
    const session = await import("../../document/session");
    const { getBlob } = await import("../../store/blobs");
    const { exportFile } = await import("../../engine/output/export");
    const { cadAfterRead, unmetOf } = await import("../read");
    const { explodeView } = await import("../explode");
    const s = await session.newDocument(id);
    const report = (await session.mutateCode(s, () => PINNED_BASE(id), "a pinned base", { filesId: null })) as CadReport;

    // Measured in millimeters, as an assembly of its two pieces, in their own colors.
    const base = 25.4 * 25.4 * 6.35, pin = Math.PI * 3.175 ** 2 * 12.7;
    expect([report.ok, report.colors]).toEqual([true, ["#d93333", "#e5cc19"]]);
    expect(report.volume! / (base + pin)).toBeCloseTo(1, 2);
    expect(report.diagnostics.filter((d) => d.severity !== "info")).toEqual([]);

    // Its pieces, by their labels, once a read of it has made them; pulled apart, the pin up and the base down.
    await new Promise<void>((done) => void cadAfterRead(s, done));
    expect(((await session.viewOf(s)) as CadView).pieces).toEqual(["base", "pin"]);
    expect(((await session.viewOf(s)) as CadView).explode).toEqual({ min: 0, max: 100, step: 1, value: 0 });
    const view = (await explodeView(s))!;
    expect(view.map.names).toEqual(["base", "pin"]);
    expect([Math.sign(view.map.vectors[0][2]), Math.sign(view.map.vectors[1][2])]).toEqual([-1, 1]);

    // The build keeps its objects alone — neither STEP nor 3MF until one is asked for; exporting STEP writes and keeps it.
    const key = s.shown!.output;
    expect([!!(await getBlob(`outputs/${key}.objects`)), !!(await getBlob(`outputs/${key}.step`)), !!(await getBlob(`outputs/${key}.3mf`))]).toEqual([true, false, false]);
    const step = (await exportFile(s, "step")) as { body: ReadableStream | Uint8Array; contentType: string };
    expect(step.contentType).toBe("model/step");
    const stepBytes = new Uint8Array(await new Response(step.body as BodyInit).arrayBuffer());
    expect(Buffer.from(stepBytes.subarray(0, 14)).toString("ascii")).toBe("ISO-10303-21;\n");
    expect(!!(await getBlob(`outputs/${key}.step`))).toBe(true);

    // Exported as the 3MF of its pieces, each an object named for it, and as an STL of both.
    const threemf = await exportFile(s, "3mf");
    const text = await new Response((threemf as { body: ReadableStream | Uint8Array }).body as BodyInit).arrayBuffer();
    const { read3MF } = await import("../../engine/build/standin.testing");
    expect((await read3MF(new Uint8Array(text))).map((o) => o.name)).toEqual(["base", "pin"]);
    expect(await exportFile(s, "stl")).toMatchObject({ contentType: "model/stl" });

    // Nothing stands between it and handover.
    expect((await unmetOf(s)).faults).toEqual([]);
  });

  it("is pulled apart for an ask in the middle of the same pulling apart made ahead of it, which the ask ends", { timeout: 120_000 }, async () => {
    const session = await import("../../document/session");
    const { ahead } = await import("../../engine/build/ahead");
    const { objects } = await import("../mesh/names");
    const { assembly: cadAssembly } = await import("../ops");
    const s = await session.newDocument(`${id}-ahead`);
    await session.mutateCode(s, () => PINNED_BASE(`${id}-ahead`), "a pinned base", { filesId: null });
    const assembly = () => cadAssembly(objects(s.shown!.output), [-1, -1], null, null, null, { layer: 0.2, material: "PLA" });
    // Made ahead of an ask, then ended, as an ask ends what was made ahead of it.
    const ended = new AbortController();
    void ahead(ended.signal, assembly).catch(() => undefined);
    ended.abort();
    expect((await assembly())?.pieces.map((p) => p.name)).toEqual(["base", "pin"]);
  });

  it("says its pieces after a read though it is pulled apart by hand while they are worked out", { timeout: 120_000 }, async () => {
    const session = await import("../../document/session");
    const { ahead } = await import("../../engine/build/ahead");
    const { cadAfterRead } = await import("../read");
    const { explodeView } = await import("../explode");
    const s = await session.newDocument(`${id}-pressed`);
    await session.mutateCode(s, () => PINNED_BASE(`${id}-pressed`), "a pinned base", { filesId: null });
    let said = 0;
    const read = ahead(new AbortController().signal, () => cadAfterRead(s, () => said++));
    await Promise.all([read, explodeView(s)]);
    expect(((await session.viewOf(s)) as CadView).pieces).toEqual(["base", "pin"]);
    expect(said).toBe(1);
  });

  it('maps the fit against bought = "after" hardware, and says each two at their tightest by name', { timeout: 120_000 }, async () => {
    const session = await import("../../document/session");
    const { viewSheet } = await import("../sheet");
    const program = (gap: number) => `from build123d import *
from ocp_vscode import show
holder = Box(30, 30, 10, align=(Align.CENTER, Align.CENTER, Align.MIN)) - Pos(0, 0, 2) * Box(12, 12, 10, align=(Align.CENTER, Align.CENTER, Align.MIN))
holder.label = "holder"
holder.color = Color("#7d8692")
module = Pos(0, 0, 2.2) * Box(${(12 - 2 * gap).toFixed(2)}, ${(12 - 2 * gap).toFixed(2)}, 8, align=(Align.CENTER, Align.CENTER, Align.MIN))
module.label = "module"
module.color = Color("#1d6fd8")
module.bought = "after"
show(Compound(children=[holder, module], label="fit_test"))

def printed():
    holder.location = Pos(60, 0, 0) * holder.location
`;
    const clearDoc = await session.newDocument(`${id}-fit-clear`);
    const rClear = await session.mutateCode(clearDoc, () => program(0.25), "clear fit", { filesId: null });
    expect(rClear.ok, rClear.error).toBe(true);
    const clearSheet = await viewSheet(clearDoc, { fitMap: true });
    expect(clearSheet && typeof clearSheet === "object").toBe(true);
    if (clearSheet && typeof clearSheet === "object") {
      expect(clearSheet.dataUrl).toMatch(/^data:image\/png;base64,/);
      // The module stands 0.2 mm over the pocket's floor and 0.25 mm in from its walls.
      expect(clearSheet.notes).toEqual([
        "fit map against bought hardware, each two within 0.5 mm at their tightest:",
        expect.stringMatching(/^holder is 0\.2 mm from module at \(-?[\d.]+, -?[\d.]+, 2\)$/),
        expect.stringMatching(/^surface area by gap: 0 mm² interfering \(red, < -0\.02 mm\) · 0 mm² touching/),
      ]);
    }

    const hitDoc = await session.newDocument(`${id}-fit-hit`);
    const rHit = await session.mutateCode(hitDoc, () => program(-0.5), "interfering fit", { filesId: null });
    expect(rHit.ok, rHit.error).toBe(true);
    const hitSheet = await viewSheet(hitDoc, { fitMap: true });
    expect(hitSheet && typeof hitSheet === "object").toBe(true);
    if (hitSheet && typeof hitSheet === "object") {
      expect(hitSheet.dataUrl).toMatch(/^data:image\/png;base64,/);
      expect(hitSheet.notes?.[1]).toMatch(/^holder is 0\.5 mm inside module at \(/);
      expect(hitSheet.notes?.join("\n")).not.toContain(" 0 mm² interfering");
    }
    // A fit is read in use, whatever the print layout moves the holder away from.
    expect(await viewSheet(hitDoc, { fitMap: true, printed: true })).toEqual(hitSheet);
  });

  it("finds a bought part through solid plastic and one buried in it, however coarsely the plastic is faceted", { timeout: 120_000 }, async () => {
    const session = await import("../../document/session");
    const { viewSheet } = await import("../sheet");
    // A screw through a plate with no hole for it: the plate's top and bottom are two triangles each, whose middles lie 9 mm off.
    const program = (marked = "") => `from build123d import *
from ocp_vscode import show
plate = Box(60, 40, 5, align=(Align.CENTER, Align.CENTER, Align.MIN))
plate.label = "plate"
screw = Pos(0, 0, -2) * Cylinder(1.5, 10, align=(Align.CENTER, Align.CENTER, Align.MIN))
screw.label = "screw"
screw.bought = True
${marked}
block = Pos(80, 0, 0) * Box(30, 30, 6, align=(Align.CENTER, Align.CENTER, Align.MIN))
block.label = "block"
magnet = Pos(80, 0, 2) * Cylinder(3, 2, align=(Align.CENTER, Align.CENTER, Align.MIN))
magnet.label = "magnet"
magnet.bought = True
show(Compound(children=[plate, screw, block, magnet], label="fits"))
`;
    const doc = await session.newDocument(`${id}-fit-through`);
    expect((await session.mutateCode(doc, () => program(), "through", { filesId: null })).ok).toBe(true);
    const sheet = await viewSheet(doc, { fitMap: true });
    if (!sheet || typeof sheet !== "object") throw new Error(`no fit map: ${sheet}`);
    expect(sheet.notes?.slice(0, 3)).toEqual([
      "fit map against bought hardware, each two within 0.5 mm at their tightest:",
      "magnet lies wholly inside block at (80, 0, 3), 2 mm under its surface, with no room made for it",
      expect.stringMatching(/^plate is 1\.[2-5]\d* mm inside screw at \(-?0(\.[0-4])?, -?0(\.[0-4])?, (0|5)\)$/),
    ]);
    expect(sheet.notes?.at(-1)).not.toMatch(/^surface area by gap: 0 mm² interfering/);
    // Marked a press fit, the screw goes in by design, as the program says.
    expect((await session.mutateCode(doc, () => program("screw.press_fit = True"), "pressed", { filesId: null })).ok).toBe(true);
    const pressed = await viewSheet(doc, { fitMap: true });
    if (!pressed || typeof pressed !== "object") throw new Error(`no fit map: ${pressed}`);
    expect(pressed.notes?.[2]).toMatch(/^plate is 1\.[2-5]\d* mm inside screw at \(.*\), a press fit as marked$/);
  });

  it("pictures the print layout with the hardware the print closes over, and says what it draws", { timeout: 120_000 }, async () => {
    const session = await import("../../document/session");
    const { viewSheet } = await import("../sheet");
    // A lid over a base with a magnet in its top, and a stand fitted once they are printed: printed() lays the lid beside the base.
    const program = ({ magnet, stand = "", laid = true }: { magnet: string; stand?: string; laid?: boolean }) => `from build123d import *
from ocp_vscode import show
low = (Align.CENTER, Align.CENTER, Align.MIN)
base = Box(30, 30, 10, align=low) - Pos(0, 0, 8) * Box(13, 13, 2, align=low)
base.label = "base"
base.color = Color("#7d8692")
magnet = Pos(0, 0, 8) * Box(12, 12, 1.8, align=low)
magnet.label = "magnet"
magnet.color = Color("#d93333")
magnet.bought = ${magnet}
lid = Pos(0, 0, 10) * Box(30, 30, 3, align=low)
lid.label = "lid"
lid.color = Color("#e5cc19")
parts = [base, lid, magnet]
${stand}
show(Compound(children=parts, label="box"))
${laid ? "\ndef printed():\n    lid.location = Pos(50, 0, 13) * Rot(180, 0, 0) * lid.location\n" : ""}`;
    const built = async (name: string, code: string) => {
      const doc = await session.newDocument(`${id}-${name}`);
      const r = await session.mutateCode(doc, () => code, name, { filesId: null });
      expect(r.ok, r.error).toBe(true);
      return async (o: Parameters<typeof viewSheet>[1]) => {
        const sheet = await viewSheet(doc, { views: ["isometric"], ...o });
        if (!sheet || typeof sheet === "string") throw new Error(String(sheet));
        return sheet;
      };
    };
    const look = await built("laid", program({ magnet: "True", stand: 'stand = Pos(0, 40, 0) * Box(10, 10, 20, align=low)\nstand.label = "stand"\nstand.bought = "after"\nparts.append(stand)' }));
    const bed = await look({ printed: true });
    expect(bed.shows).toBe("isometric; in printed() bed layout");
    // As where the magnet is printed and there is no stand: the stand is in no print.
    const sealed = await look({ printed: true, hardware: true });
    expect(sealed.dataUrl).toBe((await (await built("all-printed", program({ magnet: "False" })))({ printed: true })).dataUrl);
    expect(sealed.dataUrl).not.toBe(bed.dataUrl);
    expect(sealed.shows).toBe("isometric; with bought hardware the print closes over drawn; in printed() bed layout");
    const apart = await look({ printed: true, apart: true });
    expect([apart.dataUrl, apart.shows]).toEqual([bed.dataUrl, "isometric; nothing pulled apart: the pieces lie as they print; in printed() bed layout"]);
    expect((await look({ printed: true, hardware: true, pieces: ["base"] })).shows).toBe("isometric; in printed() bed layout; isolated pieces: base");
    // With no printed(), a part prints as it is built.
    const plain = await built("as-built", program({ magnet: '"after"', laid: false }));
    const [asBuilt, asPrinted] = [await plain({}), await plain({ printed: true, hardware: true })];
    expect([asPrinted.dataUrl, asPrinted.shows]).toEqual([asBuilt.dataUrl, "isometric; no bought hardware the print closes over to draw; as built, which is how it prints: no printed() lays it out"]);
  });

  it("supports built-in assembly helpers, hardware-only motions, and coarser bought-hardware tessellation", { timeout: 120_000 }, async () => {
    const session = await import("../../document/session");
    const { readObjects } = await import("../mesh/objects.testing");
    const { getBlob } = await import("../../store/blobs");
    const { treeMotions } = await import("./tree");
    const code = `from build123d import *
from ocp_vscode import show

@cached_part
def rotor(radius=12.0):
    return Cylinder(radius, 3, align=(Align.CENTER, Align.CENTER, Align.MIN))

printed_cyl = Cylinder(12.0, 3, align=(Align.CENTER, Align.CENTER, Align.MIN))
printed_cyl.label = "printed_cyl"
plate = Pos(0, 0, -4) * Box(40, 20, 4, align=(Align.CENTER, Align.CENTER, Align.MIN))
hole_d = clearance_hole("M3")
ins_d, ins_depth = insert_hole("M3", variant="Short")
plate = plate - Pos(-12, 0, -2) * Cylinder(hole_d / 2, 6) - Pos(12, 0, -4) * Cylinder(ins_d / 2, ins_depth, align=(Align.CENTER, Align.CENTER, Align.MIN))
plate.label = "plate"

bought_cyl = hardware(Pos(30, 0, 0) * rotor(12.0), "bought_cyl", finish="metal")
bolt = fastener("shcs", "M3", 8, Pos(-12, 0, 0), label="m3_bolt")
ins = heat_set_insert("M3", Pos(12, 0, -4), variant="Short", label="m3_insert")
lead = cable([(0, 0, 2), (10, 5, 2), (20, 0, 2)], 1.2, label="lead")
flat = ribbon([(0, -6, 2), (10, -6, 2), (20, -6, 2)], 1.0, ["#d32f2f", "#202020"], ["5V", "GND"], 1.3, (0, 1, 0), label="flat")
assert cable_length([(0, 0, 0), (3, 4, 0)]) == 5.0

show(Compound(children=[plate, printed_cyl, bought_cyl, bolt, ins, lead, flat], label="kit"))

def spin_rotor(angle):  # [0:360]
    spin_about(bought_cyl, (30, 0, 0), (0, 0, 1), angle)
`;
    const doc = await session.newDocument(`${id}-helpers`);
    const report = (await session.mutateCode(doc, () => code, "assembly helpers", { filesId: null })) as CadReport;
    expect(report.ok, report.error).toBe(true);

    const view = (await session.viewOf(doc)) as CadView;
    expect(view.panel.moves).toBe(true);
    expect(view.parts?.some((p) => p.kind === "bought" && p.name === "m3_bolt")).toBe(true);
    expect(view.parts?.some((p) => p.kind === "bought" && p.name === "m3_insert")).toBe(true);

    // Motion moves only bought hardware -> flagged hardwareOnly so UI auto-enables Hardware on Play.
    expect(treeMotions(doc)[0]?.hardwareOnly).toBe(true);

    // Bought curved solid uses coarser tessellation than the identical printed curved solid.
    const blob = await getBlob(`outputs/${doc.shown!.output}.objects`);
    const objs = readObjects(blob!)!;
    const printedObj = objs.find((o) => o.name === "printed_cyl")!;
    const boughtObj = objs.find((o) => o.name === "bought_cyl")!;
    expect(boughtObj.mesh.count).toBeLessThan(printedObj.mesh.count);
  });
});
