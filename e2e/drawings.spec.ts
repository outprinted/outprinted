import { expect, type Page } from "@playwright/test";
import { block, py, sized } from "../src/cad/build123d/programs.testing";
import type { Drawing } from "../src/cad/drawings";
import { mcp } from "./mcp";
import { explodeSlider, inspector, open, screenAt, seed, test, viewportTools } from "./page";

/**
 * 3D viewport drawing (`src/ui/cad/Draw.tsx`, `src/ui/cad/ink.ts`): verifies
 * persisted strokes via `/drawings` and rendered state exposed by the viewport.
 */

/** A plate 80 × 40 × 10 mm from the origin: its top face at z = 10. */
const PLATE = py(`show(${block(80, 40, 10)})`);

/** A box and the lid on it, 40 × 30 × 23 mm together, which pulled apart lifts 50 mm. */
const BOXED = py(
  `box = ${block(40, 30, 20)} - Pos(2, 2, 2) * ${block(36, 26, 20)}
box.label = "box"
lid = Pos(0, 0, 20) * ${block(40, 30, 3)}
lid.label = "lid"
show(box, lid)

def exploded():
    lid.location = Pos(0, 0, 50) * lid.location`,
);

/** A base and a bar 100 mm long on it, which `spin` turns about the middle. */
const SPINNER = `from build123d import *
from ocp_vscode import show

base = Box(60, 60, 4, align=(Align.CENTER, Align.CENTER, Align.MAX))
base.label = "base"
bar = Box(100, 6, 6, align=(Align.CENTER, Align.CENTER, Align.MIN))
bar.label = "bar"
bar_at = bar.location
show(Compound(children=[base, bar], label="spinner"))

def spin(angle):  # [0:360]
    bar.location = bar_at * Rot(0, 0, angle)
`;

/** The drawings kept on the document. */
const kept = async (page: Page, id: string) => ((await (await page.request.get(`/api/session/${id}/drawings`)).json()) as { drawings: Drawing[] }).drawings;

/** The strokes drawn in the viewport's scene, and the labels over it. */
const drawn = (page: Page) =>
  page.evaluate(() => {
    const vp = (window as any).__viewport;
    return vp ? { strokes: vp.ink.strokes.size as number, labels: vp.ink.labels.length as number } : null;
  });

/** Choices of the pen's, picked in its panel of ink, width and depth, which is then closed. */
async function pick(page: Page, ...choices: string[]) {
  await page.getByRole("button", { name: "Ink, width and depth" }).click();
  for (const name of choices) await page.getByRole("radio", { name }).click();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
}

/** A stroke dragged with the left button from one world point to the next, through each. */
async function stroke(page: Page, ...through: Array<[number, number, number]>) {
  const [first, ...rest] = await Promise.all(through.map((p) => screenAt(page, ...p)));
  await page.mouse.move(first.x, first.y);
  await page.mouse.down();
  for (const p of rest) await page.mouse.move(p.x, p.y, { steps: 12 });
  await page.mouse.up();
}

