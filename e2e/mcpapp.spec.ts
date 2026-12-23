import { readFileSync } from "node:fs";
import { join } from "node:path";
import { build } from "rolldown";
import { expect, type Page } from "@playwright/test";
import { block, py } from "../src/cad/build123d/programs.testing";
import type { Drawing } from "../src/cad/drawings";
import { PROGRAMS } from "../src/mcp/words/pin.testing";
import { mcp } from "./mcp";
import { BRAND, test, withoutWebGL } from "./page";

/** The app's name as it shows, and its id. */
const { name: NAME, id: ID } = BRAND;

/**
 * The part in a chat that draws MCP Apps: the page the MCP server's tools
 * name (src/mcp/server.ts), drawn by ext-apps' own host side under the
 * policy T3 Code puts on one (fixtures/mcp-host.ts), its calls answered by
 * the dev server as a client's are. The model to orbit; a value turned in
 * its controls, a version made by hand that the model is told of, and,
 * turned again and again, the meshes it keeps bounded; its mesh and the
 * views derived from it read a chunk at a time as the document moves past
 * them, and a view under an earlier call pulled apart; what the person
 * points at, what they draw, a file they add, the tool it offers the
 * model, and the host's full screen.
 */

/** A cube whose size and height are controls. */
const CUBE = py(`show(${block("size", "size", "2 * size if tall else size")})`, "size = 20  # [5:1:50]\ntall = False");

/** A dome ringed with beads and a ball beside it, the dome lifted off when pulled apart and its color a control: an assembly whose mesh, and the view of it pulled apart, come a chunk at a time, in eight. */
const DOME = py(
  `ball = Pos(30, 0, 0) * Sphere(12)
ball.label = "ball"
dome = Sphere(20) - Box(50, 50, 25, align=(Align.CENTER, Align.CENTER, Align.MAX))
for i in range(beads):
    dome = dome + Rot(0, 0, 360.0 * i / beads) * Pos(22, 0, 2) * Sphere(2.5)
dome.label = "dome"
dome.color = Color(dome_color)
show(dome, ball)

def exploded():
    dome.location = Pos(0, 0, -40) * dome.location`,
  'beads: int = 24  # [4:1:60]\ndome_color = "#c8b88a"',
);

type Client = Awaited<ReturnType<typeof mcp>>;

/** A part built over MCP of this program, drawn in a chat `width` wide under its show_document's call, or the call `under` names with what it answered, each call the view makes awaiting `asked` before it is answered: the client, the document, and the frame. */
async function drawn(page: Page, program = CUBE, width?: number, under?: (call: Client) => Promise<{ input: Record<string, unknown>; result: Record<string, unknown> }>, asked?: (name: string, args: Record<string, unknown>, call: Client) => Promise<void>) {
  const call = await mcp(page);
  const opened = await call("open_document", {});
  const document = JSON.parse(opened.result.content[0].text).document as string;
  call.write("main.py", program);
  const built = await call("build_project", { views: [] });
  expect(built.result.isError).toBe(false);
  const { input, result } = under ? await under(call) : { input: { document }, result: (await call("show_document", {})).result };
  // What a host reads as it draws the call: the tool's view, at the address its listing names.
  const view = ((await call.list()).find((t) => t.name === "show_document")?._meta?.ui as { resourceUri?: string } | undefined)?.resourceUri;
  expect(view).toBe(`ui://${ID}/cad.html`);
  const [html] = (await call.readResource(view!)).contents;
  const host = await build({
    input: join(import.meta.dirname, "fixtures", "mcp-host.ts"),
    platform: "browser",
    write: false,
    output: { format: "esm", codeSplitting: false },
  });
  await page.setContent("<!doctype html><title>chat</title><body style='margin:0;background:#222'></body>");
  await page.exposeFunction("callServer", async (name: string, args: Record<string, unknown>) => {
    await asked?.(name, args, call);
    return (await call(name, args)).result;
  });
  await page.addScriptTag({ content: host.output[0].code, type: "module" });
  await page.waitForFunction(() => typeof window.drawCall === "function");
  await page.evaluate(([html, input, result, width]) => window.drawCall(html, input, result, width), [html.text, input, result, width] as const);
  const frame = page.frameLocator("iframe");
  if (!under) {
    await expect(frame.getByText("version 1")).toBeVisible({ timeout: 30_000 });
    await expect(frame.getByText("Loading the model…")).toBeHidden({ timeout: 30_000 });
  }
  return { call, document, frame };
}

