import { describe, expect, it } from "vitest";
import { buildPart } from "../../cad/kind.testing";
import { cannotRender } from "./runner";
import { storeFiles } from "../../store/project";
import { installed } from "../../testing/restart";

// Whether anything renders here is the box's to say, which the plugins answer: installed before it is asked, as the file is collected.
await installed();

const bytes = (s: string) => new TextEncoder().encode(s);

describe.skipIf(cannotRender())("what a build's echoes tell the agent", () => {
  it("passes on the program's own echoes and every warning, and neither a library's chatter nor the values its steps read", async () => {
    const filesId = await storeFiles(
      "echoes-test",
      new Map([
        // A library is a directory of the project; parts.py beside main.py is the program's own.
        ["lib/lib.py", bytes('from build123d import Box\ndef part():\n    echo(lib_version="1.2")\n    echo("WARNING: part() is deprecated, use part2()")\n    echo("height", 3)\n    return Box(1, 1, 1)\n')],
        ["parts.py", bytes('from build123d import Box\ndef plate():\n    echo("plate", 60)\n    return Box(2, 2, 2)\n')],
        ["how-to-print.md", bytes("About {pull_at_tab} N at the tab.\n")],
      ]),
    );
    const said = async (code: string) => {
      const { report, build } = await buildPart({ code, filesId });
      return { values: build!.values, echoes: report.diagnostics.filter((d) => d.code.startsWith("echo")).map((d) => [d.severity, d.message]) };
    };

    const own = await said('from build123d import *\nfrom ocp_vscode import show\nfrom lib.lib import part\nfrom parts import plate\n\n# echo("commented out")\necho(pull_at_tab=4.2)\necho("gap", 0.25)\na = part()\nb = Pos(5, 0, 0) * plate()\nshow(a, b)\n');
    expect(own.echoes).toEqual([
      ["info", 'echo: "gap", 0.25'],
      ["warning", 'echo: "WARNING: part() is deprecated, use part2()"'],
      ["info", 'echo: "plate", 60'],
    ]);
    // The steps still read every value by name, the library's too.
    expect(own.values).toEqual({ pull_at_tab: 4.2, lib_version: "1.2" });

    // A program that echoes nothing of its own still hears the library's warning, and only that.
    expect((await said("from ocp_vscode import show\nfrom lib.lib import part\n\nshow(part())\n")).echoes).toEqual([["warning", 'echo: "WARNING: part() is deprecated, use part2()"']]);
  });

  it("tells the first hundred of what an echo in a loop says, and how many lines more, of a program that echoes 200,000", async () => {
    const { report } = await buildPart({ code: 'from build123d import *\nfrom ocp_vscode import show\n\nfor i in range(200000):\n    echo("i", i)\nshow(Box(10, 10, 10))\n' });
    const echoes = report.diagnostics.filter((d) => d.code === "echo").map((d) => d.message);
    expect([report.ok, echoes.length, echoes.slice(0, 2), echoes.at(-1)]).toEqual([true, 101, ['echo: "i", 0', 'echo: "i", 1'], "echo: 199,900 more lines, not listed"]);
  });

  it("tells 2,000 characters of an echo of a long string, and its steps read it whole", async () => {
    const { report, build } = await buildPart({ code: 'from build123d import *\nfrom ocp_vscode import show\n\necho("x" * 100000)\necho(label="y" * 100000)\nshow(Box(10, 10, 10))\n' });
    expect([report.diagnostics.filter((d) => d.code === "echo").map((d) => d.message), build!.values]).toEqual([[`echo: "${"x".repeat(1999)}…`, `echo: label = "${"y".repeat(1991)}…`], { label: "y".repeat(100_000) }]);
  });
});