test("a stroke drawn on the part is kept with it at the depth it began at, drawn again after a reload, erased, and put back by Undo", async ({ page }) => {
  const id = await seed(page, PLATE);
  await open(page, id);
  await page.getByRole("radio", { name: "Draw" }).click();
  await pick(page, "red ink");
  // Begun on the top face: laid on the plane facing the eye through the point it began at.
  await stroke(page, [20, 20, 10], [40, 25, 10], [60, 20, 10]);
  await expect.poll(async () => (await kept(page, id)).flatMap((d) => d.strokes).length).toBe(1);
  const [drawing] = await kept(page, id);
  expect(drawing).toMatchObject({ by: "person", name: "Drawing 1", version: 1 });
  const [line] = drawing.strokes;
  expect(line).toMatchObject({ color: "#ef4444", width: 4 });
  for (const [k, at] of [20, 20, 10].entries()) expect(line.points[0][k]).toBeCloseTo(at, 0);
  expect(line.points.length).toBeGreaterThan(2);
  await expect.poll(() => drawn(page)).toEqual({ strokes: 1, labels: 0 });

  // Kept with the document, it is drawn again on a page opened afresh, and More's Drawings hides it on this page alone.
  await page.reload();
  await open(page, id);
  await expect.poll(() => drawn(page)).toEqual({ strokes: 1, labels: 0 });
  const { more, panel } = viewportTools(page);
  const eye = panel.getByRole("button", { name: /^Drawings/ });
  await more.click();
  await eye.click();
  await expect.poll(() => drawn(page)).toEqual({ strokes: 0, labels: 0 });
  await more.click();
  await eye.click();
  await expect.poll(() => drawn(page)).toEqual({ strokes: 1, labels: 0 });

  // The eraser dragged across it takes it off the part, and Undo puts it back as it was.
  await page.getByRole("radio", { name: "Draw" }).click();
  await page.getByRole("radio", { name: "Eraser" }).click();
  await stroke(page, [40, 5, 10], [40, 38, 10]);
  await expect.poll(() => kept(page, id)).toEqual([]);
  await expect.poll(() => drawn(page)).toEqual({ strokes: 0, labels: 0 });
  await page.getByRole("toolbar", { name: "Draw" }).getByRole("button", { name: "Undo" }).click();
  await expect.poll(async () => (await kept(page, id)).flatMap((d) => d.strokes)).toEqual([line]);
  await expect.poll(() => drawn(page)).toEqual({ strokes: 1, labels: 0 });
});

test("Ctrl+Z while drawing undoes the last stroke, never the part's last version", async ({ page }) => {
  const id = await seed(page, sized(80, "width", "[40:1:120]"));
  await open(page, id);
  const slider = inspector(page).locator('input[type="range"]').first();
  await slider.fill("100");
  await slider.dispatchEvent("pointerup");
  await expect(page.getByTestId("build-line")).toHaveText(/^100 × 100 × 100 mm/);
  const reverts: string[] = [];
  page.on("request", (r) => {
    if (r.method() === "POST" && r.url().endsWith(`/api/session/${id}/document`) && r.postData()?.includes('"revert"')) reverts.push(r.postData()!);
  });
  await page.getByRole("radio", { name: "Draw" }).click();
  await stroke(page, [20, 20, 100], [50, 30, 100], [80, 20, 100]);
  await expect.poll(async () => (await kept(page, id)).flatMap((d) => d.strokes).length).toBe(1);
  await page.keyboard.press("Control+z");
  await expect.poll(async () => (await kept(page, id)).flatMap((d) => d.strokes).length).toBe(0);
  expect(reverts).toEqual([]);
  await expect(page.getByTestId("build-line")).toHaveText(/^100 × 100 × 100 mm/);
});

test("ink laid on the surface lies on the face it crosses, a label typed is kept, and a model's note drawn meanwhile shows at once", async ({ page }) => {
  const id = await seed(page, PLATE);
  await open(page, id);
  await page.getByRole("radio", { name: "Draw" }).click();
  await pick(page, "Surface");
  await stroke(page, [10, 10, 10], [40, 30, 10], [70, 10, 10]);
  await expect.poll(async () => (await kept(page, id)).flatMap((d) => d.strokes).length).toBe(1);
  const [ink] = (await kept(page, id))[0].strokes;
  expect(ink.surface).toBe(true);
  // On the top face, lifted off it no more than a hair.
  const heights = ink.points.map(([, , z]) => z);
  expect(Math.min(...heights)).toBeGreaterThanOrEqual(10);
  expect(Math.max(...heights)).toBeLessThan(10.5);

  // A label: a click on the part, the words typed, Enter pins it there.
  await page.getByRole("radio", { name: "Label" }).click();
  const at = await screenAt(page, 40, 20, 10);
  await page.mouse.click(at.x, at.y);
  await page.getByRole("textbox", { name: "Label" }).fill("fillet here");
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("viewport").getByText("fillet here")).toBeVisible();
  await expect.poll(async () => (await kept(page, id)).flatMap((d) => d.labels.map((l) => l.text))).toEqual(["fillet here"]);
  const [label] = (await kept(page, id))[0].labels;
  for (const [k, want] of [40, 20, 10].entries()) expect(label.at[k]).toBeCloseTo(want, 0);
  // The go is one drawing: the stroke and the label in it.
  expect((await kept(page, id)).length).toBe(1);

  // A model draws a note over MCP: the open page draws it without a reload.
  const call = await mcp(page);
  await call("open_document", { id });
  await call("draw_on_part", { name: "Thin wall", arrows: [{ from: [40, -20, 30], to: [40, 0, 10] }], labels: [{ at: [40, -20, 30], text: "1.2 mm" }] });
  await expect.poll(() => drawn(page)).toEqual({ strokes: 2, labels: 2 });
  await expect(page.getByTestId("viewport").getByText("1.2 mm")).toBeVisible();
  await page.getByRole("button", { name: /^Drawings on the part/ }).click();
  await expect(page.getByRole("listitem", { name: "Thin wall" })).toContainText("a model's");
  await page.keyboard.press("Escape");

  // Done ends the go.
  await page.getByRole("button", { name: "Done" }).click();
  await expect(page.getByRole("radiogroup", { name: "Draw tool" })).toHaveCount(0);
});