test("a part is drawn under the call that built it, in a frame that reaches no address, and a value turned there is a version made by hand", async ({ page }) => {
  const { call, document, frame } = await drawn(page);
  await expect(frame.getByText(/20 × 20 × 20 mm/)).toBeVisible();
  await expect(frame.locator("canvas")).toBeVisible();

  // The value typed into the control, let go of: a version of its own, by hand, which the model is told of.
  const size = frame.locator("#param-size");
  await size.fill("30");
  await size.press("Enter");
  await expect(frame.getByText("version 2")).toBeVisible({ timeout: 60_000 });
  await expect(frame.getByText(/30 × 30 × 30 mm/)).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.chat.told)).toEqual([expect.stringContaining("by hand: the person set size to 30: that is version 2")]);
  const history = (await call("history", {})).result.content as Array<{ text: string }>;
  expect(history[0].text).toMatch(/version 2: "set size", [^,]+, by hand in the app$/m);
  expect(history[1].text).toBe("Since your last call the person changed by hand in the app: size 20 → 30. Keep it as they set it unless they ask otherwise. The files are as that left them: read them before you edit.");

  // A switch lets go of its value as it is set.
  await frame.locator("#param-tall").check();
  await expect(frame.getByText("version 3")).toBeVisible({ timeout: 60_000 });
  await expect(frame.getByText(/30 × 30 × 60 mm/)).toBeVisible();

  // Open in the app opens the document there.
  await frame.getByRole("button", { name: NAME }).click();
  await expect.poll(() => page.evaluate(() => window.chat.opened)).toEqual([expect.stringMatching(new RegExp(`\\?session=${document}$`))]);
});

test("a view whose controls are turned again and again keeps the mesh on screen and the one before it, not every one it was handed", async ({ page }) => {
  const { frame } = await drawn(page, readFileSync(join(import.meta.dirname, "..", "src", "cad", "build123d", "examples", "threaded-jar.py"), "utf8"));
  // The frame's process, where it has one of its own; here it runs in the page's.
  const cdp = await page.context().newCDPSession(page.frames()[1]).catch(() => page.context().newCDPSession(page));
  /** The bytes the frame's ArrayBuffers hold, which a mesh's arrays are, once it has asked nothing of the server for half a second (its mesh read whole) and been collected. */
  const held = async () => {
    for (let still = 0; still < 5; still = (await page.evaluate(() => window.chat.asking)) ? 0 : still + 1) await page.waitForTimeout(100);
    await cdp.send("HeapProfiler.collectGarbage");
    return (await cdp.send("Runtime.getHeapUsage")).backingStorageSize;
  };
  const height = frame.locator("#param-height");
  const turn = async (to: number, version: number) => {
    await height.fill(String(to));
    await height.press("Enter");
    await expect(frame.getByText(`version ${version}`, { exact: true })).toBeVisible({ timeout: 60_000 });
  };
  const start = await held();
  // One turn: the mesh it made, and the one before it.
  await turn(80, 2);
  const one = (await held()) - start;
  expect(one).toBeGreaterThan(100_000);
  // Five more hold as much (1.05 to 1.11 times), where every one of them was kept, and one mesh more than the two (or React's development build, whose owner stacks keep the first) 2.
  for (const [i, to] of [90, 100, 110, 120, 130].entries()) await turn(to, i + 3);
  expect(((await held()) - start) / one).toBeLessThan(1.5);
});

test("a mesh the document moved past while the view read it a chunk at a time is read again with the document it is of, not drawn as the one it was handed", async ({ page }) => {
  let moved = false;
  const { frame } = await drawn(page, DOME, undefined, undefined, async (name, args, call) => {
    // The agent builds the next version as the view asks for the second chunk of the first's mesh.
    if (name !== "view_document" || typeof args.mesh !== "string" || moved) return;
    moved = true;
    expect((await call("set_param", { name: "beads", value: 30, views: [] })).result.isError).toBe(false);
  });
  expect(moved).toBe(true);
  await expect(frame.getByRole("banner")).toContainText("version 2");
  await expect(frame.locator("#param-beads")).toHaveValue("30");
  // What is derived from the geometry drawn is of the build it is drawn as: its pieces come apart.
  const apart = await page.evaluate(() => window.viewTools.call("show_part", { apart: 1 }));
  expect([apart.isError, apart.content[0].text]).toEqual([undefined, "The person's view now shows the part pulled apart 100%."]);
});

