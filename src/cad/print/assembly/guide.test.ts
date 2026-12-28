import { describe, expect, it } from "vitest";
import { deleteDocument, getSession, mutateCode, setTitle } from "../../../document/session";
import { cannotRender } from "../../../engine/build/runner";
import { installed } from "../../../testing/restart";
import { py } from "../../build123d/programs.testing";
import { assemblyGuideOf } from "./guide";

await installed();

describe.skipIf(cannotRender())("progressive HLR assembly guide", () => {
  it("renders progressive HLR step SVGs with exploded() pull vectors, grey prior parts, dashed trails, lettered balloons, 1:1 screw silhouettes, and inferred tools", async () => {
    const id = `guide-${Date.now()}`;
    const s = await getSession(id);
    try {
      await setTitle(s, "Spool Holder");
      await mutateCode(
        s,
        () =>
          py(`base = Box(80, 40, 6)
base.label = "Base plate"
upright_l = Pos(-25, 0, 23) * Box(8, 24, 40)
upright_l.label = "Upright"
upright_r = Pos(25, 0, 23) * Box(8, 24, 40)
upright_r.label = "Upright"
screws = fastener(
    "shcs",
    "M4",
    16,
    [Pos(-25, -6, 0), Pos(-25, 6, 0), Pos(25, -6, 0), Pos(25, 6, 0)],
    price=6.99,
    pack=20,
    url="https://shop.example/m4x16",
)
def exploded():
    upright_l.location = Pos(0, 0, 24) * upright_l.location
    upright_r.location = Pos(0, 0, 24) * upright_r.location
    screws.location = Pos(0, 0, -24) * screws.location
show(Compound(children=[base, upright_l, upright_r, screws]))`),
        "build spool holder",
      );

      expect(s.report?.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
      const guide = await assemblyGuideOf(s);
      expect(guide).not.toBeNull();
      expect(guide && "refused" in guide ? guide.refused : null).toBeNull();
      if (!guide || "refused" in guide) return;

      expect(guide.title).toBe("Spool Holder");
      expect(guide.items.map((i) => [i.letter, i.name, i.kind, i.count])).toEqual([
        ["A", "Base plate", "printed", 1],
        ["B", "Upright", "printed", 2],
        ["C", "M4x16 SHCS", "bought", 4],
      ]);
      const screwItem = guide.items.find((i) => i.letter === "C")!;
      expect(screwItem.trueSizeSvg).toContain('width="25mm"');
      expect(guide.tools.map((t) => t.name)).toContain("3 mm hex key");
      expect(guide.steps).toHaveLength(2);
      expect(guide.steps[0]!.svg).toContain('class="new-parts"');
      expect(guide.steps[0]!.svg).toContain('class="trails"');
      expect(guide.steps[1]!.svg).toContain('class="prior-parts"');
      expect(guide.steps[1]!.svg).toContain('stroke-dasharray="5 4"');
      expect(guide.steps[1]!.svg).toContain(">C</text>");
    } finally {
      await deleteDocument(id);
    }
  });

  it("fits heat-set inserts into their host piece before joining printed parts and excludes mid-print pause hardware", async () => {
    const id = `guide-inserts-${Date.now()}`;
    const s = await getSession(id);
    try {
      await setTitle(s, "Two-Part Case");
      await mutateCode(
        s,
        () =>
          py(`body = Box(60, 40, 12, align=(Align.CENTER, Align.CENTER, Align.MIN))
body.label = "Body"
lid = Pos(0, 0, 12) * Box(60, 40, 4, align=(Align.CENTER, Align.CENTER, Align.MIN))
lid.label = "Lid"
inserts = heat_set_insert("M3", [Pos(-20, 0, 6), Pos(20, 0, 6)])
magnet = hardware(Pos(0, 0, 4) * Cylinder(3, 2), "Embedded magnet", after=False)
screws = fastener("shcs", "M3", 8, [Pos(-20, 0, 16), Pos(20, 0, 16)])
show(Compound(children=[body, lid, inserts, magnet, screws]))`),
        "build case with inserts and embedded magnet",
      );

      expect(s.report?.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
      const guide = await assemblyGuideOf(s);
      expect(guide && !("refused" in guide)).toBe(true);
      if (!guide || "refused" in guide) return;

      // Embedded print-pause magnet (after=False -> bought=True) is omitted from post-print assembly.
      expect(guide.items.map((i) => i.name)).not.toContain("Embedded magnet");
      // Step 1 presses heat-set inserts into Body BEFORE Step 2 mates Lid onto Body.
      expect(guide.steps.map((st) => st.title)).toEqual([
        "Press in 2 × M3 Heat-Set Insert into Body",
        "Fit Lid onto Body",
        "Fasten with 2 × M3x8 SHCS",
      ]);
      expect(guide.tools.map((t) => t.name)).toContain("Soldering iron & insert tip");
      expect(guide.tools.map((t) => t.name)).toContain("2.5 mm hex key");
    } finally {
      await deleteDocument(id);
    }
  });

  it("omits a fixed horizontal desk host from the assembly guide kit items while keeping step drawings valid", async () => {
    const id = `guide-fixed-host-${Date.now()}`;
    const s = await getSession(id);
    try {
      await setTitle(s, "Desk Mount");
      await mutateCode(
        s,
        () =>
          py(`desk = hardware(Pos(-35, 0, 14) * Box(70, 70, 28), "Bamboo desk edge", have=True, fixed=True)
mount = Pos(-10, 0, -4) * Box(50, 30, 8)
mount.label = "Headphone mount"
screw = hardware(Pos(-15, 0, 2) * Cylinder(2, 16), "3.5 x 16 mm wood screw")
build_step("Fit the mount under the desk", mount, desk)
build_step("Drive the wood screw", screw, tool="screwdriver")
show(Compound(children=[mount, desk, screw]))`),
        "desk mount with fixed desk host",
      );
      const guide = await assemblyGuideOf(s);
      expect(guide && !("refused" in guide)).toBe(true);
      if (!guide || "refused" in guide) return;
      expect(guide.items.map((i) => i.name)).not.toContain("Bamboo desk edge");
      expect(guide.items.map((i) => i.name)).toContain("Headphone mount");
      expect(guide.items.map((i) => i.name)).toContain("3.5 x 16 mm wood screw");
      expect(guide.steps.every((st) => st.svg.includes("<svg"))).toBe(true);
    } finally {
      await deleteDocument(id);
    }
  });
});
