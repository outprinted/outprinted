import { describe, expect, it } from "vitest";
import { answersTo, questionFields, wordsWithPick } from "./questions";

/** Claude Code's adapter's form for two AskUserQuestion questions (claude-agent-acp's elicitation.js): a pick and a multiple pick, each with its box of words. */
const CLAUDE = {
  type: "object",
  properties: {
    question_0: { type: "string", title: "Donor", description: "Which keyboard is the board from?", oneOf: [{ const: "Standard", title: "Standard", description: "A2449" }, { const: "Numpad", title: "Numpad" }] },
    question_0_custom: { type: "string", title: "Other", description: "Type your own answer, or add a note to the option you chose above (optional)." },
    question_1: { type: "array", title: "Keys", description: "Which keys may hold the sensor?", items: { anyOf: [{ const: "F13", title: "F13" }, { const: "Knob", title: "Knob" }] } },
    question_1_custom: { type: "string", title: "Other", description: "Type your own answer to add to your selection above (optional)." },
  },
};

describe("an agent's question as the page shows it", () => {
  it("reads each kind of field an agent's form asks with, in its order", () => {
    expect(questionFields(CLAUDE)).toEqual([
      { key: "question_0", title: "Donor", description: "Which keyboard is the board from?", kind: "choice", options: [{ value: "Standard", label: "Standard", description: "A2449" }, { value: "Numpad", label: "Numpad" }] },
      { key: "question_0_custom", title: "Other", description: "Type your own answer, or add a note to the option you chose above (optional).", kind: "text" },
      { key: "question_1", title: "Keys", description: "Which keys may hold the sensor?", kind: "choice", options: [{ value: "F13", label: "F13" }, { value: "Knob", label: "Knob" }], multiple: true },
      { key: "question_1_custom", title: "Other", description: "Type your own answer to add to your selection above (optional).", kind: "text" },
    ]);
    const other = { type: "object", required: ["mm", "flush"], properties: { mm: { type: "integer", minimum: 1, maximum: 9 }, flush: { type: "boolean" }, finish: { type: "string", enum: ["matte", "gloss"], enumNames: ["Matte"] } } };
    expect(questionFields(other)).toEqual([
      { key: "mm", required: true, kind: "number", integer: true, min: 1, max: 9 },
      { key: "flush", required: true, kind: "yes-no" },
      { key: "finish", kind: "choice", options: [{ value: "matte", label: "Matte" }, { value: "gloss", label: "gloss" }] },
    ]);
  });

  it("shows no form it cannot show whole, so the agent hears it was not answered rather than a part of it", () => {
    for (const schema of [
      undefined,
      {},
      { properties: {} },
      { properties: { a: { type: "object" } } },
      { properties: { a: { type: "string", oneOf: [{ title: "no value" }] } } },
      { properties: { a: { type: "string", oneOf: [] } } },
      { properties: { a: { type: "string", enum: [] } } },
      { properties: { a: { type: "array", items: { anyOf: [] } } } },
      { properties: { a: { type: "string", oneOf: [{ const: "", title: "Blank" }] } } },
      { properties: { a: { type: "string", enum: [" "] } } },
    ])
      expect(questionFields(schema)).toBeUndefined();
  });

  it("hands the agent the person's answers held to its form, an empty one left out", () => {
    const fields = questionFields(CLAUDE)!;
    expect(answersTo(fields, { question_0: "Numpad", question_0_custom: "  the 2021 one ", question_1: ["Knob"], question_1_custom: " " })).toEqual({
      answers: { question_0: "Numpad", question_0_custom: "the 2021 one", question_1: ["Knob"] },
    });
    expect(answersTo(fields, {})).toEqual({ answers: {} });
    expect(answersTo(fields, { question_0: "Compact" })).toEqual({ refused: "Donor is not answered as the question asks." });
    expect(answersTo(fields, { question_1: "Knob" })).toEqual({ refused: "Keys is not answered as the question asks." });
    expect(answersTo(fields, { question_9: "x" })).toEqual({ refused: "The question has no field question_9." });
    expect(answersTo(fields, ["Numpad"])).toEqual({ refused: "The answers must be an object of the question's fields." });
    const sized = questionFields({ type: "object", required: ["mm"], properties: { mm: { type: "integer", minimum: 1, maximum: 9 } } })!;
    expect([answersTo(sized, {}), answersTo(sized, { mm: 2.5 }), answersTo(sized, { mm: 12 }), answersTo(sized, { mm: 4 })]).toEqual([
      { refused: "mm needs an answer." },
      { refused: "mm is not answered as the question asks." },
      { refused: "mm is not answered as the question asks." },
      { answers: { mm: 4 } },
    ]);
  });

  it("hands an agent that reads the box beside a pick in place of it both, in the box", () => {
    // opencode's form: a pick, and a box of words that answers in its place.
    const fields = questionFields({
      type: "object",
      properties: {
        q0: { type: "string", title: "Donor", oneOf: [{ const: "Standard", title: "Standard" }, { const: "Numpad", title: "Numpad" }] },
        q0_custom: { type: "string", title: "Donor (other)", description: "Type your own answer" },
        q1: { type: "array", title: "Keys", items: { anyOf: [{ const: "F13", title: "F13" }] } },
        q1_custom: { type: "string", title: "Keys (other)", description: "Add your own answer" },
      },
    })!;
    expect(wordsWithPick(fields, { q0: "Numpad", q0_custom: "the 2021 one", q1: ["F13"], q1_custom: "the knob" })).toEqual({ q0: "Numpad", q0_custom: "Numpad (the 2021 one)", q1: ["F13"], q1_custom: "the knob" });
    expect([wordsWithPick(fields, { q0: "Numpad" }), wordsWithPick(fields, { q0_custom: "the 2021 one" })]).toEqual([{ q0: "Numpad" }, { q0_custom: "the 2021 one" }]);
  });
});