test("a view derived from the build, asked a chunk at a time as a build lands, is read whole of that build", async ({ page }) => {
  let moved = false;
  // Hardware mesh (?hardware=1) streams in multiple binary chunks, while ?explode=1 is lightweight JSON.
  const domeWithHardware = DOME.replace('ball.label = "ball"', 'ball.label = "ball"\nball.bought = True');
  const { frame } = await drawn(page, domeWithHardware, undefined, undefined, async (name, args, call) => {
    // The dome recolored, as the view asks for the second chunk of the hardware mesh: the same geometry, which the viewport takes the newer view of.
    if (name !== "view_document" || typeof args.derived !== "string" || !args.from || moved) return;
    moved = true;
    expect((await call("set_param", { name: "dome_color", value: "#3366ff", views: [] })).result.isError).toBe(false);
  });
  const hw = frame.getByRole("button", { name: "Bought parts" });
  await hw.click();
  await expect(frame.getByRole("banner")).toContainText("version 2", { timeout: 30_000 });
  await expect(hw).toHaveAttribute("aria-pressed", "true", { timeout: 30_000 });
  expect(moved).toBe(true);
});

test("a view under an earlier call, the document built again since, pulls its pieces apart once it has read the document again", async ({ page }) => {
  const { call, frame } = await drawn(page, DOME);
  expect((await call("set_param", { name: "beads", value: 30, views: [] })).result.isError).toBe(false);
  // Asked of the build on screen, which is not the one it draws: refused there, and the view reads the document.
  await page.evaluate(() => window.viewTools.call("show_part", { apart: 1 }));
  await expect(frame.getByRole("banner")).toContainText("version 2");
  await expect(frame.getByText("Loading the model…")).toBeHidden({ timeout: 30_000 });
  const apart = await page.evaluate(() => window.viewTools.call("show_part", { apart: 1 }));
  expect([apart.isError, apart.content[0].text]).toEqual([undefined, "The person's view now shows the part pulled apart 100%."]);
});

test("in the view a face is selected for the person's agent, a file is added, the model turns and cuts the view with its tool and sees it, and full screen in a narrow panel puts the controls under the part", async ({ page }) => {
  const { call, frame } = await drawn(page, CUBE, 420);

  // A face clicked in the middle of the part: the agent's pointed shows it, and the model is told.
  await frame.locator("canvas").click({ position: { x: 210, y: 180 } });
  await expect(frame.getByText(/1 face: your agent sees it with pointed/)).toBeVisible();
  await expect.poll(async () => ((await call("pointed", {})).result.content[0] as { text: string }).text, { timeout: 15_000 }).toMatch(/face/);
  await expect.poll(() => page.evaluate(() => window.chat.told.at(-1) ?? "")).toContain("the person points at");

  // A file picked in the view: kept under assets/, a version of its own.
  await frame.locator("input[type=file]").setInputFiles({ name: "fit.txt", mimeType: "text/plain", buffer: Buffer.from("the lid is 2 mm too tight\n") });
  await expect(frame.getByText("Added assets/fit.txt.")).toBeVisible({ timeout: 30_000 });
  await expect(frame.getByText("version 2")).toBeVisible();
  expect(call.read("assets/fit.txt")).toContain("the lid is 2 mm too tight");

  // The view's own tool, as Claude calls it: seen from the top, cut open, and pictured as the person now sees it.
  expect(await page.evaluate(() => window.viewTools.list())).toEqual(["show_part"]);
  const shown = await page.evaluate(() => window.viewTools.call("show_part", { view: "top", section: { axis: "y", offset: 10 } }));
  expect(shown.isError).toBeFalsy();
  expect(shown.content[0].text).toBe("The person's view now shows the part seen from the top, cut across y at 10 mm.");
  expect(shown.content[1]).toMatchObject({ type: "image", mimeType: "image/jpeg" });
  await expect(frame.getByTestId("section-controls")).toBeVisible();
  // A cube has no motion to pose: said so, not to try again.
  const posed = await page.evaluate(() => window.viewTools.call("show_part", { motions: { spin: 90 } }));
  expect([posed.isError, posed.content[0].text]).toEqual([true, "the part has no motion named spin: it has none"]);

  // Full screen, in a panel this narrow: the controls under the part, not beside it.
  await frame.getByRole("button", { name: "Full screen" }).click();
  await expect(frame.getByRole("button", { name: "Back into the chat" })).toBeVisible();
  const stage = await frame.locator("canvas").boundingBox();
  const controls = await frame.getByRole("region", { name: "Controls" }).boundingBox();
  expect(controls!.y).toBeGreaterThanOrEqual(stage!.y + stage!.height - 1);
});

