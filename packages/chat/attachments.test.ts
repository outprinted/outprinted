import { describe, expect, it } from "vitest";
import { insertLabels, withoutLabel } from "./attachments";

describe("an attachment's name in the text being written", () => {
  it("goes in at the cursor, spaced from the words around it, with the cursor after it", () => {
    expect(insertLabels("", 0, ["[Image #1]"])).toEqual({ text: "[Image #1] ", caret: 11 });
    expect(insertLabels("make the handle like", 20, ["[Image #2]"])).toEqual({ text: "make the handle like [Image #2] ", caret: 32 });
    expect(insertLabels("like  please", 5, ["[Image #1]", "[Video #1]"])).toEqual({ text: "like [Image #1] [Video #1] please", caret: 26 });
    expect(insertLabels("like,please", 5, ["[Image #1]"]).text).toBe("like, [Image #1] please");
  });

  it("comes out with the attachment, wherever it stands, and no other name with it", () => {
    expect(withoutLabel("[Image #1] [Image #10] the handle of [Image #1]", "[Image #1]")).toBe("[Image #10] the handle of ");
    expect(withoutLabel("unlike [Image #2], keep", "[Image #2]")).toBe("unlike , keep");
  });
});
