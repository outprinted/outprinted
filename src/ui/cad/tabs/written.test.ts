import { describe, expect, it } from "vitest";
import { markOf, statements } from "./written";

const PROGRAM = `from build123d import *
from helpers import build_step, study  # study("not this one")

def build_step_of(n):
    return n

# build_step("nor this")
build_step(
    "Press the bearing in",  # it goes in with a ) of its own
    parts=[bearing, (1, 2)],
    how='flat side "up"',
)
@study("Draining", input=("open", 1, 8, "mm"))
def drain(open):
    t = tank / open

    return {"minutes": t}

show(tank)
rows = my.study("another thing's own")
`;

describe("statements", () => {
  it("reads the calls of a helper with what they hold, a decorated function with its body", () => {
    const [step, drain, ...more] = statements(PROGRAM, ["build_step", "study"]);
    expect(more).toEqual([]);
    expect(step).toMatchObject({ helper: "build_step", names: "Press the bearing in" });
    expect(step!.text).toContain("flat side \"up\"', )");
    expect(drain).toMatchObject({ helper: "study", names: "Draining" });
    expect(drain!.text).toContain('return {"minutes": t}');
    expect(drain!.text).not.toContain("show(tank)");
  });

  it("reads one that is still being written, as far as it goes", () => {
    expect(statements('@study("Under pressure", input=("bar", 0,', ["study"])).toMatchObject([{ names: "Under pressure" }]);
    expect(statements('@study("Under pres', ["study"])).toHaveLength(1);
    expect(statements('@study("""', ["study"])).toHaveLength(1);
  });
});

describe("markOf", () => {
  const mark = (code: string) => markOf(statements(code, ["build_step", "study"]));

  it("is the same for the same words, however they are spaced and whatever else the program says", () => {
    expect(mark(PROGRAM)).toBe(mark(PROGRAM.replace("show(tank)", "show(tank, lid)").replace("    parts=", "        parts=")));
    expect(mark(PROGRAM)).not.toBe(mark(PROGRAM.replace("tank / open", "tank / open / 2")));
  });

  it("is none where the program says nothing", () => {
    expect(mark("show(Box(1, 1, 1))")).toBeUndefined();
  });
});
