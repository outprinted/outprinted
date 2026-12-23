import { expect, it } from "vitest";
import { unmetOnce } from "@platform/agent/turn/gate.ts";
import { broken, cube, sized } from "../cad/build123d/programs.testing";
import { getSession, mutateCode, type Session } from "../document/session";
import { storeFiles } from "../store/project";
import { installed } from "../testing/restart";
import { projectMark, unmetIn } from "./gate";

await installed();

let n = 0;
const doc = async () => {
  const s = await getSession(`gate-${Date.now()}-${n++}`);
  await mutateCode(s, () => cube(10), "write program");
  return s;
};
/** Changes a turn left in the workspace without building them. */
const leave = (s: Session, code: string) => void (s.draft = { code, filesId: s.filesId, at: Date.now() } as Session["draft"]);
/** The gate of a turn that began at `start`, as the harness asks it (packages/agent/turn/gate.ts). */
const gate = (s: Session, start: string | undefined) => unmetOnce(() => projectMark(s), () => unmetIn(s, new Set()), start)();

it("holds a turn to what it built of the changes an earlier turn left, the program itself being the one it began with", async () => {
  for (const [left, why] of [[broken(cube(12)), /^the latest version does not build/], [sized(12, "unused", "[5:1:20]").replace("Box(unused, unused, unused", "Box(12, 12, 12"), /^parametric: /]] as const) {
    const s = await doc();
    leave(s, left);
    const start = projectMark(s);
    // Nothing done: what an earlier turn left is not this one's.
    expect((await gate(s, start)).unmet).toEqual([]);
    await mutateCode(s, () => left, "build");
    expect((await gate(s, start)).unmet).toEqual([expect.stringMatching(why)]);
  }
});

it("holds a turn that carries another on to what that one left, whatever it did itself", async () => {
  const s = await doc();
  leave(s, cube(12));
  expect((await gate(s, undefined)).unmet).toEqual(["the project holds changes that are not built yet"]);
});

it("holds a turn that only wrote a page or notes, in a document with no program, to no build, and one that emptied the program to it", async () => {
  const s = await getSession(`gate-${Date.now()}-${n++}`);
  const start = projectMark(s);
  const filesId = await storeFiles(s.id, new Map([["ideas.html", new TextEncoder().encode("<h1>Ideas</h1>\n")]]));
  s.draft = { code: "", filesId, at: Date.now() } as Session["draft"];
  expect(await gate(s, start)).toEqual({ unmet: [], unchecked: [], again: false });
  const part = await doc();
  const began = projectMark(part);
  leave(part, "");
  expect((await gate(part, began)).unmet).toEqual(["the project holds changes that are not built yet"]);
});
