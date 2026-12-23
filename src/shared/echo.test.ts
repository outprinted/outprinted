import { describe, expect, it } from "vitest";
import { echoedValues, echoLine, echoValue } from "./echo";

describe("what a build echoes by name", () => {
  it("reads the values a program echoes by name, and says why of each name it echoes that it cannot read", () => {
    // Each argument's name, where it has one, and its value in JSON echo form (with fallback for unescaped quotes).
    const line = (...args: Array<[string | undefined, string]>) => echoLine(args.map(([name, raw]) => (name ? { name, raw } : { raw })), true);
    expect(
      echoedValues(
        [
          line(["pull_at_tab", '"4.2 N"']),
          line(["pairs", "3"], ["glued", "false"]),
          line(["note", '"a, b [c]"'], ["size", "[1, 2]"], ["gap", "0.25"]),
          line([undefined, '"just words"']),
          line(["cut", '"one \\"long\\" piece"'], ["win", '"C:\\\\Users\\\\a"'], ["legacy", '"one "raw" piece"']),
          line(["pairs", "7"]),
          line(["nothing", "undef"]),
          line(["bom", '"M3 screw"'], ["have", "true"], ["url", '"https://shop.example/m3"']),
          line([undefined, '"Pull:"'], ["pull", "4.2"]),
          line(["ratio", "inf"], ["size", "2"]),
          line(["pin_entry", "[-62.5, -38.2, 21]"], ["corner", "[1, 2, inf]"]),
          line(["pin_entry", "[0, 0, 0]"]),
        ],
        // As a reader of the echoes declares with them: the BOM's bought parts.
        new Set(["bom", "have", "url"]),
      ),
    ).toEqual({
      values: { pull_at_tab: "4.2 N", pairs: 3, glued: false, note: "a, b [c]", gap: 0.25, cut: 'one "long" piece', win: "C:\\Users\\a", legacy: 'one "raw" piece', size: 2 },
      // Three numbers in brackets are a point, which only a picture reads, the first one echoed kept.
      points: { pin_entry: [-62.5, -38.2, 21] },
      // size, a list at first, is read the second time; a debug echo's words never become a value.
      unread: { nothing: "undef", pull: "echoed beside an argument with no name", ratio: "inf, not a number", corner: "a list" },
    });
    expect(echoValue(JSON.stringify('say "hi"'))).toBe('say "hi"');
    expect(echoValue(JSON.stringify("C:\\Users\\a"))).toBe("C:\\Users\\a");
  });
});