test("a click with the pen drops a dot named by the face under it, which the eraser finds; a loop keeps the region and faces it circles, and a click off the part draws nothing", async ({ page }) => {
  const id = await seed(page, PLATE);
  await open(page, id);
  await page.getByRole("radio", { name: "Draw" }).click();
  const at = await screenAt(page, 40, 20, 10);
  await page.mouse.click(at.x, at.y);
  await expect.poll(async () => (await kept(page, id)).flatMap((d) => d.strokes).length).toBe(1);
  const [dot] = (await kept(page, id))[0].strokes;
  expect(dot.points).toHaveLength(1);
  // On the top face, lifted off it no more than a hair.
  for (const [k, want] of [40, 20, 10].entries()) expect(dot.points[0][k]).toBeCloseTo(want, 0);
  expect(dot.points[0][2]).toBeGreaterThanOrEqual(10);
  expect(dot.on?.faces).toEqual([{ kind: expect.stringMatching(/^planar/), area: 3200, center: [40, 20, 10] }]);
  await expect.poll(() => drawn(page)).toEqual({ strokes: 1, labels: 0 });

  // Off the part a click draws nothing.
  const box = (await page.getByTestId("viewport").boundingBox())!;
  await page.mouse.click(box.x + box.width - 90, box.y + 90);
  // A loop drawn just outside the top face's corners: the top face is what it circles, the side faces under its ink seen edge on.
  const loop = await Promise.all([[-1, -1, 10], [81, -1, 10], [81, 41, 10], [-1, 41, 10], [-1, -1, 10]].map(([x, y, z]) => screenAt(page, x, y, z)));
  await page.mouse.move(loop[0].x, loop[0].y);
  await page.mouse.down();
  for (const p of loop.slice(1)) await page.mouse.move(p.x, p.y, { steps: 8 });
  await page.mouse.up();
  await expect.poll(async () => (await kept(page, id)).flatMap((d) => d.strokes).length).toBe(2);
  const ring = (await kept(page, id))[0].strokes[1];
  expect(ring.closed).toBe(true);
  expect(ring.on?.region).toMatchObject({ area: 3200, triangles: 2, bounds: [[0, 0, 10], [80, 40, 10]] });
  expect(ring.on?.faces.map((f) => f.center)).toEqual([[40, 20, 10]]);

  // The eraser clicked on the dot takes it off.
  await page.getByRole("radio", { name: "Eraser" }).click();
  await page.mouse.click(at.x, at.y);
  await expect.poll(async () => (await kept(page, id)).flatMap((d) => d.strokes.map((s) => s.id))).toEqual([ring.id]);
});

