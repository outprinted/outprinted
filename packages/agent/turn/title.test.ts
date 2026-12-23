import { describe, expect, it } from "vitest";
import { titleFromRequest } from "./title";

describe("titleFromRequest", () => {
  it("makes a few words of the first clause, without the asking, the article or a word left dangling, in sentence case", () => {
    expect(titleFromRequest("A wall hook for my bike helmet: a round back plate 60 mm across with two screw holes, and a hook arm sticking out about 70 mm.")).toBe("Wall hook for my bike helmet");
    expect(titleFromRequest("A small box for SD cards, about 60 x 40 x 20 mm, as an assembly: the base and the lid are two separate pieces.")).toBe("Small box for SD cards");
    expect(titleFromRequest("A round stand 40 mm across and 4 mm thick, with a thin upright fin standing on top of it.")).toBe("Round stand 40 mm across");
    expect(titleFromRequest("can you make me a phone stand for my desk?")).toBe("Phone stand for my desk");
    expect(titleFromRequest("(no text; 1 photo of the object attached — name it from what was built)")).toBeNull();
  });
});
