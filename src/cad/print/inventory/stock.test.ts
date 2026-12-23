import { describe, expect, it } from "vitest";
import { amountOf } from "./stock";

describe("the inventory's lines", () => {
  it("read an amount as it is typed: an exact count, or nothing for some", () => {
    expect(amountOf(" 10 ")).toEqual({ n: 10 });
    expect(amountOf("")).toBeUndefined();
    for (const not of ["lots", "> 10", "10+", "-3", "2.5", "10 pcs"]) expect(amountOf(not), not).toBeNull();
  });
});