test("the person's strokes are numbered on their view, as a model is told them; the message box has a chip for each drawing the next message tells of, and one taken off is hidden", async ({ page }) => {
  const id = await seed(page, PLATE);
  await open(page, id);
  await page.getByRole("radio", { name: "Draw" }).click();
  // Their view goes to the server as it changes, for an agent outside the app.
  const reported = page.waitForRequest((r) => r.url().endsWith(`/api/session/${id}/pointing`) && r.method() === "PUT" && !!r.postDataJSON().drawn);
  const at = await screenAt(page, 20, 20, 10);
  await page.mouse.click(at.x, at.y);
  await stroke(page, [40, 10, 10], [60, 30, 10]);
  await expect.poll(async () => (await kept(page, id)).flatMap((d) => d.strokes).length).toBe(2);
  const numbers = page.getByTestId("stroke-numbers");
  await expect(numbers).toHaveText("12");
  expect((await reported).postDataJSON().drawn.view).toBe("the user's own view, as they see it, with the drawings on the part, their strokes numbered");
  const call = await mcp(page);
  await call("open_document", { id });
  await expect.poll(async () => (await call("pointed", {})).result.content.filter((c: { type: string }) => c.type === "image").length).toBeGreaterThan(0);
  const said = (await call("pointed", {})).result.content[0].text as string;
  expect(said).toMatch(/^The person drew on the part in 3D: the first picture below is their viewport, with the ink, their strokes tagged with the numbers below/);
  expect(said).toMatch(/\n {2}stroke 1 \(id \w+\): green a dot at[^\n]*\n {2}stroke 2 \(id \w+\): green a line/);

  // On a built part, drawing alone does not enable Build with an empty composer (prevents unintended rebuilds).
  await page.getByRole("button", { name: "Done" }).click();
  const chip = page.getByText("✎ Drawing 1 · 2 strokes", { exact: true });
  await expect(chip).toBeVisible();
  await expect(numbers).toHaveText("12");
  await expect(page.getByRole("button", { name: "Build", exact: true })).toBeDisabled();
  let sent = false;
  await page.route("**/api/chat", (route) => {
    sent = true;
    return route.fulfill({ status: 200, headers: { "content-type": "text/event-stream" }, body: "data: [DONE]\n\n" });
  });
  await page.getByPlaceholder(/Describe a part/).fill("make 2 like 1");
  await page.getByRole("button", { name: "Build", exact: true }).click();
  await expect.poll(() => sent).toBe(true);
  await expect(chip).toHaveCount(0);
  await expect(numbers).toBeHidden();

  // A second drawing: both are told with the next message, and the chip taken off hides its drawing, which is then not.
  await page.getByRole("radio", { name: "Draw" }).click();
  await stroke(page, [10, 30, 10], [30, 35, 10]);
  await page.getByRole("button", { name: "Done" }).click();
  await expect(page.getByText(/^✎ Drawing \d/)).toHaveText(["✎ Drawing 1 · 2 strokes", "✎ Drawing 2 · 1 stroke"]);
  await page.getByRole("button", { name: "Remove ✎ Drawing 2 · 1 stroke" }).click();
  await expect.poll(async () => (await kept(page, id)).map((d) => [d.name, !!d.hidden])).toEqual([["Drawing 1", false], ["Drawing 2", true]]);
  await expect(page.getByText(/^✎ Drawing \d/)).toHaveCount(0);
});

test("ink drawn on a part posed by its motions is kept at rest with the piece it is on and says the pose, and goes with that piece as the part moves", async ({ page }) => {
  const id = await seed(page, SPINNER, "spinner");
  await open(page, id);
  await expect(page.getByRole("button", { name: "Play", exact: true })).toBeVisible({ timeout: 60_000 });
  await page.getByRole("button", { name: "Move", exact: true }).click();
  const spin = page.getByRole("slider", { name: "spin", exact: true });
  await spin.fill("90");
  await page.keyboard.press("Escape");
  await page.getByRole("radio", { name: "Draw" }).click();
  // The pieces' names come with the assembly pulled apart, which Draw asks for.
  await expect.poll(() => page.evaluate(() => !!(window as any).__viewport.explode)).toBe(true);
  // The bar's end that faces -x at rest faces the camera a quarter turn on.
  const end = await screenAt(page, 0, -50, 3);
  await page.mouse.click(end.x, end.y);
  await expect.poll(async () => (await kept(page, id)).flatMap((d) => d.strokes).length).toBe(1);
  const [dot] = (await kept(page, id))[0].strokes;
  expect(dot).toMatchObject({ pieces: ["bar"], motions: { spin: 90 }, on: { faces: [{ kind: expect.stringMatching(/^planar \(normal \(-1, -?0, -?0\)\)/), center: [-50, 0, 3] }] } });
  for (const [k, want] of [-50, 0, 3].entries()) expect(dot.points[0][k]).toBeCloseTo(want, 0);

  /** How far the dot is drawn now from a point: it is lifted off the face a hair. */
  const from = (x: number, y: number, z: number) => () =>
    page.evaluate(([x, y, z]) => {
      const d = [...(window as any).__viewport.ink.strokes.values()][0];
      return d.object.position.clone().set(...d.stroke.points[0]).applyMatrix4(d.object.matrix).distanceTo(d.object.position.clone().set(x, y, z)) as number;
    }, [x, y, z]);
  await expect.poll(from(0, -50, 3)).toBeLessThan(1);
  // Turned on with the bar, and at rest where it is kept.
  await page.getByRole("button", { name: "Move", exact: true }).click();
  await spin.fill("180");
  await expect.poll(from(50, 0, 3)).toBeLessThan(1);
  await page.keyboard.press("Escape");
  await page.getByRole("toolbar", { name: "Viewport tools" }).getByRole("button", { name: "Stop", exact: true }).click();
  await expect.poll(from(-50, 0, 3)).toBeLessThan(1);
});

