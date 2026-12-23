import { describe, expect, it } from "vitest";
import { buildPart } from "../../kind.testing";
import { cannotRender } from "../../../engine/build/runner";
import { installed } from "../../../testing/restart";
import { block, py } from "../../build123d/programs.testing";

await installed();

describe.skipIf(cannotRender())("the parts to buy of a build", () => {
  it("counts each bought part as often as the program places it, a part the person has apart, links each to the first page given for it, none where it gives undef, and tells the agent the count", async () => {
    const code = py(`def screw_hole():
    echo(bom="M3×10 socket head screw, ISO 4762", url="https://shop.example/item/4762.html?sku=10")
    return Pos(0, 0, 2.5) * Cylinder(1.7, 7)

plate = ${block(60, 20, 5)}
for x in range(10, 47, 12):
    plate = plate - Pos(x, 10, 0) * screw_hole()
if False:
    screw_hole()
echo(bom="magnet 6×3, N52")
echo(url="https://shop.example/magnet", bom="magnet 6×3, N52")
echo(bom="magnet 6×3, N52", url="https://other.example/magnet")
echo(bom="magnet 6×3, N52", have=True)
echo(bom="shower head washer, 23 × 15 × 3.5 mm", have=True)
# A page found for the M4 nut only: at this size the nut is declared with no link.
nut = 3
echo(bom=f"M{nut} hex nut", url="https://shop.example/m4-nut" if nut == 4 else None)
echo("plate", 60)
show(plate)`);
    const { report, build } = await buildPart({ code });
    expect(build!.read.bought).toEqual([
      { name: "M3×10 socket head screw, ISO 4762", count: 4, url: "https://shop.example/item/4762.html?sku=10" },
      // Linked by its second declaration, the first to give a page; the third, with another page, still counts.
      { name: "magnet 6×3, N52", count: 3, url: "https://shop.example/magnet" },
      { name: "magnet 6×3, N52", count: 1, have: true },
      { name: "shower head washer, 23 × 15 × 3.5 mm", count: 1, have: true },
      { name: "M3 hex nut", count: 1 },
    ]);
    expect(report.diagnostics.filter((d) => d.code === "bom-declaration").map((d) => [d.severity, d.message])).toEqual([
      ["warning", expect.stringMatching(/^echo: bom = .*other\.example.* gives magnet 6×3, N52 another url than its first declaration, https:\/\/shop\.example\/magnet, which the BOM links/)],
    ]);
    expect(report.diagnostics.filter((d) => d.code === "echo").map((d) => d.message)).toEqual(['echo: "plate", 60']);
    expect(report.diagnostics.find((d) => d.code === "bought")).toMatchObject({
      category: "tally",
      severity: "info",
      message:
        'bought: 4× M3×10 socket head screw, ISO 4762 (https://shop.example/item/4762.html?sku=10); 3× magnet 6×3, N52 (https://shop.example/magnet); 1× M3 hex nut · have: 1× magnet 6×3, N52; 1× shower head washer, 23 × 15 × 3.5 mm',
    });
  });

  it("takes have as a condition is taken, in any order, and warns of each line that tries to declare a part and does not", async () => {
    const code = py(`echo(bom="magnet 6×3", have=1)
echo(have=True, bom="shower head washer")
echo(bom="1/4 inch bolt", have=0)
echo(bom="magnet 6×3", qty=4)
echo(bom=3)
echo(bom=["M3", "M4"])
echo("bom", "M3 screw")
for _ in range(2):
    echo(bom="  ")
echo(bom="M3 screw", url="aliexpress.com/item/1005.html")
echo(bom="M3 screw", url="javascript:alert(1)")
echo(bom="M3 screw", url=3)
show(${block(1)})`);
    const { report, build } = await buildPart({ code });
    expect(build!.read.bought).toEqual([
      { name: "magnet 6×3", count: 1, have: true },
      { name: "shower head washer", count: 1, have: true },
      { name: "1/4 inch bolt", count: 1 },
    ]);
    const warned = report.diagnostics.filter((d) => d.code === "bom-declaration");
    expect(warned.every((d) => d.severity === "warning")).toBe(true);
    expect(warned.map((d) => d.message.replace(/ declares no part.*?:/, " —"))).toEqual([
      expect.stringMatching(/^echo: bom = "magnet 6×3", qty = 4 — it gives qty besides bom, have, url, price and pack/),
      expect.stringMatching(/^echo: bom = 3 — bom is 3, not the part's name/),
      expect.stringMatching(/^echo: bom = \["M3", "M4"\] — bom is \["M3", "M4"\], not the part's name/),
      expect.stringMatching(/^echo: "bom", "M3 screw" — "bom" is an unnamed word/),
      expect.stringMatching(/^echo: bom = " {2}" — bom names no part.*\(×2\)$/),
      // A link the BOM would open is a web page's: not a bare domain, and never a script.
      expect.stringMatching(/^echo: bom = "M3 screw", url = "aliexpress\.com\/item\/1005\.html" — url "aliexpress\.com\/item\/1005\.html" is not a web page's address/),
      expect.stringMatching(/^echo: bom = "M3 screw", url = "javascript:alert\(1\)" — url "javascript:alert\(1\)" is not a web page's address/),
      expect.stringMatching(/^echo: bom = "M3 screw", url = 3 — url is 3, not the address of the part's page/),
    ]);
    // None of it is a value for the steps.
    expect(build!.values).toEqual({});
  });

});
