import { describe, expect, it } from "vitest";
import type { PanelParam, ParamValue } from "../../shared/types";
import { controlOf } from "./controls";

const param = (value: string | number | boolean, more: Partial<PanelParam> = {}): PanelParam => ({
  name: "x",
  group: "",
  line: 1,
  heading: "Lid",
  value: { kind: typeof value === "boolean" ? "bool" : typeof value, value } as ParamValue,
  ...more,
});
const choice = (value: string, ...options: string[]) => param(value, { options: options.map((o) => ({ value: o, label: o })) });
const count = (value: number, min: number, max: number, more: Partial<PanelParam> = {}) => param(value, { declared: true, slider: { min, max, step: 1 }, ...more });
/** A control in a line: what it is, and the values it offers. */
const said = (p: PanelParam) => {
  const c = controlOf(p);
  if (c.as === "switch") return `switch ${c.is ? "on" : "off"}${c.says ? ` (${c.says})` : ""}`;
  return "offers" in c ? `${c.as} ${c.offers.map((o) => `${o.label}${o.unbuilt ? "!" : ""}`).join("|")}` : c.as;
};

describe("the control of a parameter", () => {
  it("is a switch for on or off, and for nothing or one thing, which it names where the word says more than on", () => {
    expect(said(param(true))).toBe("switch on");
    expect(said(choice("none", "none", "inside"))).toBe("switch off (inside)");
    expect(said(choice("inside", "inside", "none"))).toBe("switch on (inside)");
    expect(said(choice("yes", "no", "yes"))).toBe("switch on");
    const magnets = param(6, { options: [{ value: 0, label: "None" }, { value: 6, label: "6 mm" }] });
    expect(controlOf(magnets)).toEqual({ as: "switch", on: { kind: "number", value: 6 }, off: { kind: "number", value: 0 }, is: true, says: "6 mm" });
  });

  it("is a choice's few values side by side, and a menu of many or long ones", () => {
    expect(said(choice("matte", "matte", "glossy"))).toBe("segments matte|glossy");
    expect(said(choice("a", "a", "b", "c", "d", "e"))).toBe("menu a|b|c|d|e");
    expect(said(choice("countersunk", "countersunk", "counterbored", "through-hole"))).toBe("menu countersunk|counterbored|through-hole");
    // One set by hand to what the choice does not offer: a menu says so by showing none of them, a switch or a segment would say another.
    expect(said(choice("outside", "none", "inside"))).toBe("menu none|inside");
  });

  it("is a small count's numbers side by side, one the range check could not build marked, and a size's or a guessed range's own field", () => {
    expect(said(count(2, 1, 4))).toBe("segments 1|2|3|4");
    expect(said(count(2, 0, 6))).toBe("field");
    expect(said(count(2, 1, 4, { unit: "mm" }))).toBe("field");
    expect(said(count(2, 1, 4, { declared: undefined }))).toBe("field");
    expect(said(count(7, 1, 4))).toBe("field");
    expect(said(count(2, 1, 4, { slider: { min: 1, max: 4, step: 0.5 } }))).toBe("field");
    expect(said(count(2, 1, 4, { check: { ok: false, text: "", dead: false, outside: false, track: { built: [1, 3], swept: [1, 4] } } }))).toBe("segments 1|2|3|4!");
  });
});