test("ink drawn on an assembly pulled apart is kept where the program has its piece, and comes apart with it; a dot on it put back together names it too", async ({ page }) => {
  const id = await seed(page, BOXED);
  await open(page, id);
  await page.getByRole("radio", { name: "Draw" }).click();
  await pick(page, "Surface");
  const explode = await explodeSlider(page);
  await explode.fill("100");
  await expect.poll(() => page.evaluate(() => Math.round((window as any).__viewport.shown.mesh.geometry.boundingBox.max.z))).toBe(73);
  await page.getByRole("button", { name: "View", exact: true }).click();
  await page.getByTitle("Fit the whole part in view").click();
  // Across the lid's top, 50 mm up on screen.
  await stroke(page, [5, 5, 73], [20, 20, 73], [35, 8, 73]);
  await expect.poll(async () => (await kept(page, id)).flatMap((d) => d.strokes).length).toBe(1);
  const [ink] = (await kept(page, id))[0].strokes;
  expect(ink.pieces).toEqual(["lid"]);
  // Where the program has the lid's top, at rest.
  const heights = ink.points.map(([, , z]) => z);
  expect(Math.min(...heights)).toBeGreaterThanOrEqual(23);
  expect(Math.max(...heights)).toBeLessThan(23.5);
  // Drawn with the lid: 50 mm up pulled apart, on the box put together.
  const lifted = () => page.evaluate(() => Math.round([...(window as any).__viewport.ink.strokes.values()][0].object.position.z));
  await expect.poll(lifted).toBe(50);
  await explode.fill("0");
  await expect.poll(lifted).toBe(0);

  // Put back together, a click with the pen on the lid names it, and keeps the dot where the program has it.
  const lid = await screenAt(page, 20, 15, 23);
  await page.mouse.click(lid.x, lid.y);
  await expect.poll(async () => (await kept(page, id)).flatMap((d) => d.strokes).length).toBe(2);
  const dot = (await kept(page, id))[0].strokes[1];
  expect(dot.pieces).toEqual(["lid"]);
  expect(Math.round(dot.points[0][2])).toBe(23);
});