test("in the view the person draws on the part, kept as theirs and told to the model, and erases a model's note drawn since, which Undo puts back as the model's", async ({ page }) => {
  const { call, document, frame } = await drawn(page);
  const kept = async () => ((await (await page.request.get(`/api/session/${document}/drawings`)).json()) as { drawings: Drawing[] }).drawings;
  // A model's note, drawn after the view read the document: Draw reads it again, and shows the note.
  expect((await call("draw_on_part", { name: "Thin wall", labels: [{ at: [10, 10, 20], text: "1.2 mm" }] })).result.isError).toBe(false);
  await frame.getByRole("button", { name: "Draw on the part" }).click();
  await expect(frame.getByRole("toolbar", { name: "Draw" })).toBeVisible();
  await expect(frame.getByTestId("viewport").getByText("1.2 mm")).toBeVisible();

  // A stroke dragged across the part: kept on the document as the person's, and the model told.
  const box = (await frame.locator("canvas").boundingBox())!;
  await page.mouse.move(box.x + box.width * 0.42, box.y + box.height * 0.45);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.58, box.y + box.height * 0.5, { steps: 12 });
  await page.mouse.up();
  await expect.poll(async () => (await kept()).filter((d) => d.by === "person").flatMap((d) => d.strokes).length).toBe(1);
  await expect.poll(() => page.evaluate(() => window.chat.told.at(-1) ?? "")).toContain("the person drew on the part: 1 drawing of theirs (1 stroke)");

  // The model's note deleted from the strip's list of drawings, as the person may in the app; Undo brings it back, the model's still.
  await frame.getByRole("button", { name: /^Drawings on the part/ }).click();
  await frame.getByRole("button", { name: "Delete Thin wall" }).click();
  await expect.poll(async () => (await kept()).map((d) => d.by)).toEqual(["person"]);
  await page.keyboard.press("Escape");
  await frame.getByRole("toolbar", { name: "Draw" }).getByRole("button", { name: "Undo" }).click();
  await expect.poll(async () => (await kept()).map((d) => [d.by, d.name])).toEqual([["person", "Drawing 1"], ["agent", "Thin wall"]]);
});

test("an assembly is pulled apart and drawn with its bought parts, from the view's row and the model's tool, the views asked of the server through the host", async ({ page }) => {
  const { frame } = await drawn(page, PROGRAMS.assembly["main.py"]);
  await frame.getByRole("button", { name: "Pull the pieces apart" }).click();
  await expect(frame.getByRole("slider", { name: "pulled apart" })).toBeVisible();
  await frame.getByRole("button", { name: "Bought parts" }).click();
  await expect(frame.getByRole("button", { name: "Drawing the bought parts…" })).toBeHidden({ timeout: 30_000 });
  const apart = await page.evaluate(() => window.viewTools.call("show_part", { apart: 0.5, view: "front" }));
  expect([apart.isError, apart.content[0].text]).toEqual([undefined, "The person's view now shows the part seen from the front, pulled apart 50%."]);
  await expect(frame.getByText(/did not come|not kept|Could not load/)).toHaveCount(0);
});

