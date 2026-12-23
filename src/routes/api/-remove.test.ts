import { describe, expect, it } from "vitest";
import { cube } from "../../cad/build123d/programs.testing";
import { addPart, makeProject, projectOf } from "../../document/projects";
import { documentExists, mutateCode, newDocument } from "../../document/session";
import { cannotRender } from "../../engine/build/runner";
import { installed } from "../../testing/restart";
import { removeDocument } from "./-remove";

await installed();

describe.skipIf(cannotRender())("deleting a project", () => {
  it("deletes its parts with no version, and keeps the others as documents of their own", async () => {
    const project = await newDocument();
    await makeProject(project);
    const built = await addPart(project, { title: "Block", role: "reference" });
    const empty = await addPart(project, { title: "Tray", role: "printed" });
    if ("refused" in built || "refused" in empty) throw new Error("not made");
    expect((await mutateCode(built.part, () => cube(10), "block")).ok).toBe(true);
    expect(await removeDocument(project.id)).toBeUndefined();
    expect(await Promise.all([project.id, built.part.id, empty.part.id].map(documentExists))).toEqual([false, true, false]);
    expect(await projectOf(built.part.id)).toBeUndefined();
  });
});