test("drawing works standalone before any model is built: sketch on the grid, label it, reload, and send with a description", async ({ page }) => {
  await page.goto("/");
  const emptyCard = page.getByRole("main", { name: "Model" }).getByRole("paragraph").filter({ hasText: /^No part yet$/ });
  await expect(emptyCard).toBeVisible();
  // Select and Measure need a part; Select is not highlighted active while disabled; Draw and View are already live.
  await expect(page.getByRole("radio", { name: "Select" })).toBeDisabled();
  await expect(page.getByRole("radio", { name: "Select" })).toHaveAttribute("aria-checked", "false");
  await expect(page.getByRole("radio", { name: "Measure" })).toBeDisabled();
  await expect(page.getByRole("radio", { name: "Draw" })).toBeEnabled();

  // Start drawing from the empty stage CTA: the empty card clears and the Draw panel opens with Grid depth.
  await page.getByRole("button", { name: "Draw a sketch" }).click();
  await expect(emptyCard).toBeHidden();
  await pick(page, "Grid");

  const box = (await page.getByTestId("viewport").boundingBox())!;
  const x0 = box.x + box.width * 0.35;
  const x1 = box.x + box.width * 0.65;
  const y = box.y + box.height * 0.55;
  await page.mouse.move(x0, y);
  await page.mouse.down();
  await page.mouse.move(x1, y, { steps: 12 });
  await page.mouse.up();

  // Sketching on a fresh nameless document persists it and promotes the URL to ?session=<id>.
  await expect.poll(() => new URL(page.url()).searchParams.get("session")).toBeTruthy();
  const id = new URL(page.url()).searchParams.get("session")!;
  await expect.poll(async () => (await kept(page, id)).flatMap((d) => d.strokes).length).toBe(1);
  const [sketch] = await kept(page, id);
  expect(sketch).toMatchObject({ by: "person", name: "Drawing 1", version: 0 });
  // Floor-grid strokes have no part surface, so `surface` stays unset while points lie on z = 0.
  expect(sketch.strokes[0].surface).toBeUndefined();
  for (const [, , z] of sketch.strokes[0].points) expect(Math.abs(z)).toBeLessThan(0.01);

  // Grid depth in Front elevation view falls back to the facing XZ plane instead of hitting the camera eye at z = 0.
  await page.getByRole("button", { name: "View", exact: true }).click();
  await page.getByRole("button", { name: "Front", exact: true }).click();
  await page.mouse.move(x0, box.y + box.height * 0.45);
  await page.mouse.down();
  await page.mouse.move(x1, box.y + box.height * 0.45, { steps: 12 });
  await page.mouse.up();
  await expect.poll(async () => (await kept(page, id)).flatMap((d) => d.strokes).length).toBe(2);
  const frontStroke = (await kept(page, id))[0].strokes[1];
  expect(frontStroke.points.length).toBeGreaterThan(1);
  // Every point is near the sketch plane (|y| < 50), never collapsed onto the camera position.
  for (const [, py] of frontStroke.points) expect(Math.abs(py)).toBeLessThan(50);

  // Undo drops the Front stroke cleanly on the blank canvas.
  await page.getByRole("toolbar", { name: "Draw" }).getByRole("button", { name: "Undo" }).click();
  await expect.poll(async () => (await kept(page, id)).flatMap((d) => d.strokes).length).toBe(1);

  // Pin a label on the blank canvas.
  await page.getByRole("radio", { name: "Label" }).click();
  await page.mouse.click(box.x + box.width * 0.5, y - 20);
  await page.getByRole("textbox", { name: "Label" }).fill("80 mm wide");
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("viewport").getByText("80 mm wide")).toBeVisible();
  await expect.poll(async () => (await kept(page, id)).flatMap((d) => d.labels.map((l) => l.text))).toEqual(["80 mm wide"]);

  // Finish drawing: the empty card stays hidden so the sketch stays visible, and the composer shows its chip.
  await page.getByRole("button", { name: "Done" }).click();
  await expect(emptyCard).toBeHidden();
  await expect(page.getByText("✎ Drawing 1 · 1 stroke and 1 label", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Build", exact: true })).toBeEnabled();

  // External MCP agents receive both the user's viewport screenshot and the server's multi-view ink sheet.
  const call = await mcp(page);
  await call("open_document", { id });
  await expect.poll(async () => (await call("pointed", {})).result.content.filter((c: { type: string }) => c.type === "image").length).toBe(2);

  // Reloading keeps the sketch on the empty canvas.
  await page.reload();
  await expect.poll(() => drawn(page)).toEqual({ strokes: 1, labels: 1 });
  await expect(emptyCard).toBeHidden();

  // Composer + menu also enters Draw mode.
  await page.getByRole("button", { name: "Add", exact: true }).click();
  await page.getByRole("menuitem", { name: "Draw a sketch" }).click();
  await expect(page.getByRole("radiogroup", { name: "Draw tool" })).toBeVisible();
});