test("a mechanism's motion is moved from the view's row and posed by the model's tool", async ({ page }) => {
  const { frame } = await drawn(page, PROGRAMS.mechanism["main.py"]);
  await frame.getByRole("button", { name: "Move its motions" }).click();
  await expect(frame.getByRole("slider", { name: "spin motion" })).toBeVisible();
  const posed = await page.evaluate(() => window.viewTools.call("show_part", { motions: { spin: 90 } }));
  expect([posed.isError, posed.content[0].text]).toEqual([undefined, 'The person\'s view now shows the part posed at {"spin":90}.']);
  await expect(frame.getByRole("slider", { name: "spin motion" })).toHaveValue("90");
  // One it has not is said, and nothing moves.
  const unknown = await page.evaluate(() => window.viewTools.call("show_part", { motions: { lid: 45 } }));
  expect([unknown.isError, unknown.content[0].text]).toEqual([true, "the part has no motion named lid: its motions are spin"]);
  await expect(frame.getByRole("slider", { name: "spin motion" })).toHaveValue("90");
  // A value past its range is said too, and nothing moves: the view would pose it no further than 360.
  const past = await page.evaluate(() => window.viewTools.call("show_part", { motions: { spin: 500 } }));
  expect([past.isError, past.content[0].text]).toEqual([true, "spin: 500 is outside its range, 0 to 360"]);
  await expect(frame.getByRole("slider", { name: "spin motion" })).toHaveValue("90");
});

test("a call that names no document, as Claude opens the app by itself, lists the person's documents, and one picked is drawn", async ({ page }) => {
  const { frame } = await drawn(page, CUBE, undefined, async (call) => {
    await call("set_title", { title: "Picked from the list" });
    return { input: {}, result: (await call("list_documents", {})).result };
  });
  await frame.getByRole("button", { name: /Picked from the list/ }).click();
  await expect(frame.getByText("version 1")).toBeVisible({ timeout: 30_000 });
  await expect(frame.getByRole("banner")).toContainText("Picked from the list");
});

test("an unbuilt document's view is its header and a line in a frame that short, no stage standing empty, and shows the model the part once it is built", async ({ page }) => {
  const { call, frame } = await drawn(page, CUBE, undefined, async (call) => {
    const opened = await call("open_document", {});
    const id = JSON.parse(opened.result.content[0].text).document as string;
    return { input: { document: id }, result: (await call("show_document", { document: id })).result };
  });
  await expect(frame.getByRole("banner")).toContainText("nothing built yet");
  await expect(frame.getByText("Nothing is built yet: call build_project, then show_document.")).toBeVisible();
  await expect(frame.locator("canvas")).toHaveCount(0);
  await expect.poll(async () => (await page.locator("iframe").boundingBox())!.height).toBeLessThan(160);
  // The model's tool on it says there is nothing to show; once a version is built, the view reads it and shows it.
  const none = await page.evaluate(() => window.viewTools.call("show_part", {}));
  expect([none.isError, none.content[0].text]).toEqual([true, "Nothing is built in this document yet: there is nothing to show until a version is built."]);
  call.write("main.py", CUBE);
  expect((await call("build_project", { views: [] })).result.isError).toBe(false);
  const shown = await page.evaluate(() => window.viewTools.call("show_part", {}));
  expect([shown.isError, shown.content[0].text, shown.content[1]?.type]).toEqual([undefined, "The person's view, as they see it.", "image"]);
  await expect(frame.getByRole("banner")).toContainText("version 1");
});

test("in a frame that gives the page no WebGL, as T3 Code's in Electron on a software renderer, the view shows the build's pictures, asked for through the host, and says the 3D view is unavailable and why", async ({ playwright, baseURL }) => {
  await withoutWebGL(playwright, baseURL, async (page) => {
    const { frame } = await drawn(page);
    await expect(frame.getByRole("status").filter({ hasText: /^The 3D view is unavailable here: .+\. These are pictures of the part as built\.$/ })).toBeVisible();
    const picture = frame.getByRole("img", { name: "The part as built, seen from each side" });
    await expect.poll(() => picture.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth)).toBeGreaterThan(0);
    expect(await picture.getAttribute("src")).toMatch(/^data:image\/png;base64,/);
    await expect(frame.locator("canvas")).toHaveCount(0);
    // The model's tool cannot turn a picture: it says so, and what to use.
    const shown = await page.evaluate(() => window.viewTools.call("show_part", { view: "top" }));
    expect([shown.isError, shown.content[0].text]).toEqual([true, expect.stringMatching(/^the person's view cannot draw the part in 3D here \(.+\): it shows the pictures of the build; look shows you the part$/)]);
  });
});
