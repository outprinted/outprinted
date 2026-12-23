import { readFileSync } from "node:fs";
import { expect, type Locator, type Page } from "@playwright/test";
import { block, broken, py } from "../src/cad/build123d/programs.testing";
import { entryText } from "../src/shared/unzip.testing";
import { mcp } from "./mcp";
import { BRAND, inspector, interceptEvents, models, onTheDesktop, open as openPage, program, screenAt, seed, test, viewportTools, withoutWebGL, write } from "./page";

/** The app's name as it shows, and its id. */
const { name: NAME, id: ID } = BRAND;

/**
 * The viewport and program panel, through the real page. A document is seeded
 * through the document API, the page is opened on it, and interaction goes
 * through the same DOM events a user produces. World-to-screen projection
 * uses the viewport state the component exposes in development.
 */

const PLATE = py(`show(${block("length", "width", "thick")})`, "# A plate\n\n# Length of the plate\nlength = 80  # [20:1:200]\nwidth = 40\nthick = 10");

/** A bar `length` long turning round as `spin` goes 0 → 360. */
const BAR = py('bar = Box(length, 6, 6)\nbar.label = "bar"\nshow(bar)\n\ndef spin(angle):  # [0:360]\n    bar.location = Rot(0, 0, angle) * bar.location', "length = 40  # [20:1:80]");

/** The page on a document, its build line showing the part's size. */
async function open(page: Page, id: string) {
  await openPage(page, id);
  await expect(line(page)).toHaveText(/mm³|cm³/);
}

/** The status bar's line for the build on screen: size · volume · bodies. */
const line = (page: Page) => page.getByTestId("build-line");
const tab = (page: Page, name: RegExp) => inspector(page).getByRole("tab", { name });

/** The build meshes the page downloaded from now on, by their kept names (mesh/$name.ts). */
function meshDownloads(page: Page, id: string): string[] {
  const got: string[] = [];
  page.on("response", (r) => {
    const u = new URL(r.url());
    if (u.pathname.startsWith(`/api/session/${id}/mesh/`)) got.push(u.pathname);
  });
  return got;
}

/**
 * Hold the answers to the page's requests for `url`: the server answers each
 * at once, as it stands then (`answered`), and the page gets it only on
 * `release`, after whatever the test lets happen meanwhile.
 */
async function hold(page: Page, url: RegExp) {
  let release!: () => void;
  const released = new Promise<void>((r) => (release = r));
  let answer!: () => void;
  const answered = new Promise<void>((r) => (answer = r));
  await page.route(url, async (route) => {
    const response = await route.fetch();
    answer();
    await released;
    await route.fulfill({ response });
  });
  return { answered, release };
}

/** Let the page finish with what it has been handed: a few frames of its own. */
const settle = (page: Page) => page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 50)))));

/**
 * End a turn of the view where it would have ended, as the app does (viewportScene.ts `land`). Left to itself it glides on
 * a step a frame for a hundred frames and more, which drawn in software on a busy machine take half a minute.
 */
const land = (page: Page) =>
  page.evaluate(() => {
    const { controls } = (window as any).__viewport;
    controls.enableDamping = false;
    controls.update();
    controls.enableDamping = true;
  });

/** A count of the page's DOM nodes alive, once collected: those it shows, and any it no longer shows that something keeps. */
async function liveNodes(page: Page): Promise<() => Promise<number>> {
  const cdp = await page.context().newCDPSession(page);
  return async () => {
    await cdp.send("HeapProfiler.collectGarbage");
    return (await cdp.send("Memory.getDOMCounters")).nodes;
  };
}

/** How high the part on screen reaches. */
const top = (page: Page) =>
  page.evaluate(() => {
    const g = (window as any).__viewport.shown.mesh.geometry;
    g.computeBoundingBox();
    return Math.round(g.boundingBox.max.z);
  });

async function clickWorld(page: Page, x: number, y: number, z: number) {
  const p = await screenAt(page, x, y, z);
  await page.mouse.click(p.x, p.y);
}

test("loads a seeded part and reports its size", async ({ page }) => {
  const id = await seed(page, PLATE);
  await open(page, id);
  await expect(line(page)).toHaveText("80 × 40 × 10 mm · 32 cm³ · 1 body");
  // Docked beside the model, not behind a button, and it names the version.
  await expect(tab(page, /^History\s*1$/)).toBeVisible();
  await expect(page.getByText("Saved · v1")).toBeVisible();
  // A part that does not move has no Play button.
  await expect(page.getByRole("button", { name: "Play" })).toHaveCount(0);
  // Nothing hangs off the page at the tested width.
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test("a menu stays in the window and over the model at a window 680 px high (150 % on a 1080p screen): Export's last format is reached by scrolling it, Capture's words wrap inside the stage", async ({ page }) => {
  const id = await seed(page, PLATE);
  await page.setViewportSize({ width: 1115, height: 680 });
  await open(page, id);
  const panel = page.getByRole("dialog");
  await page.getByRole("button", { name: "Export" }).click();
  const last = panel.locator("a[download]").last();
  await expect(last).toBeAttached();
  expect((await panel.boundingBox())!.y + (await panel.boundingBox())!.height, "Export's menu ends in the window").toBeLessThanOrEqual(680);
  await last.scrollIntoViewIfNeeded();
  await expect(last).toBeInViewport();
  await page.keyboard.press("Escape");

  const { toolbar, more } = viewportTools(page);
  const capture = toolbar.getByRole("button", { name: "Capture", exact: true });
  if (await capture.isVisible()) await capture.click();
  else await more.click();
  await expect(panel.getByRole("button", { name: /^Orbit clip/ })).toBeVisible();
  const [over, under] = [(await panel.boundingBox())!, (await page.getByRole("main").boundingBox())!];
  expect(over.x >= under.x && over.x + over.width <= under.x + under.width, "Capture's menu inside the model").toBe(true);
});

test("the part is drawn when what is seen changes and at no other time, and each change is on screen by the next frames", async ({ page }) => {
  const id = await seed(page, PLATE);
  await open(page, id);
  // three.js counts the frames it draws.
  const drawn = () => page.evaluate(() => (window as any).__viewport.renderer.info.render.frame as number);
  /** Whether the canvas holds the scene as it is now: three.js drawing it once more, here, changes no pixel. The tests' software WebGL draws one scene the same way every time; a graphics card may not, to a pixel or two. */
  const onScreen = async () => {
    await settle(page);
    return page.evaluate(() => {
      const { renderer, scene, camera } = (window as any).__viewport;
      const shown = renderer.domElement.toDataURL();
      renderer.render(scene, camera);
      return renderer.domElement.toDataURL() === shown;
    });
  };
  // With nothing happening a second goes by without a frame, where a loop draws sixty.
  await expect
    .poll(async () => {
      const was = await drawn();
      await page.waitForTimeout(1000);
      return (await drawn()) - was;
    })
    .toBe(0);
  expect(await onScreen()).toBe(true);

  // A face selected is painted.
  await clickWorld(page, 40, 20, 10);
  await expect(page.getByText(/planar \(normal \(0, 0, 1\)\) face, 3200mm² at \[40, 20, 10\]/)).toBeVisible();
  expect(await onScreen()).toBe(true);
  // Measuring: the edge under the cursor lights up, one picked reads its length, two picked are joined, and Esc clears them.
  await page.getByRole("radio", { name: "Measure" }).click();
  const edge = await screenAt(page, 40, 0, 10);
  await page.mouse.move(edge.x, edge.y);
  expect(await onScreen()).toBe(true);
  await page.mouse.click(edge.x, edge.y);
  await expect(page.locator("main").getByText(/^edge 80 mm/).first()).toBeVisible();
  await clickWorld(page, 40, 40, 10);
  await expect(page.locator("main").getByText("parallel · 40 mm apart").first()).toBeVisible();
  expect(await onScreen()).toBe(true);
  await page.keyboard.press("Escape");
  await expect(page.locator("main").getByText(/Click an edge, or a point on a face/)).toBeVisible();
  expect(await onScreen()).toBe(true);
  // A dot drawn.
  await page.getByRole("radio", { name: "Draw" }).click();
  await clickWorld(page, 60, 20, 10);
  await expect.poll(() => page.evaluate(() => (window as any).__viewport.ink.strokes.size)).toBe(1);
  expect(await onScreen()).toBe(true);
  // The part cut open, and the plane moved.
  await page.getByRole("button", { name: "Section", exact: true }).click();
  await expect(page.getByText("section: Y = 0 mm")).toBeVisible();
  expect(await onScreen()).toBe(true);
  await page.getByLabel("section offset").fill("20");
  await expect(page.getByText("section: Y = 20 mm")).toBeVisible();
  expect(await onScreen()).toBe(true);
});

test("a measurement goes with the geometry it was made on: a new build clears it, reading and all", async ({ page }) => {
  const id = await seed(page, PLATE);
  await open(page, id);
  await page.getByRole("radio", { name: "Measure" }).click();
  const edge = await screenAt(page, 40, 0, 10);
  await page.mouse.click(edge.x, edge.y);
  await expect(page.locator("main").getByText(/^edge 80 mm/).first()).toBeVisible();
  const call = await mcp(page);
  await call("open_document", { id });
  call.write("main.py", PLATE.replace("length = 80", "length = 90"));
  await call("build_project", {});
  await expect(line(page)).toHaveText(/^90 × 40 × 10 mm/);
  // The hint asks for a pick again, with no reading of the old part to add to a message.
  await expect(page.locator("main").getByText(/Click an edge, or a point on a face/)).toBeVisible();
  await expect(page.locator("main").getByText(/^edge 80 mm/).filter({ visible: true })).toHaveCount(0);
});

test("Measure picks only what is seen at the pointer: an edge behind a nearer face is not picked, and one the section cuts the face away from is", async ({ page }) => {
  // A wall in front of a plate, from the camera the page opens with: the plate's front top edge, 40 mm long, runs behind the wall.
  const id = await seed(page, py(`show(${block(40, 40, 4)} + Pos(0, -20, 0) * ${block(40, 4, 40)})`));
  await open(page, id);
  await page.getByRole("radio", { name: "Measure" }).click();
  const reading = page.locator("main").getByText(/^(edge|point|circle)\b/).first();
  const behind = await screenAt(page, 10, 0, 4);
  await page.mouse.move(behind.x, behind.y);
  await page.mouse.click(behind.x, behind.y);
  // The wall's front face, at y = -20, is what the pointer is on.
  await expect(reading).toHaveText(/^point \([\d.]+, -20, [\d.]+\)$/);
  await page.keyboard.press("Escape");

  // Cut away, the wall hides nothing: the edge is picked.
  await page.getByRole("button", { name: "Section", exact: true }).click();
  await page.getByLabel("section offset").fill("-11");
  await expect(page.getByText("section: Y = -11 mm")).toBeVisible();
  await page.mouse.click(behind.x, behind.y);
  await expect(reading).toHaveText(/^edge 40 mm/);
});

test("selecting a face puts a chip in the prompt, and an agent outside the app sees it", async ({ page }) => {
  const id = await seed(page, PLATE);
  await open(page, id);
  const call = await mcp(page);
  await call("open_document", { id });
  const pointed = async () => (await call("pointed", {})).result.content[0].text as string;
  // The middle of the top face is visible from the default camera.
  await clickWorld(page, 40, 20, 10);
  const chip = page.getByText(/planar \(normal \(0, 0, 1\)\) face, 3200mm² at \[40, 20, 10\]/);
  await expect(chip).toBeVisible();
  await expect.poll(pointed).toMatch(/^The user has selected a face of the current model in the viewport: planar \(normal \(0, 0, 1\)\) face, 3200mm² at \[40, 20, 10\]/);
  // Clicking it again deselects, for both.
  await clickWorld(page, 40, 20, 10);
  await expect(chip).toHaveCount(0);
  await expect.poll(pointed).toBe("Nothing is selected or drawn in the app now.");
});

/** A plate with a post standing on it: the post's top comes by the post's own numbers, none of them the plate's. */
const POST = py(
  "plate = Box(width, 40, 5, align=(Align.CENTER, Align.CENTER, Align.MIN))\npost = Pos(post_x, 0, 5) * Cylinder(6, high, align=(Align.CENTER, Align.CENTER, Align.MIN))\nshow(plate + post)",
  "width = 80  # [60:1:120]\npost_x = 10  # [0:1:25]\nhigh = 12  # [5:1:30]",
);

test("a face picked shows the lines it came by, only the sliders those read, and the plain numbers in them, each of which is set there", async ({ page }) => {
  const id = await seed(page, POST);
  await open(page, id);
  const tabbed = inspector(page);
  const rows = () => tabbed.locator("[data-param]:visible").evaluateAll((all) => all.map((r) => r.getAttribute("data-param")).sort());
  const every = ["high", "material", "post_x", "width"];
  await expect.poll(rows).toEqual(every);
  const top = await screenAt(page, 10, 0, 17);
  await page.mouse.click(top.x, top.y);
  const face = tabbed.getByRole("region", { name: "Selected face" });
  await expect(face).toContainText("Cylinder(6, high, align=(Align.CENTER, Align.CENTER, Align.MIN))");
  expect(await rows()).toEqual(["high", "post_x"]);
  // No slider has the post's radius: it is written out in the call.
  const radius = face.getByRole("textbox", { name: "Radius" });
  await expect(radius).toHaveValue("6");
  await radius.fill("8");
  await radius.press("Enter");
  await expect.poll(() => program(page, id)).toContain("Cylinder(8, high,");
  // The same face of the part as it is built now, and its number as the program has it.
  await expect(radius).toHaveValue("8");
  await expect(page.getByText("planar (normal (0, 0, 1)) face, 201mm² at [10, 0, 17]")).toBeVisible();
  await face.getByRole("button", { name: "Show all" }).click();
  await expect.poll(rows).toEqual(every);
});

test("a picked face's numbers at 0 are folded away until asked for, and one set to 0 there stays", async ({ page }) => {
  const id = await seed(page, POST);
  await open(page, id);
  const face = inspector(page).getByRole("region", { name: "Selected face" });
  const [y, z] = ["Y", "Z"].map((name) => face.getByRole("textbox", { name, exact: true }));
  const set = async (field: Locator, value: string) => {
    await field.fill(value);
    await field.press("Enter");
  };
  const top = await screenAt(page, 10, 0, 17);
  await page.mouse.click(top.x, top.y);
  await expect(z!).toHaveValue("5");
  await expect(y!).toHaveCount(0);
  await face.getByRole("button", { name: "1 more number at 0" }).click();
  await expect(y!).toHaveValue("0");
  await set(y!, "4");
  await expect.poll(() => program(page, id)).toContain("Pos(post_x, 4, 5)");
  // Something else than 0 now, it has nothing to fold: not as it is picked again, nor as it is set back to 0 then.
  await expect(face.getByRole("button", { name: /at 0$/ })).toHaveCount(0);
  await page.getByRole("button", { name: /^Remove planar/ }).click();
  await expect(face).toHaveCount(0);
  const moved = await screenAt(page, 10, 4, 17);
  await page.mouse.click(moved.x, moved.y);
  await expect(y!).toHaveValue("4");
  await set(y!, "0");
  await expect.poll(() => program(page, id)).toContain("Pos(post_x, 0, 5)");
  await expect(y!).toHaveValue("0");
});

test("a face picked is dragged by its handles: each turns the number that moves it that way, as one version", async ({ page }) => {
  const id = await seed(page, POST);
  await open(page, id);
  const top = await screenAt(page, 10, 0, 17);
  await page.mouse.click(top.x, top.y);
  const handles = page.getByTestId("face-handles");
  const along = handles.getByRole("slider", { name: "Post x" });
  await expect(along).toBeVisible();
  await expect(along).toHaveAttribute("aria-valuenow", "10");
  // As far over the screen as the post goes for 8 mm: its number follows the hand.
  const [from, to] = [await screenAt(page, 10, 0, 17), await screenAt(page, 18, 0, 17)];
  const grip = (await along.boundingBox())!;
  const at = { x: grip.x + grip.width / 2, y: grip.y + grip.height / 2 };
  await page.mouse.move(at.x, at.y);
  await page.mouse.down();
  await page.mouse.move(at.x + (to.x - from.x) / 2, at.y + (to.y - from.y) / 2, { steps: 4 });
  await page.mouse.move(at.x + to.x - from.x, at.y + to.y - from.y, { steps: 4 });
  await expect(along).toHaveAttribute("aria-valuenow", "18");
  await page.mouse.up();
  await expect.poll(() => program(page, id)).toContain("post_x = 18  # [0:1:25]");
  // Past the program's range is its end; the keyboard turns it too, and the face stays picked.
  await along.press("ArrowRight");
  await expect.poll(() => program(page, id)).toContain("post_x = 19  # [0:1:25]");
  await expect(inspector(page).getByRole("region", { name: "Selected face" })).toBeVisible();
  const versions = await page.request.get(`/api/session/${id}/document`).then(async (r) => ((await r.json()) as { view: { history: Array<{ label: string }> } }).view.history.map((h) => h.label));
  expect(versions.slice(1)).toEqual(["set post_x", "set post_x"]);
});

test("a plain click replaces the selection, Shift-click extends it", async ({ page }) => {
  const id = await seed(page, PLATE);
  await open(page, id);
  const top = page.getByText(/planar \(normal \(0, 0, 1\)\) face, 3200mm² at \[40, 20, 10\]/);
  const front = page.getByText(/planar \(normal \(0, -1, 0\)\) face, 800mm² at \[40, 0, 5\]/);
  await clickWorld(page, 40, 20, 10);
  await expect(top).toBeVisible();
  // Plain click on another face: the first one is dropped.
  await clickWorld(page, 40, 0, 5);
  await expect(front).toBeVisible();
  await expect(top).toHaveCount(0);
  // Shift-click adds to it.
  await page.keyboard.down("Shift");
  await clickWorld(page, 40, 20, 10);
  await page.keyboard.up("Shift");
  await expect(front).toBeVisible();
  await expect(top).toBeVisible();
});

test("a video attached to the composer shows as a clip with a frame, ready to send", async ({ page }) => {
  const id = await seed(page, PLATE);
  await models(page, {
    agents: [
      {
        id: "acp/opencode",
        name: "opencode",
        about: "opencode on this machine.",
        models: [{ id: "acp/opencode/gemini-3.8-flash-high", name: "google/gemini-3.8-flash", label: "Gemini 3.8 Flash", levels: ["low", "medium", "high"] }],
      },
    ],
  });
  await open(page, id);
  await page.locator('input[type="file"]').setInputFiles("e2e/fixtures/turn.webm");
  await expect(page.getByText("▶ #1")).toBeVisible();
  // The clip is held whole as a data URL of its own type, with a frame for the chip.
  await expect(page.locator('img[alt="turn.webm"]')).toBeVisible();
  const src = await page.locator('img[alt="turn.webm"]').getAttribute("src");
  expect(src).toMatch(/^data:image\/jpeg/);
  await expect(page.getByText("10KB")).toBeVisible();
  // A photo still goes through as an image next to it.
  await page.locator('input[type="file"]').setInputFiles({ name: "ref.png", mimeType: "image/png", buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64") });
  await expect(page.locator('img[alt="ref.png"]')).toBeVisible();
});

test("the section plane can be moved to another axis and offset", async ({ page }) => {
  const id = await seed(page, PLATE);
  await open(page, id);
  const section = () => page.evaluate(() => {
    const st = (window as any).__viewport;
    const planes = st.shown.mesh.material.clippingPlanes as Array<{ normal: { x: number; y: number; z: number }; constant: number }>;
    return { ...st.section, clip: planes.map((p) => [p.normal.x, p.normal.y, p.normal.z, p.constant]) };
  });
  await page.getByRole("button", { name: "Section", exact: true }).click();
  // On by default across Y through the origin, which is the plate's near face,
  // so the plane sits at the edge of its range.
  await expect(page.getByText("section: Y = 0 mm")).toBeVisible();
  expect(await section()).toEqual({ on: true, plane: { axis: "y", offset: 0 }, clip: [[0, 1, 0, -0]] });
  // Cut across X instead: the slider spans the plate's length.
  await page.getByRole("button", { name: "x", exact: true }).click();
  const slider = page.getByLabel("section offset");
  await expect(slider).toHaveAttribute("min", "0");
  await expect(slider).toHaveAttribute("max", "80");
  await slider.fill("30");
  await expect(page.getByText("section: X = 30 mm")).toBeVisible();
  expect(await section()).toEqual({ on: true, plane: { axis: "x", offset: 30 }, clip: [[1, 0, 0, -30]] });
  // Off again: nothing is clipped, and the plane is remembered.
  await expect(page.getByRole("button", { name: "Section", exact: true })).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("button", { name: "Section", exact: true }).click();
  expect(await section()).toEqual({ on: false, plane: { axis: "x", offset: 30 }, clip: [] });
});

test("a document opened in the same page cuts at its own plane: the one before's is none of its", async ({ page }) => {
  const a = await seed(page, PLATE);
  const b = await seed(page, py(`show(${block(30, 20, 5)})`));
  const call = await mcp(page);
  await call("set_title", { title: "Cut plate", document: a });
  await call("set_title", { title: "Uncut block", document: b });
  await open(page, a);
  await page.getByRole("button", { name: "Section", exact: true }).click();
  await page.getByRole("button", { name: "x", exact: true }).click();
  await page.getByLabel("section offset").fill("30");
  await expect(page.getByText("section: X = 30 mm")).toBeVisible();

  await page.getByTitle("Switch or rename a part, start a new one, or open an example").click();
  await page.getByRole("dialog").getByRole("button", { name: /^Uncut block/ }).click();
  await expect(line(page)).toHaveText(/^30 × 20 × 5 mm/);
  // The plane the stage keeps, which goes with a message and cuts a model's pictures, is the block's own.
  expect(await page.evaluate(() => (window as any).__viewport.section.plane)).toEqual({ axis: "y", offset: 0 });
});

test("editing a slider range writes the [min:step:max] comment into the program", async ({ page }) => {
  const id = await seed(page, PLATE);
  await open(page, id);
  const slider = inspector(page).locator('input[type="range"]').first();
  await expect(slider).toHaveAttribute("max", "200");
  await page.getByRole("button", { name: "range of length" }).click();
  const max = page.getByRole("textbox", { name: "max of length" });
  await expect(max).toHaveValue("200");
  await max.fill("300");
  await max.press("Enter");
  await expect(slider).toHaveAttribute("max", "300");
  await expect.poll(() => program(page, id)).toMatch(/length = 80 {2}# \[20:1:300\]\n/);
  // A parameter without an annotation gets one.
  await page.getByRole("button", { name: "range of width" }).click();
  const step = page.getByRole("textbox", { name: "step of width" });
  await step.fill("5");
  await step.press("Enter");
  await expect(inspector(page).locator('input[type="range"]').nth(1)).toHaveAttribute("step", "5");
  await expect.poll(() => program(page, id)).toMatch(/width = 40 {2}# \[0:5:80\]\n/);
});

test("check ranges sweeps the sliders and says which are not a part at their ends", async ({ page }) => {
  // A bore that runs past the outside diameter at the top of its own range,
  // and a parameter the geometry never reads.
  const id = await seed(
    page,
    py("show(Pos(0, 0, 10) * Cylinder(od / 2, 20) - Pos(0, 0, 10) * Cylinder(bore / 2, 22))", "# Outside diameter\nod = 12  # [8:1:20]\n# Bore\nbore = 6  # [3:0.5:20]\n# Chamfer\nchamfer = 1  # [0:0.5:3]"),
  );
  await open(page, id);
  // Opened, the panel offers the check; asked, it says what it sampled
  // rather than that the part is safe.
  await inspector(page).getByRole("button", { name: "Check ranges" }).click();
  await expect(page.getByRole("img", { name: /^Builds at 8 and 20/ })).toBeVisible();
  await expect(page.getByText("2 of 3 sampled parameters have a problem at a range end.")).toBeVisible();
  await expect(page.getByText("wired to nothing")).toBeVisible();
  await expect(page.getByText(/Builds from 3 to .*nothing came out/)).toBeVisible();
  // Having checked once, there is nothing left to press: the control says so.
  await expect(page.getByText("Ranges sampled")).toBeVisible();
  await expect(page.getByRole("button", { name: "Check ranges" })).toHaveCount(0);
  // The status bar has the same verdict, and takes the user to the parameter.
  await page.getByRole("region", { name: "Build status" }).getByText("things to look at").click();
  await expect(page.getByRole("button", { name: "chamfer changes nothing" })).toBeVisible();
  await page.getByRole("button", { name: "chamfer changes nothing" }).click();
  await expect(page.locator('[data-param="chamfer"]')).toHaveClass(/flash/);
  await expect(page.locator("#param-chamfer")).toBeFocused();
  // The verdict belongs to the program that was swept: move a slider and the
  // panel checks the program it is now, which is a different od.
  const slider = inspector(page).locator('input[type="range"]').first();
  await slider.fill("14");
  await slider.dispatchEvent("pointerup");
  await expect(page.getByRole("img", { name: /^Builds at 8 and 20/ })).toBeVisible();
  await expect(page.getByText("wired to nothing")).toBeVisible();
});

test("a page opening a document checks nothing: the panel offers the check rather than running it", async ({ page }) => {
  const id = await seed(page, PLATE);
  await open(page, id);
  // Opening is looking. (A version's own check, made ahead of an ask as it lands, this server makes none of: without-agent.spec.ts.)
  await page.waitForTimeout(1000);
  await expect(inspector(page).getByRole("button", { name: "Check ranges" })).toBeVisible();
  await expect(inspector(page).getByText(/Checking…|Ranges sampled/)).toHaveCount(0);
});

test("the status bar's pass claims only what was checked: ranges not yet sampled are said, and a document with no part yet shows no pass", async ({ page }) => {
  const id = await seed(page, py(`show(${block("length", 40, 10)})`, "length = 80  # [20:1:200]"));
  await open(page, id);
  const bar = page.getByRole("main", { name: "Model" }).getByRole("region", { name: "Build status" });
  await expect(bar.getByText("Checks passed · ranges not checked", { exact: true })).toBeVisible();
  await inspector(page).getByRole("button", { name: "Check ranges" }).click();
  await expect(bar.getByText("Checks passed", { exact: true })).toBeVisible();

  await page.goto("/");
  await expect(bar.getByText("No part yet", { exact: true })).toBeVisible();
  await expect(bar.locator(".text-success")).toHaveCount(0);
});

test("a program's warning is said once in the status bar's report, its first sentence over the rest, in its own words", async ({ page }) => {
  const id = await seed(page, py(`import warnings\nwarnings.warn("the fillet is left off. Its edge is shorter than its radius")\nshow(${block(20)})`));
  await open(page, id);
  await page.getByRole("main", { name: "Model" }).getByRole("region", { name: "Build status" }).getByText(/^Checks passed|things? to look at/).click();
  const item = page.getByRole("dialog").getByRole("listitem").filter({ hasText: "the fillet is left off" });
  await expect(item).toContainText(/Its edge is shorter than its radius \(line \d+\)/);
  const said = await item.innerText();
  expect(said.match(/the fillet is left off/g)).toHaveLength(1);
  expect(said).not.toContain("UserWarning");
});

test("a finding of the status bar's report that says where it is turns the view to that place and rings it, named, until Escape", async ({ page }) => {
  // A plate with a fin 0.3 mm thick standing on it at x = 20.
  const id = await seed(page, py(`show(${block(40, 40, 5)} + Pos(20, 0, 5) * ${block(0.3, 40, 15)})`));
  await open(page, id);
  await page.getByRole("main", { name: "Model" }).getByRole("region", { name: "Build status" }).getByText(/^Checks passed|things? to look at/).click();
  const wall = page.getByRole("dialog").getByRole("button", { name: /Thinnest wall about 0\.3 mm/ });
  await expect(wall).toHaveAttribute("title", "Show where it is on the part");
  await wall.click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  const label = page.getByTestId("spot-label");
  await expect(label).toBeVisible();
  await expect(label).toHaveText("thinnest wall");
  // The ring is on the fin, and the view, done turning, looks at it.
  const ring = () =>
    page.evaluate(() => {
      const st = (window as any).__viewport;
      return { visible: st.spotRing.visible, at: st.spotRing.position.toArray() as number[], target: st.controls.target.toArray() as number[], flying: !!st.flight };
    });
  await expect.poll(async () => (await ring()).flying, { timeout: 5000 }).toBe(false);
  const shown = await ring();
  expect(shown.visible).toBe(true);
  expect(Math.abs(shown.at[0] - 20.15)).toBeLessThan(1);
  expect(shown.at[2]).toBeGreaterThan(5);
  shown.target.forEach((v, i) => expect(Math.abs(v - shown.at[i])).toBeLessThan(0.01));
  // The label sits on the ring.
  const [spot, box] = [await screenAt(page, shown.at[0], shown.at[1], shown.at[2]), (await label.boundingBox())!];
  expect(Math.abs(box.x + box.width / 2 - spot.x)).toBeLessThan(4);
  await page.keyboard.press("Escape");
  await expect(label).toBeHidden();
  expect((await ring()).visible).toBe(false);
});

test("a slider re-renders the part and makes one version", async ({ page }) => {
  const id = await seed(page, PLATE);
  await open(page, id);
  const slider = inspector(page).locator('input[type="range"]').first();
  await expect(slider).toHaveValue("80");
  await slider.fill("100");
  await slider.dispatchEvent("pointerup");
  await expect(line(page)).toHaveText("100 × 40 × 10 mm · 40 cm³ · 1 body");
  // A second, separate drag of the same slider is a second undo step.
  await slider.fill("120");
  await slider.dispatchEvent("pointerup");
  await expect(line(page)).toHaveText("120 × 40 × 10 mm · 48 cm³ · 1 body");
  await tab(page, /^History/).click();
  await expect(inspector(page).getByText("set Length of the plate")).toHaveCount(2);
  await expect(inspector(page).getByText("current")).toHaveCount(1);
});

test.describe("at nine in the morning where the person is, in a twelve-hour locale", () => {
  // A zone where it is nine now, whatever the hour where the test runs; Etc/GMT's zones are named with the sign turned round.
  const ahead = ((((9 - new Date().getUTCHours()) % 24) + 36) % 24) - 12;
  test.use({ locale: "en-US", timezoneId: `Etc/GMT${ahead > 0 ? "-" : "+"}${Math.abs(ahead)}` });

  test("History and the switcher write a version's time as the chat beside them does: 9:46 AM, not 09:46 AM", async ({ page }) => {
    const id = await seed(page, PLATE);
    await open(page, id);
    await tab(page, /^History/).click();
    // Ten, where the hour turned while the test ran.
    await expect(inspector(page).getByText(/^(9|10):\d\d AM$/)).toBeVisible();
    await page.getByTitle(/^Switch or rename/).click();
    await expect(page.getByRole("dialog").getByText(/^(9|10):\d\d AM$/).first()).toBeVisible();
  });
});

test("with auto render off, changes wait for Render and build as one version", async ({ page }) => {
  const id = await seed(page, PLATE);
  await open(page, id);
  const sent: string[] = [];
  page.on("request", (r) => {
    if (r.method() === "POST" && new URL(r.url()).pathname === `/api/session/${id}/document`) sent.push(r.postData() ?? "");
  });
  const mode = inspector(page).getByRole("button", { name: "Render mode" });
  await expect(mode).toHaveText("Auto");
  await mode.click();
  await page.getByRole("menuitemradio", { name: "Render on click" }).click();
  await expect(mode).toHaveText("Manual");
  // Nothing waiting: no Render button at all.
  const render = inspector(page).getByRole("button", { name: /^Render(?! mode)/ });
  await expect(render).toHaveCount(0);
  const slider = inspector(page).locator('input[type="range"]').first();
  await slider.fill("100");
  await slider.dispatchEvent("pointerup");
  await expect(render).toHaveText("Render· 1");
  await page.waitForTimeout(300);
  expect(sent).toEqual([]);
  await expect(line(page)).toHaveText(/^80 × 40 × 10 mm/);
  await render.click();
  await expect(line(page)).toHaveText("100 × 40 × 10 mm · 40 cm³ · 1 body");
  await expect(render).toHaveCount(0);
  await tab(page, /^History/).click();
  await expect(inspector(page).getByText("set Length of the plate")).toHaveCount(1);
  // Remembered in this browser.
  await open(page, id);
  await tab(page, /^Parameters/).click();
  await expect(mode).toHaveText("Manual");
});

test("a write from elsewhere while the panel holds an edit keeps both: a drag not let go, and Manual's values", async ({ page }) => {
  const id = await seed(page, PLATE);
  await page.clock.install();
  await open(page, id);
  // Another tab, or an MCP client, changes the program while a value is in hand here.
  const elsewhere = (name: string, value: number) => page.request.post(`/api/session/${id}/document`, { data: { op: "edit", edits: [{ op: "set", name, value }] } });
  const slider = inspector(page).locator('input[type="range"]').first();

  // A drag held still: the other write lands first, and letting go keeps it.
  // The page's clock stands still while it is held, however long the other
  // write takes to build: a value held still for a moment is built by itself
  // (state/panel.ts PAUSE_MS), the drag going on.
  await page.clock.pauseAt(Date.now() + 1000);
  await slider.fill("100");
  expect((await (await elsewhere("width", 60)).json()).ok).toBe(true);
  await expect(line(page)).toHaveText(/^80 × 60 × 10 mm/);
  await expect(slider).toHaveValue("100");
  await slider.dispatchEvent("pointerup");
  await expect(line(page)).toHaveText(/^100 × 60 × 10 mm/);
  await page.clock.resume();

  // Manual: a value waiting for Render stays waiting, on top of the other write.
  const mode = inspector(page).getByRole("button", { name: "Render mode" });
  await mode.click();
  await page.getByRole("menuitemradio", { name: "Render on click" }).click();
  await slider.fill("120");
  await slider.dispatchEvent("pointerup");
  const render = inspector(page).getByRole("button", { name: /^Render(?! mode)/ });
  await expect(render).toHaveText("Render· 1");
  expect((await (await elsewhere("thick", 20)).json()).ok).toBe(true);
  await expect(line(page)).toHaveText(/^100 × 60 × 20 mm/);
  await expect(slider).toHaveValue("120");
  await expect(render).toHaveText("Render· 1");
  await render.click();
  await expect(line(page)).toHaveText(/^120 × 60 × 20 mm/);
});

test("a drag builds where it rests and where it is let go, not the steps on the way, and a value it moved on from does not hold the next back", async ({ page }) => {
  const id = await seed(page, PLATE);
  await page.clock.install();
  await open(page, id);
  // Every render the page asks for is slow, as a real part's is: none is answered until let through.
  const sent: number[] = [];
  let through = () => {};
  const held = new Promise<void>((r) => (through = r));
  await page.route(`**/api/session/${id}/document`, async (route) => {
    sent.push(...JSON.parse(route.request().postData() ?? "{}").edits.map((e: { value: number }) => e.value));
    await held;
    await route.continue();
  });
  const slider = inspector(page).locator('input[type="range"]').first();
  // The drag's moments on the page's own clock: 80 ms between two steps is
  // that, however slowly the browser goes, short of the rest it builds after
  // (state/panel.ts PAUSE_MS).
  await page.clock.pauseAt(Date.now() + 1000);
  for (const v of [90, 100, 110, 120, 130]) {
    await slider.fill(String(v));
    await page.clock.runFor(80);
  }
  // Moving, not let go: nothing is built yet.
  await page.waitForTimeout(200);
  expect(sent).toEqual([]);
  // At rest on 130, the drag going on: that one is built, and the steps on the way were dragged past.
  await page.clock.runFor(200);
  await expect.poll(() => sent).toEqual([130]);
  // On to 150 and let go before 130 is answered: it goes at once, not after it.
  await slider.fill("150");
  await page.clock.runFor(50);
  await slider.dispatchEvent("pointerup");
  await expect.poll(() => sent).toEqual([130, 150]);
  through();
  await expect(line(page)).toHaveText("150 × 40 × 10 mm · 60 cm³ · 1 body");
  // One drag is one version, whichever of its values were built.
  await tab(page, /^History/).click();
  await expect(inspector(page).getByText("set Length of the plate")).toHaveCount(1);
});

test("Undo pressed again goes one further back, whether the view came back between the presses or not", async ({ page }) => {
  const id = await seed(page, PLATE);
  await open(page, id);
  const slider = inspector(page).locator('input[type="range"]').first();
  for (const v of ["100", "120"]) {
    await slider.fill(v);
    await slider.dispatchEvent("pointerup");
    await expect(line(page)).toHaveText(new RegExp(`^${v} × 40 × 10 mm`));
  }
  const undo = page.getByRole("button", { name: "Undo" });
  // One at a time: back to 100, then on to 80, not forward to 120 again.
  await undo.click();
  await expect(line(page)).toHaveText(/^100 × 40 × 10 mm/);
  await undo.click();
  await expect(line(page)).toHaveText(/^80 × 40 × 10 mm/);

  // Twice before the view comes back: two steps back as well, with no version made twice.
  const quick = await seed(page, PLATE);
  await open(page, quick);
  for (const v of ["100", "120"]) {
    await slider.fill(v);
    await slider.dispatchEvent("pointerup");
    await expect(line(page)).toHaveText(new RegExp(`^${v} × 40 × 10 mm`));
  }
  await undo.click();
  await undo.click();
  await expect(line(page)).toHaveText(/^80 × 40 × 10 mm/);
  await tab(page, /^History/).click();
  await expect(inspector(page).getByText("revert to #2")).toHaveCount(1);
  await expect(inspector(page).getByText("revert to #1")).toHaveCount(1);
});

test("a value set while the person's rendering is at its ceiling is kept and goes again after the wait the server names, not dropped as not applied", async ({ page }) => {
  const id = await seed(page, PLATE);
  await open(page, id);
  // The first edit turned away as the server turns one away with every render slot of the person's taken (shared/limits.ts), the next let through.
  let turned = 0;
  await page.route(`**/api/session/${id}/document`, async (route) => {
    if (route.request().method() !== "POST" || turned++ > 0) return route.continue();
    await route.fulfill({ status: 429, contentType: "application/json", headers: { "retry-after": "1" }, body: JSON.stringify({ error: "too many renders at once (8); try again in a moment" }) });
  });
  const slider = inspector(page).locator('input[type="range"]').first();
  await slider.fill("120");
  await slider.dispatchEvent("pointerup");
  await expect.poll(() => turned).toBe(1);
  // Turned away for now: the value stays as set, and nothing says it was not applied; then it goes, and builds.
  await expect(inspector(page).locator('input[type="text"]').first()).toHaveValue("120");
  await expect(line(page)).toHaveText(/^120 × 40 × 10 mm/);
  expect(turned).toBe(2);
  await expect(page.getByText(/^Not applied/)).toHaveCount(0);
});

test("Redo goes forward again over what Undo went back over, by its button, Ctrl+Shift+Z or Ctrl+Y, and is gone once anything else makes a version", async ({ page }) => {
  const id = await seed(page, PLATE);
  await open(page, id);
  const slider = inspector(page).locator('input[type="range"]').first();
  for (const v of ["100", "120"]) {
    await slider.fill(v);
    await slider.dispatchEvent("pointerup");
    await expect(line(page)).toHaveText(new RegExp(`^${v} × 40 × 10 mm`));
  }
  const undo = page.getByRole("button", { name: "Undo" });
  const redo = page.getByRole("button", { name: "Redo" });
  // Nothing undone yet: nothing to redo.
  await expect(redo).toHaveCount(0);
  await undo.click();
  await expect(line(page)).toHaveText(/^100 × 40 × 10 mm/);
  await undo.click();
  await expect(line(page)).toHaveText(/^80 × 40 × 10 mm/);
  await redo.click();
  await expect(line(page)).toHaveText(/^100 × 40 × 10 mm/);
  // Outside a text box, as Undo's Ctrl+Z, once the last step's build is done, as its button waits.
  await expect(redo).toBeEnabled();
  await page.keyboard.press("Control+y");
  await expect(line(page)).toHaveText(/^120 × 40 × 10 mm/);
  // As far as where Undo started: no further.
  await expect(redo).toHaveCount(0);
  await expect(undo).toBeEnabled();
  await page.keyboard.press("Control+z");
  await expect(line(page)).toHaveText(/^100 × 40 × 10 mm/);
  await expect(redo).toBeEnabled();
  await page.keyboard.press("Control+Shift+z");
  await expect(line(page)).toHaveText(/^120 × 40 × 10 mm/);
  await undo.click();
  await expect(line(page)).toHaveText(/^100 × 40 × 10 mm/);
  await expect(redo).toBeVisible();
  // A change of the person's own: what was undone is not there to redo any more.
  await slider.fill("90");
  await slider.dispatchEvent("pointerup");
  await expect(line(page)).toHaveText(/^90 × 40 × 10 mm/);
  await expect(redo).toHaveCount(0);
});

/** A plate whose thickness, in millimeters, is a parameter. */
const WALL = py(`show(${block(20, 20, "wall")})`, "# Wall thickness in mm\nwall = 2  # [1:0.5:5]");

test("Escape in a number field takes back what was typed there, sent or not, and nothing renders", async ({ page }) => {
  const id = await seed(page, WALL);
  await page.clock.install();
  await open(page, id);
  const sent: string[] = [];
  page.on("request", (r) => r.method() === "POST" && new URL(r.url()).pathname === `/api/session/${id}/document` && sent.push(r.postData() ?? ""));
  const field = page.locator("#param-wall");
  // On the page's own clock: typed and taken back within the rest a value is built after (state/panel.ts PAUSE_MS), however slowly the browser goes.
  await page.clock.pauseAt(Date.now() + 1000);
  await field.fill("3");
  await field.press("Escape");
  await expect(field).toHaveValue("2");
  await page.clock.runFor(1500);
  await page.waitForTimeout(200);
  expect(sent).toEqual([]);
  await expect(line(page)).toHaveText(/^20 × 20 × 2 mm/);
});

test("Check ranges asked twice in a row runs the check once", async ({ page }) => {
  const id = await seed(page, PLATE);
  await open(page, id);
  let asked = 0;
  page.on("request", (r) => r.method() === "POST" && new URL(r.url()).pathname === `/api/session/${id}/params` && asked++);
  await inspector(page).getByRole("button", { name: "Check ranges" }).dblclick();
  await expect(inspector(page).getByText("Ranges sampled")).toBeVisible();
  expect(asked).toBe(1);
});

test("reset puts a value back to the accepted revision, and undo brings it back", async ({ page }) => {
  const id = await seed(page, PLATE);
  await open(page, id);
  const slider = inspector(page).locator('input[type="range"]').first();
  await slider.fill("150");
  await slider.dispatchEvent("pointerup");
  await expect(line(page)).toHaveText(/^150 × 40 × 10 mm/);
  const reset = inspector(page).getByRole("button", { name: "Reset length" });
  await expect(reset).toHaveAttribute("title", /Back to 80, as in version #1 \(write program\)/);
  await reset.click();
  await expect(line(page)).toHaveText(/^80 × 40 × 10 mm/);
  await expect(reset).toHaveCount(0);
  // The reset is a version like any other.
  await page.getByRole("button", { name: "Undo" }).click();
  await expect(line(page)).toHaveText(/^150 × 40 × 10 mm/);
  // And the baseline survives a reload: it is the document's, not the page's.
  await page.reload();
  await page.waitForFunction(() => (window as any).__viewport?.shown != null);
  await expect(inspector(page).getByRole("button", { name: "Reset length" })).toHaveAttribute("title", /version #1/);
});

test("a number field explains text that is not a number, and shows its unit", async ({ page }) => {
  const id = await seed(page, WALL);
  await open(page, id);
  const field = page.locator("#param-wall");
  await expect(inspector(page).getByText("mm", { exact: true })).toBeVisible();
  await field.fill("2,5");
  await expect(inspector(page).getByRole("alert")).toHaveText(/is not a number/);
  await expect(field).toHaveAttribute("aria-invalid", "true");
  await field.fill("3");
  await field.press("Enter");
  await expect(line(page)).toHaveText(/^20 × 20 × 3 mm/);
  await expect(inspector(page).getByRole("alert")).toHaveCount(0);
});

test("a number field shows a value as the panel says it, every digit of it while edited, and its arrows step from the value the program holds", async ({ page }) => {
  const id = await seed(page, py(`show(${block(20, "20 + tol", "fit")})`, "fit = 0.0393701\ntol = 0.00005"));
  await open(page, id);
  const [fit, tol] = [page.locator("#param-fit"), page.locator("#param-tol")];
  await expect(fit).toHaveValue("0.0394");
  await expect(tol).toHaveValue("0.00005");
  await fit.focus();
  await expect(fit).toHaveValue("0.0393701");
  await fit.press("ArrowUp");
  await expect.poll(() => program(page, id)).toContain("fit = 0.0393702");
});

test("a failed edit leaves the last build on screen and says so everywhere", async ({ page }) => {
  const id = await seed(page, PLATE);
  await open(page, id);
  const downloads = meshDownloads(page, id);
  // A broken program from a model turn is kept for the model to fix.
  expect((await write(page, id, broken(PLATE), { turn: "turn-bad", keep: true })).ok).toBe(false);
  // Not an apparently current green result: the status bar and the app bar both say it failed.
  await expect(page.getByRole("region", { name: "Build status" }).getByText("Build failed · showing v1, the last good build")).toBeVisible();
  // The geometry on screen is still named by its build: the page downloads nothing for the program that did not build.
  await page.waitForTimeout(1000);
  expect(downloads).toEqual([]);
  await expect(page.getByText("Build failed · v1")).toBeVisible();
  // The Parameters panel says it once, in the status bar's words.
  await expect(inspector(page).getByText("Build failed · showing v1, the last good build. The latest edit does not build; the sliders apply once it does.")).toHaveCount(1);
  // Export says which build its files are of.
  await page.getByTitle("Download this part for a slicer or a CAD tool, or its project's files").click();
  await expect(page.getByText(/These files are of version #1, the last successful build/)).toBeVisible();
  const project = await page.request.get(`/api/session/${id}/export?format=zip`);
  expect(await entryText(await project.body(), "main.py")).toBe(PLATE);
});

test("a value the program's own assert refuses is said in amber under its slider, which goes back, with no error box", async ({ page }) => {
  const id = await seed(page, py(`assert wall >= 1.2, "the wall would be thinner than 1.2 mm"\nshow(${block(80, 40, "wall")})`, "wall = 2  # [0.4:0.2:4]"));
  await open(page, id);
  const slider = inspector(page).locator('input[type="range"]').first();
  const edited = () => page.waitForResponse((res) => res.request().method() === "POST" && new URL(res.url()).pathname === `/api/session/${id}/document`);
  let answered = edited();
  await slider.fill("0.8");
  await slider.dispatchEvent("pointerup");
  expect((await (await answered).json()).ok).toBe(false);
  const limit = inspector(page).getByTestId("param-limit");
  await expect(limit).toHaveText("The program refuses 0.8: the wall would be thinner than 1.2 mm (line 6).");
  await expect(limit).toHaveClass(/\btext-warning\b/);
  await expect(inspector(page).getByRole("alert")).toHaveCount(0);
  await expect(slider).toHaveValue("2");
  expect(await program(page, id)).toContain("wall = 2 ");
  // A value it takes builds, and the line goes.
  answered = edited();
  await slider.fill("1.6");
  await slider.dispatchEvent("pointerup");
  expect((await (await answered).json()).ok).toBe(true);
  await expect(line(page)).toHaveText(/^80 × 40 × 1\.6 mm/);
  await expect(limit).toHaveCount(0);
});

test("while the latest edit does not build, History offers back the last version that built, and Undo goes back to it, not past it", async ({ page }) => {
  const id = await seed(page, PLATE);
  await open(page, id);
  const slider = inspector(page).locator('input[type="range"]').first();
  await slider.fill("100");
  await slider.dispatchEvent("pointerup");
  await expect(line(page)).toHaveText(/^100 × 40 × 10 mm/);
  expect((await write(page, id, broken(PLATE), { turn: "turn-bad", keep: true })).ok).toBe(false);
  await expect(page.getByRole("region", { name: "Build status" }).getByText("Build failed · showing v2, the last good build")).toBeVisible();
  // Version 2 is on screen, but the program is not it: History offers it back rather than calling it current.
  await tab(page, /^History/).click();
  await expect(inspector(page).getByTitle(/^Make version #2 the current one/)).toBeVisible();
  // One step back from the edit that does not build is version 2, the build on screen.
  const undo = page.getByRole("button", { name: "Undo" });
  await expect(undo).toHaveAttribute("title", /back to version #2 /);
  await undo.click();
  await expect(page.getByRole("region", { name: "Build status" }).getByText(/Build failed/)).toHaveCount(0);
  expect(await program(page, id)).toContain("length = 100");
  await expect(inspector(page).getByText("current", { exact: true })).toHaveCount(1);
  // And the next goes on back from there.
  await expect(undo).toHaveAttribute("title", /back to version #1 /);
});

test("while the latest edit does not build, Play plays the build on screen, and a slider's change that does not build either says nothing more, one that builds applying", async ({ page }) => {
  const id = await seed(page, BAR);
  await open(page, id);
  expect((await write(page, id, BAR.replace("bar = ", 'assert length < 30, "length is 30 or more"\nbar = '), { turn: "turn-bad", keep: true })).ok).toBe(false);
  await expect(page.getByRole("region", { name: "Build status" }).getByText("Build failed · showing v1, the last good build")).toBeVisible();
  const said = inspector(page).getByText("Build failed · showing v1, the last good build. The latest edit does not build; the sliders apply once it does.");
  await expect(said).toHaveCount(1);

  // Play plays version 1, which is on screen.
  await page.getByRole("button", { name: "Play", exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__viewport.values?.spin ?? 0), { timeout: 15_000 }).toBeGreaterThan(0);
  await page.getByRole("button", { name: "Pause" }).click();

  // A length that does not build either goes back, and the panel says what it said.
  const slider = inspector(page).locator('input[type="range"]').first();
  const edited = () => page.waitForResponse((res) => res.request().method() === "POST" && new URL(res.url()).pathname === `/api/session/${id}/document`);
  let answered = edited();
  await slider.fill("60");
  await slider.dispatchEvent("pointerup");
  expect((await (await answered).json()).ok).toBe(false);
  await settle(page);
  await expect(inspector(page).getByRole("alert")).toHaveCount(0);
  await expect(said).toHaveCount(1);
  await expect(slider).toHaveValue("40");

  // One that builds is the next version, and the program builds again.
  answered = edited();
  await slider.fill("25");
  await slider.dispatchEvent("pointerup");
  expect((await (await answered).json()).ok).toBe(true);
  await expect(line(page)).toHaveText(/^25 × 6 × 6 mm/);
  await expect(said).toHaveCount(0);
});

test("Open in Bambu Studio hands Bambu Studio the part's Bambu project under its download's name", async ({ page }) => {
  const id = await seed(page, PLATE);
  const call = await mcp(page);
  await call("open_document", { id });
  await call("set_title", { title: "Plate/lid" });
  await open(page, id);
  await expect(page).toHaveTitle(/^Plate\/lid/);
  await page.getByTitle("Download this part for a slicer or a CAD tool, or its project's files").click();
  const link = (await page.getByRole("link", { name: /^Open in Bambu Studio/ }).getAttribute("href"))!;
  // Read as Bambu Studio reads it: the whole link decoded once, the address after file= up to &name=, the file's name after.
  const decoded = decodeURIComponent(link);
  expect(decoded).toMatch(/^bambustudio:\/\/open\?file=/);
  const [address, name] = decoded.slice(decoded.indexOf("file=") + "file=".length).split("&name=");
  expect(name).toBe("Plate-lid v1 bambu.3mf");
  const file = await page.request.get(address);
  expect(file.status()).toBe(200);
  expect(file.headers()["content-type"]).toBe("model/3mf");
  expect(file.headers()["content-disposition"]).toContain(`filename="${name}"`);
});

test.describe("on a Mac", () => {
  test.use({ userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36" });

  test("Open in Bambu Studio hands it the link Bambu Studio registers on macOS", async ({ page }) => {
    const id = await seed(page, PLATE);
    await open(page, id);
    await page.getByTitle("Download this part for a slicer or a CAD tool, or its project's files").click();
    const link = (await page.getByRole("link", { name: /^Open in Bambu Studio/ }).getAttribute("href"))!;
    // Read as Bambu Studio on macOS reads it: what follows its scheme decoded once, the address up to &name=, the file's name after.
    expect(link).toMatch(/^bambustudioopen:\/\/https?%3A/);
    const [address, name] = decodeURIComponent(link.slice("bambustudioopen://".length)).split("&name=");
    expect(name).toMatch(/ v1 bambu\.3mf$/);
    expect((await page.request.get(address)).status()).toBe(200);
  });
});

test("the orbit clip looks down on the part from one height, whatever the view it is made from, and downloads as an H.264 MP4 a phone plays and a messaging app takes", async ({ page }) => {
  // Two clips of 180 frames, each drawn and encoded in software: a machine the other tests keep busy takes minutes over them, the page saying Recording… all the while.
  test.slow();
  const id = await seed(page, PLATE);
  await open(page, id);
  await page.evaluate(() => {
    const w = window as any;
    const st = w.__viewport;
    /** The camera, from what it looks at: degrees above the horizon, degrees round from +x, and how far off, rounded. */
    w.__where = () => {
      const o = st.camera.position.clone().sub(st.controls.target);
      const round = (n: number) => Math.round(n * 10) / 10 + 0;
      return [round((Math.asin(o.z / o.length()) * 180) / Math.PI), round((Math.atan2(o.y, o.x) * 180) / Math.PI), round(o.length())];
    };
    // Where the camera is in each frame the clip draws; one of the page's own meanwhile is where the clip's last was, and would only draw it over.
    w.__clipFrames = [];
    const render = st.renderer.render.bind(st.renderer);
    st.renderer.render = (scene: unknown, camera: unknown) => {
      const at = w.__where();
      if (st.clip && String(at) === String(w.__clipFrames.at(-1))) return;
      if (st.clip) w.__clipFrames.push(at);
      render(scene, camera);
    };
  });
  const where = () => page.evaluate(() => (window as any).__where() as number[]);
  const record = async (view: string) => {
    await page.getByTitle("Look from a standard direction").click();
    await page.getByRole("button", { name: view, exact: true }).click();
    await settle(page);
    const before = await where();
    await page.evaluate(() => ((window as any).__clipFrames = []));
    await page.getByTitle("Save a picture or a short clip of the model alone — no panels, no conversation").click();
    const download = page.waitForEvent("download");
    await page.getByRole("button", { name: /^Orbit clip/ }).click();
    // The canvas alone meanwhile: drawn in software, the page over it, blurred anew each frame, costs several times the clip.
    const alone = await page.addStyleTag({ content: "body * { visibility: hidden !important; backdrop-filter: none !important } body canvas { visibility: visible !important }" });
    const clip = await download;
    await alone.evaluate((style) => (style as Element).remove());
    // The view is put back after.
    expect(await where()).toEqual(before);
    return { before, frames: (await page.evaluate(() => (window as any).__clipFrames)) as number[][], clip };
  };
  // From the side and from straight above, both from the front: one clip, about 30° above the horizon all the way round, as far off as the camera was.
  const side = await record("Front");
  const above = await record("Top");
  expect([side.before[0], above.before[0]]).toEqual([0, 89.9]);
  expect(side.frames).toHaveLength(180);
  expect(above.frames).toEqual(side.frames);
  for (const [height, , off] of side.frames) {
    expect(height).toBeGreaterThanOrEqual(25);
    expect(height).toBeLessThanOrEqual(30);
    expect(off).toBe(side.before[2]);
  }
  expect(side.frames[0][1]).toBe(-90);
  const clip = side.clip;
  expect(clip.suggestedFilename()).toMatch(/\.mp4$/);
  const bytes = readFileSync(await clip.path());
  // The MP4's top-level boxes, in order: one index, then the frames — not fragments, not an index at the end, which a phone will not play.
  const boxes: Array<{ type: string; at: number }> = [];
  for (let at = 0; at < bytes.length; ) {
    const size = bytes.readUInt32BE(at);
    boxes.push({ type: bytes.toString("latin1", at + 4, at + 8), at });
    at += size === 1 ? Number(bytes.readBigUInt64BE(at + 8)) : size || bytes.length;
  }
  expect(boxes.map((b) => b.type)).toEqual(["ftyp", "moov", "mdat"]);
  // Its one track is H.264.
  expect(bytes.toString("latin1", boxes[1].at, boxes[2].at)).toContain("avcC");
});

test("revert from the history panel restores the earlier geometry", async ({ page }) => {
  const id = await seed(page, PLATE);
  expect((await write(page, id, PLATE.replace("thick = 10", "thick = 20"), { label: "thicker" })).ok).toBe(true);
  await open(page, id);
  await expect(line(page)).toHaveText(/80 × 40 × 20 mm/);
  await tab(page, /^History\s*2$/).click();
  // Under its label, what the version changed from the one before, each setting as its slider is called; Changes opens its builds compared and its lines.
  await expect(inspector(page).getByText("Thick 10 → 20 · main.py +1 −1")).toBeVisible();
  // A click on the row opens what it changed, as the person clicks a version for, and a second folds it.
  const added = inspector(page).getByText(/^Added — material #2 has and #1 lacks, largest first: /);
  await inspector(page).getByText("thicker", { exact: true }).click();
  await expect(added).toBeVisible();
  await inspector(page).getByText("thicker", { exact: true }).click();
  await expect(added).toHaveCount(0);
  await inspector(page).getByRole("button", { name: "Changes" }).click();
  await expect(added).toBeVisible();
  await expect(inspector(page).getByText("+thick = 20", { exact: true })).toBeVisible();
  await inspector(page).getByRole("button", { name: "Restore" }).click();
  await expect(line(page)).toHaveText(/80 × 40 × 10 mm/);
  await expect(inspector(page).getByText("revert to #1")).toBeVisible();
  await expect(inspector(page).getByText("Thick 20 → 10 · main.py +1 −1")).toBeVisible();
});

test("History calls a setting what its slider is called, in a version set by hand and in what it changed", async ({ page }) => {
  const id = await seed(page, PLATE);
  const r = await page.request.post(`/api/session/${id}/document`, { data: { op: "edit", edits: [{ op: "set", name: "length", value: 90 }] } });
  expect((await r.json()).ok).toBe(true);
  await open(page, id);
  await tab(page, /^History\s*2$/).click();
  // Not "set length · length 80 → 90": the panel says "Length of the plate".
  await expect(inspector(page).getByText("set Length of the plate", { exact: true })).toBeVisible();
  await expect(inspector(page).getByText("Length of the plate 80 → 90 · main.py +1 −1", { exact: true })).toBeVisible();
});

test("History scrolled down and left, again and again, is let go of each time: the page keeps none of the lists it no longer shows", async ({ page }) => {
  // Short, so a few versions are a list that scrolls.
  await page.setViewportSize({ width: 1280, height: 480 });
  const id = await seed(page, PLATE);
  for (let length = 90; length <= 190; length += 10) {
    const r = await page.request.post(`/api/session/${id}/document`, { data: { op: "edit", edits: [{ op: "set", name: "length", value: length }] } });
    expect((await r.json()).ok).toBe(true);
  }
  await open(page, id);
  const nodes = await liveNodes(page);
  /** History opened, scrolled down to its first version, and left for the parameters: how many elements its list has, none where it did not scroll. */
  const visit = async () => {
    await tab(page, /^History\s*12$/).click();
    const first = inspector(page).getByText("write program");
    await first.scrollIntoViewIfNeeded();
    const list = await first.evaluate((el) => {
      let box = el.parentElement!;
      while (getComputedStyle(box).overflowY !== "auto") box = box.parentElement!;
      return box.scrollTop > 0 ? box.querySelectorAll("*").length : 0;
    });
    await tab(page, /^Parameters/).click();
    return list;
  };
  const list = await visit();
  expect(list).toBeGreaterThan(50);
  // The list left last may stay until the page next scrolls: one, after the first visit as after the sixth.
  const once = await nodes();
  for (let i = 0; i < 5; i++) await visit();
  expect((await nodes()) - once).toBeLessThan(list);
});

test("revert this turn puts back the version before the turn's first edit", async ({ page }) => {
  // Two edits grouped under one turn, as the chat route groups an agent's.
  const id = await seed(page, PLATE);
  for (const [code, label] of [[PLATE.replace("thick = 10", "thick = 20"), "thicker"], [PLATE.replace("thick = 10", "thick = 30"), "thicker still"]]) {
    expect((await write(page, id, code, { label, turn: "turn-e2e" })).ok).toBe(true);
  }
  // The transcript is the server's; a model message that owns the turn.
  await page.route(`**/api/session/${id}/messages`, (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        messages: [
          { id: "u1", role: "user", parts: [{ type: "text", text: "make it thicker" }] },
          { id: "a1", role: "assistant", metadata: { turn: "turn-e2e" }, parts: [{ type: "text", text: "Done." }] },
        ],
      }),
    }),
  );
  await open(page, id);
  await expect(line(page)).toHaveText(/80 × 40 × 30 mm/);

  // The history groups the turn and offers to revert it. The newest turn is open, and folds on a click.
  await tab(page, /^History\s*3$/).click();
  await expect(inspector(page).getByText("Model turn 1 · 2 versions")).toBeVisible();
  await expect(inspector(page).getByRole("button", { name: "Revert turn", exact: true })).toBeEnabled();
  await expect(inspector(page).getByText("thicker still")).toBeVisible();
  await inspector(page).getByRole("button", { name: /Model turn 1/ }).click();
  await expect(inspector(page).getByText("thicker still")).toBeHidden();
  await inspector(page).getByRole("button", { name: /Model turn 1/ }).click();
  await expect(inspector(page).getByText("thicker still")).toBeVisible();

  // Beside the model message in the transcript.
  await page.getByRole("button", { name: "revert this turn", exact: true }).click();
  await expect(line(page)).toHaveText(/80 × 40 × 10 mm/);
  await expect(inspector(page).getByText("revert to #1")).toBeVisible();
  await expect(page.getByRole("button", { name: "turn reverted", exact: true })).toBeDisabled();
  await expect(inspector(page).getByRole("button", { name: "Revert turn", exact: true })).toBeDisabled();
});

/** A box and the lid on it, which pulled apart lifts 50 mm, and `more` of the program's own. */
const boxed = (more: { body?: string; apart?: string } = {}) =>
  py(
    `box = ${block(40, 30, 20)} - Pos(2, 2, 2) * ${block(36, 26, 20)}\nbox.label = "box"\nlid = Pos(0, 0, 20) * ${block(40, 30, 3)}\nlid.label = "lid"\n${more.body ?? "show(box, lid)"}\n\ndef exploded():\n    lid.location = Pos(0, 0, 50) * lid.location${more.apart ?? ""}`,
    "# A box and its lid",
  );

const ASSEMBLY = boxed();

test("an assembly gets an explode slider in the toolbar that pulls the pieces apart without a render", async ({ page }) => {
  const id = await seed(page, PLATE);
  await open(page, id);
  await expect(page.getByRole("slider", { name: "explode" })).toHaveCount(0);

  const pulled: string[] = [];
  page.on("request", (r) => r.url().includes("explode=1") && pulled.push(r.url()));
  // Written as a tool over MCP writes it, while the page holds the document: the pieces come with the version, the
  // pieces' moves asked for only once the slider moves.
  expect((await write(page, id, ASSEMBLY, { label: "write assembly" })).ok).toBe(true);
  await expect(line(page)).toHaveText(/40 × 30 × 23 mm .* 2 pieces/);
  await expect(page.getByText("2 pieces · view", { exact: true })).toBeVisible();
  expect(pulled).toEqual([]);
  const slider = page.getByRole("slider", { name: "explode", exact: true });
  // How tall the part is, and its feature lines: the lines go with the pieces.
  const height = () =>
    page.evaluate(() => {
      const s = (window as any).__viewport;
      const span = (g: any) => {
        g.computeBoundingBox();
        return Math.round(g.boundingBox.max.z - g.boundingBox.min.z);
      };
      return [span(s.shown.mesh.geometry), span(s.shown.edges.geometry)];
    });
  expect(await height()).toEqual([23, 23]);
  await slider.fill("100");
  await expect.poll(height).toEqual([73, 73]);
  expect(pulled).toHaveLength(1);
  await slider.fill("0");
  await expect.poll(height).toEqual([23, 23]);
  // The toolbar is the only explode control: the parameter stays off the panel.
  await expect(inspector(page).locator("#param-explode")).toHaveCount(0);
  // A view, not an edit: the program is untouched, no version.
  await tab(page, /^History/).click();
  await expect(inspector(page).getByText("write assembly")).toBeVisible();
  await expect(inspector(page).getByText("explode view")).toHaveCount(0);
});

/** The box, its lid and the screw on top that holds it, bought, which pulled apart comes off twice as far as the lid. */
const FASTENED = boxed({
  body: 'screw = Pos(20, 15, 27) * Cylinder(1.5, 8)\nscrew.label = "screw"\nscrew.bought = True\nshow(box, lid, screw)',
  apart: "\n    screw.location = Pos(0, 0, 100) * screw.location",
});

test("the Hardware switch draws a part's bought screw where it goes as a view, and makes no version; a part with nothing bought has no switch", async ({ page }) => {
  const plain = await seed(page, PLATE);
  await open(page, plain);
  await expect(page.getByRole("button", { name: "Hardware" })).toHaveCount(0);

  const id = await seed(page, FASTENED);
  await open(page, id);
  // The screw stands 8 mm on the lid.
  expect(await top(page)).toBe(23);
  const hardware = page.getByRole("button", { name: "Hardware" });
  await hardware.click();
  await expect(hardware).toHaveAttribute("aria-pressed", "true");
  await expect.poll(() => top(page)).toBe(31);
  await hardware.click();
  await expect.poll(() => top(page)).toBe(23);
  // A view, not an edit: the document is still its one version.
  await expect(tab(page, /^History\s*1$/)).toBeVisible();
});

test("with the Hardware switch on, Explode pulls the hardware apart with the pieces", async ({ page }) => {
  const id = await seed(page, FASTENED);
  await open(page, id);
  expect(await top(page)).toBe(23);
  await page.getByRole("button", { name: "Hardware" }).click();
  // The screw stands 8 mm on the lid…
  await expect.poll(() => top(page)).toBe(31);
  // …and comes off twice as far as the lid does.
  await page.getByRole("slider", { name: "explode", exact: true }).fill("100");
  await expect.poll(() => top(page)).toBe(131);
  // The toolbar is the only hardware control: the switch stays off the panel.
  await expect(inspector(page).locator("#param-hardware")).toHaveCount(0);
});

test("Hardware that did not come says so, and the next press that turns it on draws it", async ({ page }) => {
  const id = await seed(page, FASTENED);
  await open(page, id);
  let asked = 0;
  // The first answer is lost, as a server restarting under it loses it.
  await page.route(new RegExp(`/api/session/${id}/mesh\\?hardware=1$`), (route) => (asked++ ? route.continue() : route.fulfill({ status: 503, body: "" })));
  const hardware = page.getByRole("button", { name: "Hardware" });
  const note = page.getByText("not drawn", { exact: true });
  await hardware.click();
  await expect(note).toBeVisible();
  expect(await top(page)).toBe(23);
  await hardware.click();
  await expect(note).toHaveCount(0);
  await hardware.click();
  await expect.poll(() => top(page)).toBe(31);
  await expect(note).toHaveCount(0);
  expect(asked).toBe(2);
});

test("the rails start at 300 and 420 px, as they do where this browser kept a layout before them with no rail dragged, and a rail dragged keeps its width", async ({ page }) => {
  const id = await seed(page, PLATE);
  const conversation = page.getByRole("complementary", { name: "Conversation" });
  const widths = async () => [Math.round((await conversation.boundingBox())!.width), Math.round((await inspector(page).boundingBox())!.width)];
  await open(page, id);
  expect(await widths()).toEqual([300, 420]);

  // A layout an earlier release stored holds the rails' widths as they started then: no width the person chose.
  await page.evaluate((key) => localStorage.setItem(key, JSON.stringify({ chatWidth: 320, inspectorWidth: 490, chatOpen: true, inspectorOpen: true })), `${ID}.layout.wide`);
  await open(page, id);
  expect(await widths()).toEqual([300, 420]);

  // A rail dragged, then, or now with the keyboard, keeps its width.
  await page.evaluate((key) => localStorage.setItem(key, JSON.stringify({ chatWidth: 350, inspectorWidth: 490, chatOpen: true, inspectorOpen: true })), `${ID}.layout.wide`);
  await open(page, id);
  expect(await widths()).toEqual([350, 420]);
  await page.getByRole("separator", { name: "Inspector width" }).focus();
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("ArrowLeft");
  await open(page, id);
  expect(await widths()).toEqual([350, 440]);
});

test("a page opened reads the document once: the stream's first event, come while that read is on its way, asks for nothing more", async ({ page }) => {
  const id = await seed(page, PLATE);
  const events = await interceptEvents(page, id);
  await open(page, id);
  // Opened again, its read answered only once the stream has said where the document stands.
  const read = await hold(page, new RegExp(`/api/session/${id}/document$`));
  const again: string[] = [];
  page.on("request", (r) => {
    const u = new URL(r.url());
    if (u.pathname === `/api/session/${id}/document` && u.searchParams.has("have")) again.push(u.search);
  });
  await page.reload();
  await expect.poll(async () => (await events.read()).messages).toBeGreaterThanOrEqual(1);
  read.release();
  await expect(line(page)).toHaveText(/80 × 40 × 10 mm/);
  await page.waitForTimeout(1000);
  expect(again).toEqual([]);
});

test("a page out of sight for a minute lets its stream go, and shown again shows what changed meanwhile, never saying it is reconnecting", async ({ page }) => {
  const id = await seed(page, PLATE);
  const events = await interceptEvents(page, id);
  /** What the browser says when a person switches tabs, or comes back. */
  const seen = (state: "hidden" | "visible") =>
    page.evaluate((s) => {
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => s });
      Object.defineProperty(document, "hidden", { configurable: true, get: () => s === "hidden" });
      document.dispatchEvent(new Event("visibilitychange"));
    }, state);
  /** Open streams held by the page (React StrictMode in dev opens and closes an initial one on mount). */
  const openCount = async () => (await events.read()).handles.filter((h) => !h.closed).length;
  await page.clock.install();
  await open(page, id);
  await expect.poll(openCount).toBe(1);
  const before = (await events.read()).handles.length;

  await seen("hidden");
  await page.clock.fastForward(50_000);
  expect(await openCount()).toBe(1);
  await page.clock.fastForward(11_000);
  await expect.poll(openCount).toBe(0);
  await expect(page.getByText("Reconnecting")).toHaveCount(0);
  // Named over MCP meanwhile: one write, and nothing after it to tell the page.
  const call = await mcp(page);
  await call("set_title", { title: "Hinge", document: id });

  await seen("visible");
  await expect(page).toHaveTitle(`Hinge · ${NAME}`);
  expect((await events.read()).handles).toHaveLength(before + 1);
  expect(await openCount()).toBe(1);
  await expect(page.getByText("Reconnecting")).toHaveCount(0);
});

test("a long job that ends while the person is in another window is said once, by a sound and a notice named after the part; a quick one, one ended in view, or one with Settings' switch off, is not", async ({ page }) => {
  const id = await seed(page, PLATE);
  expect((await page.request.post(`/api/session/${id}/document`, { data: { op: "title", title: "Base plate" } })).ok()).toBe(true);
  // The browser's sound and its system's notices, stood in for: what the page plays and shows, notices let in.
  await page.addInitScript(() => {
    const w = window as unknown as Record<string, unknown> & { told: Array<{ title: string; body?: string }>; notes: number };
    w.told = [];
    w.notes = 0;
    w.Notification = class {
      static permission = "granted";
      constructor(title: string, options?: { body?: string }) {
        w.told.push({ title, ...(options?.body ? { body: options.body } : {}) });
      }
      close() {}
    };
    const node = { connect: (to: unknown) => to };
    w.AudioContext = class {
      currentTime = 0;
      destination = {};
      createOscillator = () => ({ ...node, frequency: {}, start: () => void (w.notes += 1), stop: () => {} });
      createGain = () => ({ ...node, gain: { setValueAtTime: () => {}, exponentialRampToValueAtTime: () => {} } });
      close = async () => {};
    };
  });
  // A turn on the part, as the page hears one begin and end on its socket and reads it in the documents' list.
  let working = false;
  await page.route("**/api/sessions", async (route) => {
    try {
      const answer = await route.fetch();
      const list = (await answer.json()) as Array<{ id: string; state?: string }>;
      await route.fulfill({ response: answer, json: list.map((d) => (d.id === id && working ? { ...d, state: "turn" } : d)) });
    } catch {
      // Teardown can dispose an in-flight route response after the test finishes.
    }
  });
  const events = await interceptEvents(page, id);
  await page.clock.install();
  await open(page, id);
  const moved = async (state: string | null) => {
    working = state !== null;
    const read = page.waitForResponse("**/api/sessions");
    await events.send({ doc: { id, state } });
    await read;
  };
  const turn = async (ms: number) => {
    await moved("turn");
    await page.clock.fastForward(ms);
    await moved(null);
    await page.waitForTimeout(600);
  };
  /** The person in another window, or back on the page. */
  const away = (elsewhere: boolean) =>
    page.evaluate((a) => {
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => (a ? "hidden" : "visible") });
      document.hasFocus = () => !a;
    }, elsewhere);
  const said = () => page.evaluate(() => ({ told: (window as unknown as { told: unknown[] }).told, notes: (window as unknown as { notes: number }).notes }));

  await away(true);
  await turn(45_000);
  await expect.poll(said).toEqual({
    told: [{ title: "Base plate is ready", body: expect.stringMatching(/^The agent's turn ended after (?:4[5-9]|5\d) s\.$/) }],
    notes: 2,
  });
  await turn(5_000);
  await away(false);
  await turn(45_000);
  await away(true);
  await page.evaluate((key) => localStorage.setItem(key, "false"), `${ID}.chime`);
  await turn(45_000);
  expect((await said()).told).toHaveLength(1);
  expect((await said()).notes).toBe(2);
});

test("a stream lost, dropped or gone silent, says Reconnecting until the page has another, which shows what changed meanwhile", async ({ page }) => {
  const id = await seed(page, PLATE);
  const events = await interceptEvents(page, id);
  await page.clock.install();
  await open(page, id);
  const opened = (await events.read()).handles.length;

  // Dropped by the server, and refused for a while: said until the page is back, with what was done meanwhile.
  await events.setDown(true);
  await events.drop();
  await expect(page.getByText("Reconnecting")).toBeVisible();
  const call = await mcp(page);
  await call("set_title", { title: "Hinge", document: id });
  await events.setDown(false);
  await page.clock.runFor(15_000);
  await expect(page).toHaveTitle(`Hinge · ${NAME}`);
  await expect(page.getByText("Reconnecting")).toHaveCount(0);
  expect((await events.read()).handles).toHaveLength(opened + 1);

  // Kept alive by server heartbeats however long nothing changes: one ping each 25 s keeps silence below 60 s.
  for (let i = 1; i <= 3; i++) {
    await events.ping();
    await page.clock.runFor(25_000);
  }
  await expect(page.getByText("Reconnecting")).toHaveCount(0);
  expect((await events.read()).handles).toHaveLength(opened + 1);

  // Gone silent past 60 s, the stream is treated as lost and another opens once the connection is back.
  await events.setDeaf(true);
  await events.setDown(true);
  for (let i = 0; i < 4; i++) await page.clock.runFor(25_000);
  await expect(page.getByText("Reconnecting")).toBeVisible();
  await events.setDeaf(false);
  await events.setDown(false);
  await page.clock.runFor(15_000);
  await expect(page.getByText("Reconnecting")).toHaveCount(0);
  expect((await events.read()).handles).toHaveLength(opened + 2);
});

/**
 * The server gone while the page is open (the desktop app quit): the page
 * asks it by its icon while the stream is lost (src/ui/workbench/NotRunning.tsx),
 * says over everything that the app is not running and how to start it, and
 * comes back by itself once the server answers.
 */
test("a server that stopped is said over the page in plain words, and the page comes back by itself", async ({ page }) => {
  const id = await seed(page, PLATE);
  let answer: "none" | "ok" = "ok";
  const events = await interceptEvents(page, id);
  await page.route("**/favicon.svg", (route) => (answer === "none" ? route.abort("connectionrefused") : route.continue()));
  await openPage(page, id);
  await expect(page.getByRole("alertdialog")).toHaveCount(0);

  await events.setDown(true);
  answer = "none";
  await events.drop();
  await expect(page.getByRole("alertdialog")).toContainText("isn't running.", { timeout: 10_000 });
  await expect(page.getByRole("alertdialog")).toContainText("comes back by itself");

  await events.setDown(false);
  answer = "ok";
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  await expect(page.getByText("Reconnecting")).toHaveCount(0);
});

/**
 * The desktop app switching to a new version: between the server letting go
 * of its port and the app's stand-in taking it, nothing answers for a
 * moment, which the page does not take for the app having stopped; the
 * stand-in's "updating" is what it says.
 */
test("an update's moment with nothing on the port is not said as the app having stopped: the page says it is updating", async ({ page }) => {
  const id = await seed(page, PLATE);
  await page.addInitScript(() => {
    new MutationObserver(() => {
      if (document.body?.innerText.includes("isn't running")) (window as unknown as { sawStopped: boolean }).sawStopped = true;
    }).observe(document, { subtree: true, childList: true, characterData: true });
  });
  let down = false;
  let asked = 0;
  const events = await interceptEvents(page, id);
  await page.route("**/favicon.svg", (route) => (!down ? route.continue() : asked++ === 0 ? route.abort("connectionrefused") : route.fulfill({ status: 503, headers: { "x-app-updating": "2" }, body: "" })));
  await openPage(page, id);
  down = true;
  await events.setDown(true);
  await events.drop();
  await expect(page.getByRole("alertdialog")).toContainText("Updating");
  expect(await page.evaluate(() => (window as unknown as { sawStopped?: boolean }).sawStopped ?? false)).toBe(false);
});

/**
 * The desktop app getting its server ready again (after an update of the
 * app or its engine): the page says it is updating with the step its
 * launcher tells it at the app's address (@platform/desktop/front.ts),
 * and the step's bar.
 */
test("while the desktop app gets ready again after an update, the page says the step its launcher is at, with its bar", async ({ page }) => {
  const id = await seed(page, PLATE);
  let down = false;
  const events = await interceptEvents(page, id);
  await page.route("**/favicon.svg", (route) => (!down ? route.continue() : route.fulfill({ status: 503, headers: { "x-app-updating": "Unpacking" }, body: "" })));
  await page.route("**/api/desktop/events", (route) =>
    route.fulfill({ status: 200, headers: { "content-type": "text/event-stream" }, body: `retry: 200\n\ndata: ${JSON.stringify(down ? { starting: { step: "Unpacking the new version", percent: 30 } } : {})}\n\n` }),
  );
  await onTheDesktop(page);
  await openPage(page, id);
  down = true;
  await events.setDown(true);
  await events.drop();
  const said = page.getByRole("alertdialog");
  await expect(said).toContainText("Updating");
  await expect(said).toContainText("Unpacking the new version");
  await expect(said.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "30");
});

/**
 * A tab tells the desktop app's server it had input, at most once a minute,
 * which its updater waits on (src/ui/workbench/NotRunning.tsx `useInputSeen`);
 * a server that answers anything but 204 (not the desktop's, or a refusal)
 * is told nothing again, so no tab keeps posting to a server that refuses it.
 */
test("a tab stops telling the server of its input once the server answers anything but 204", async ({ page }) => {
  const id = await seed(page, PLATE);
  let posts = 0;
  await page.route("**/api/quiet", (route) => {
    posts++;
    return route.fulfill({ status: 401, body: "" });
  });
  await onTheDesktop(page);
  await page.clock.install();
  await openPage(page, id);
  await page.keyboard.press("Shift");
  await expect.poll(() => posts).toBe(1);
  for (let i = 0; i < 3; i++) {
    await page.clock.runFor(61_000);
    await page.keyboard.press("Shift");
  }
  await page.waitForTimeout(500);
  expect(posts).toBe(1);
});

test("one slider release downloads the mesh once, and so does Undo, and neither checks the ranges again", async ({ page }) => {
  const id = await seed(page, PLATE);
  await open(page, id);
  await inspector(page).getByRole("button", { name: "Check ranges" }).click();
  await expect(inspector(page).getByText("Ranges sampled")).toBeVisible();
  const downloads = meshDownloads(page, id);
  const asked: string[] = [];
  page.on("request", (r) => void (r.url().includes(`/api/session/${id}/params`) && asked.push(r.url())));
  const slider = inspector(page).locator('input[type="range"]').first();
  await slider.fill("100");
  await slider.dispatchEvent("pointerup");
  await expect(line(page)).toHaveText(/^100 × 40 × 10 mm/);
  // Anything still on its way (the change event, a late refresh) has time to land.
  await page.waitForTimeout(1000);
  expect(downloads).toHaveLength(1);
  // A value turned is the same shape of program: its verdict stands, and nothing asks for another.
  await expect(inspector(page).getByText("Ranges sampled")).toBeVisible();
  expect(asked).toEqual([]);
  await page.getByRole("button", { name: "Undo" }).click();
  await expect(line(page)).toHaveText(/^80 × 40 × 10 mm/);
  await page.waitForTimeout(1000);
  expect(downloads).toHaveLength(2);
  expect(asked).toEqual([]);
});

test("a change that leaves the part as it is downloads no mesh and leaves a measurement where it was", async ({ page }) => {
  const id = await seed(page, PLATE);
  await open(page, id);
  await page.getByRole("radio", { name: "Measure" }).click();
  const edge = await screenAt(page, 40, 0, 10);
  await page.mouse.click(edge.x, edge.y);
  const reading = page.locator("main").getByText(/^edge 80 mm/).first();
  await expect(reading).toBeVisible();
  const downloads = meshDownloads(page, id);
  const call = await mcp(page);
  await call("open_document", { id });
  await call("set_title", { title: "Plate measured" });
  await expect(page).toHaveTitle(/^Plate measured/);
  await page.waitForTimeout(500);
  expect(downloads).toEqual([]);
  await expect(reading).toBeVisible();
});

test("View looks at the part from each of its six sides and the corner, framed", async ({ page }) => {
  const id = await seed(page, PLATE);
  await open(page, id);
  /** Which way the camera looks from what it looks at, rounded: its direction. */
  const from = () =>
    page.evaluate(() => {
      const { camera, controls } = (window as any).__viewport;
      const d = camera.position.clone().sub(controls.target).normalize();
      return [d.x, d.y, d.z].map((v: number) => Math.round(v * 10) / 10 + 0);
    });
  const sides: Array<[string, number[]]> = [["Front", [0, -1, 0]], ["Back", [0, 1, 0]], ["Left", [-1, 0, 0]], ["Right", [1, 0, 0]], ["Top", [0, 0, 1]], ["Bottom", [0, 0, -1]]];
  for (const [side, direction] of sides) {
    await page.getByTitle("Look from a standard direction").click();
    await page.getByRole("button", { name: side, exact: true }).click();
    await expect.poll(from, { message: side }).toEqual(direction);
  }
  await page.getByTitle("Look from a standard direction").click();
  await expect(page.getByRole("button", { name: "Isometric", exact: true })).toBeVisible();
});

test("the camera stays where the user put it across a slider change", async ({ page }) => {
  const id = await seed(page, PLATE);
  await open(page, id);
  const camera = () => page.evaluate(() => (window as any).__viewport.camera.position.toArray().map((x: number) => Math.round(x * 100) / 100));
  await page.evaluate(() => (window as any).__viewport.camera.position.set(150, 40, 90));
  const before = await camera();
  const slider = inspector(page).locator('input[type="range"]').first();
  await slider.fill("120");
  await slider.dispatchEvent("pointerup");
  await expect(line(page)).toHaveText(/^120 × 40 × 10 mm/);
  expect(await camera()).toEqual(before);
});

test("a part grown past the view, or shrunk to a third of it, is fitted again where the camera has not moved since it was fitted; one that shrinks or grows within it, and a view the person turned, are left as they are", async ({ page }) => {
  const id = await seed(page, PLATE);
  await open(page, id);
  /** How far the camera is from what it looks at, to the millimeter, and where it is. */
  const view = () =>
    page.evaluate(() => {
      const { camera, controls } = (window as any).__viewport;
      return { far: Math.round(camera.position.distanceTo(controls.target)), at: camera.position.toArray().map((x: number) => Math.round(x * 100) / 100).join() };
    });
  /** The plate made `length` long, as a tool of the person's own writes it, and the view once it is drawn: the camera is placed with the size line beside it, two frames on. */
  const sized = async (length: number) => {
    expect((await write(page, id, py(`show(${block(length, 40, 10)})`))).ok).toBe(true);
    await expect(line(page)).toHaveText(new RegExp(`^${length} × 40 × 10 mm`));
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    return view();
  };
  const first = await view();
  // Grown a little, and shrunk: still in the view, which is left as it is, so the change reads as one.
  expect((await sized(82)).at).toBe(first.at);
  expect((await sized(50)).at).toBe(first.at);
  // Grown past it, the view untouched: fitted again, farther off, the whole part in sight.
  await sized(240);
  await expect.poll(async () => (await view()).far).toBeGreaterThan(first.far * 2);
  // Put back to a third of that across or less, as a typo is: fitted again, as near as it began, not a speck far off.
  await sized(50);
  await expect.poll(async () => (await view()).far).toBeLessThan(first.far);

  // Turned by the person: a part of another size leaves their view where it is.
  const canvas = (await page.locator("canvas").first().boundingBox())!;
  await page.mouse.move(canvas.x + canvas.width / 2, canvas.y + canvas.height / 2);
  await page.mouse.down();
  await page.mouse.move(canvas.x + canvas.width / 2 + 120, canvas.y + canvas.height / 2 + 30, { steps: 10 });
  await page.mouse.up();
  await land(page);
  const turned = (await view()).at;
  expect((await sized(600)).at).toBe(turned);
});

/** Every kind of control the panel makes: a cup and the lid above it, two pieces, one color each. */
const PANEL = py(
  `inner = od - 2 * wall
lid_z = height + gap
body = Pos(0, 0, height / 2) * Cylinder(od / 2, height) - Pos(0, 0, wall + height / 2) * Cylinder(inner / 2, height)
for i in range(ribs):
    body = body + Rot(0, 0, i * 360.0 / ribs) * Pos(od / 2 - 0.5, -1, 0) * ${block(2, 2, "height")}
body.color = Color(body_color)
cap = Pos(lid_offset[0], lid_offset[1], lid_z + lid_offset[2] + wall / 2) * Cylinder((od + (4 if finish == "gloss" else 2)) / 2, wall)
cap.color = Color(lid_color)
if lid:
    show(body, cap)
else:
    show(body)`,
  `# [Size]
# Outside diameter
od = 40  # [20:1:80]
# Wall thickness
wall = 2.5  # [1:5]
# Height
height = 30  # [60]
# Lid lift above the body, no range given
gap = 5
# Number of ribs
ribs: int = 4  # [3:Three, 4:Four, 6:Six]

# [Options]
# A lid on top
lid = True
# Surface finish
finish = "matte"  # [matte, gloss:Glossy]
# Text for the record, used nowhere
note = "rev A"
# Where the lid sits
lid_offset = [0, 0, 5]

# [Colors]
# Body
body_color = "#7e9e78"
# Lid
lid_color = "steelblue"
# Rib, with an alpha the swatch drops
rib_color = "#ff000080"

# [Hidden]
debug = False`,
);

test("the program panel makes one control per parameter kind", async ({ page }) => {
  const id = await seed(page, PANEL);
  await open(page, id);
  await expect(line(page)).toHaveText(/2 pieces/);
  const panel = inspector(page);
  // 12 parameters, the hidden one not among them.
  await expect(panel.getByPlaceholder("Search 12 parameters")).toBeVisible();
  for (const g of [/^Size\s*5$/, /^Options\s*4$/, /^Colors\s*3$/, /^Computed\s*2$/]) await expect(panel.getByRole("button", { name: g })).toBeVisible();
  await expect(panel.getByText(/Hidden|debug/)).toHaveCount(0);
  // Sliders: [min:step:max], [min:max], [max], and none (inferred as 0 to twice the value).
  const sliders = panel.locator('input[type="range"]');
  await expect(sliders).toHaveCount(4);
  await expect(sliders.nth(0)).toHaveAttribute("max", "80");
  await expect(sliders.nth(1)).toHaveAttribute("min", "1");
  await expect(sliders.nth(2)).toHaveAttribute("max", "60");
  await expect(sliders.nth(3)).toHaveAttribute("max", "10");
  // Choices: numbers with labels, and strings, side by side; a bool is a switch.
  await expect(panel.getByRole("radiogroup")).toHaveText(["ThreeFourSix", "matteGlossy"]);
  await expect(panel.getByRole("radio", { name: "Four" })).toBeChecked();
  await expect(panel.getByRole("switch")).toBeChecked();
  // Free text, and a vector as one field per component, headed by its comment.
  await expect(panel.getByText("Where the lid sits", { exact: true })).toBeVisible();
  await expect(panel.getByText("height + gap", { exact: true })).toBeVisible();
  // Search narrows the list and opens what it finds.
  await panel.getByPlaceholder("Search 12 parameters").fill("lid");
  await expect(panel.locator("[data-param]")).toHaveCount(await panel.locator("[data-param]").filter({ hasText: /lid/i }).count());
  await panel.getByPlaceholder("Search 12 parameters").fill("");
  // Colors: hex, a CSS name, and a hex with alpha the swatch drops.
  const swatches = panel.locator('input[type="color"]');
  await expect(swatches).toHaveCount(3);
  for (const [i, hex] of ["#7e9e78", "#4682b4", "#ff0000"].entries()) await expect(swatches.nth(i)).toHaveValue(hex);
  // Asked, the panel sweeps the sliders and finds every one wired to the part.
  await panel.getByRole("button", { name: "Check ranges" }).click();
  await expect(panel.getByText("Ranges sampled")).toBeVisible();
  await expect(panel.getByText("wired to nothing")).toHaveCount(0);
  // Picking a color rewrites the program and renders it.
  await swatches.nth(1).fill("#112233");
  await swatches.nth(1).blur();
  await expect.poll(() => program(page, id)).toMatch(/lid_color = "#112233"/);
  // One of a choice's values pressed is the whole of the edit, as a switch pressed is.
  await panel.getByRole("radio", { name: "Six" }).click();
  await expect.poll(() => program(page, id)).toMatch(/ribs: int = 6 /);
  await panel.getByRole("switch", { name: "A lid on top" }).click();
  await expect.poll(() => program(page, id)).toMatch(/lid = False/);
  await expect(line(page)).toHaveText(/1 body/);
});

test("the advanced settings fold away at the panel's foot, open or not for every part, and Check ranges checks them with the rest", async ({ page }) => {
  const id = await seed(page, py(`show(${block("size", "size", "tall")})`, "# [Size]\n# Size\nsize = 20  # [10:1:40]\n# Height\ntall = 5  # [2:1:9] advanced\n# [Print]\nmaterial = \"PETG\""));
  await open(page, id);
  const panel = inspector(page);
  const advanced = panel.getByRole("button", { name: /^Advanced/ });
  await expect(advanced).toHaveText("Advanced1");
  await expect(panel.locator("#param-tall")).toHaveCount(0);
  await panel.getByRole("button", { name: "Check ranges" }).click();
  await expect(panel.getByText("Ranges sampled")).toBeVisible();
  await advanced.click();
  await expect(panel.getByRole("img", { name: /^Builds at 2 and 9/ })).toBeVisible();
  await expect(panel.getByText("The ranges of these are not checked yet.")).toHaveCount(0);
  await panel.locator("#param-tall").fill("7");
  await panel.locator("#param-tall").press("Enter");
  await expect(line(page)).toHaveText(/^20 × 20 × 7 mm/);
  await expect(advanced).toHaveText("Advanced11 changed");
  // Open or folded, it is so again after a reload; a search finds what is folded.
  await page.reload();
  await expect(panel.locator("#param-tall")).toHaveValue("7");
  await advanced.click();
  await expect(panel.locator("#param-tall")).toHaveCount(0);
  await panel.getByRole("searchbox", { name: "Search parameters" }).fill("height");
  await expect(panel.locator("#param-tall")).toBeVisible();
});

test("a new document offers the examples and requests to try however many documents there are, and an example opens from the menu as a new document with no model, and exports", async ({ page }) => {
  await seed(page, PLATE);
  await page.goto("/");
  await expect(page.getByRole("complementary", { name: "Conversation" }).getByRole("button", { name: "Wall bracket", exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Try asking for" })).toBeVisible();
  await expect(page.getByRole("main", { name: "Model" }).getByRole("button", { name: "Wall bracket", exact: true })).toBeVisible();
  await page.getByTitle("Switch or rename a part, start a new one, or open an example").click();
  // Examples live in their own tab alongside Recent so they stay one click away past 40 parts.
  await page.getByRole("dialog").getByRole("tab", { name: /^Examples/ }).click();
  await page.getByRole("dialog").getByRole("button", { name: /^Wall bracket An L-shaped/ }).click();
  await expect(page).toHaveURL((url) => /^wall-bracket-/.test(url.searchParams.get("session") ?? ""));
  await page.waitForFunction(() => (window as any).__viewport?.shown != null);
  // Said to be an example, not a generated conversation, with something to try.
  await expect(page.getByText(`Written with ${NAME}'s examples, not generated in this document.`)).toBeVisible();
  await expect(page.getByText("Try this")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Wall bracket" })).toBeVisible();
  // An ordinary document: its first version is the example.
  await expect(inspector(page).getByRole("tab", { name: /^History\s*1$/ })).toBeVisible();
  const id = new URL(page.url()).searchParams.get("session")!;
  const stl = await page.request.get(`/api/session/${id}/export?format=stl`);
  expect(stl.status()).toBe(200);
  expect((await stl.body()).length).toBeGreaterThan(84);
});

test("a part made on the page that opens with no document is named by the address once it has a version, so a reload opens it", async ({ page }) => {
  // The page's own document, made up as the page opens: the one its stream follows.
  const followed = page
    .waitForRequest((req) => /\/api\/session\/([^/]+)\/events$/.test(new URL(req.url()).pathname))
    .then((req) => /\/api\/session\/([^/]+)\/events$/.exec(new URL(req.url()).pathname)![1]!);
  await page.goto("/");
  const id = await followed;
  // The viewer's words, not the status bar's button of the same words, which shows as the page's first status comes.
  await expect(page.getByRole("main", { name: "Model" }).getByRole("paragraph").filter({ hasText: /^No part yet$/ })).toBeVisible();
  const steps = await page.evaluate(() => history.length);
  // Its first version, as a turn or a tool of the person's writes one.
  const answer = await write(page, id, PLATE);
  expect(answer.ok, JSON.stringify(answer)).toBe(true);
  await page.waitForFunction(() => (window as any).__viewport?.shown != null);
  await expect(page).toHaveURL((url) => url.searchParams.get("session") === id);
  // The address replaced, not added to: Back leaves the page, as before the part was made.
  expect(await page.evaluate(() => history.length)).toBe(steps);
  await page.reload();
  await page.waitForFunction(() => (window as any).__viewport?.shown != null);
  await expect(inspector(page).getByRole("tab", { name: /^History\s*1$/ })).toBeVisible();
});

test("an example the server does not open says why, and can be tried again", async ({ page }) => {
  // Refused as where people sign in a person whose day of build time is used up is.
  await page.route("**/api/examples", (route) => route.fulfill({ status: 429, contentType: "application/json", body: JSON.stringify({ ok: false, error: "You have used today's 2 hours of build time. It starts again at 00:00 UTC." }) }));
  await page.goto("/");
  const example = page.getByRole("main", { name: "Model" }).getByRole("button", { name: "Wall bracket", exact: true });
  await example.click();
  await expect(page.getByRole("alert")).toHaveText("The example could not be opened: You have used today's 2 hours of build time. It starts again at 00:00 UTC.");
  await expect(example).toBeEnabled();
  expect(new URL(page.url()).searchParams.has("session")).toBe(false);
});

/** Two warnings of the program's own: two things to look at. */
const WARNED = 'echo("WARNING: the lid is loose")\necho("WARNING: the hinge is weak")\n';

test("the status bar gives up the build's size and volume before its headline, at 1440 and 1280 px with the rails as they start", async ({ page }) => {
  // Two things to look at, so Fix is beside the headline, and a part whose size, volume and pieces take a long line.
  const id = await seed(page, py(`${WARNED}show(${block(1000)}, Pos(1000, 1000, 0) * ${block(1000)}${Array.from({ length: 6 }, (_, i) => `, Pos(${3000 + i * 600}, 0, 0) * ${block(500, 1500, 1200)}`).join("")})`));
  for (const width of [1440, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    await open(page, id);
    const headline = page.getByRole("main", { name: "Model" }).getByRole("region", { name: "Build status" }).getByText("2 things to look at", { exact: true });
    await expect(headline).toBeVisible();
    expect(await headline.evaluate((e) => e.scrollWidth <= e.clientWidth), `the headline whole at ${width} px`).toBe(true);
  }
});

test("a thing to look at marked Intended is counted no more and listed as the person's, Undo takes the mark back, and Unmark counts it again, which Undo takes back too", async ({ page }) => {
  const id = await seed(page, py(`${WARNED}show(${block(10)})`));
  await open(page, id);
  const model = page.getByRole("main", { name: "Model" });
  const headline = (text: string) => model.getByText(text, { exact: true });
  await expect(headline("2 things to look at")).toBeVisible();
  await expect(model.getByRole("button", { name: "Fix all 2" })).toBeVisible();
  await headline("2 things to look at").click();
  const marked = page.getByRole("region", { name: "Marked intended" });
  // The line that says what went, beside the app bar's own Undo of versions.
  const undo = (said: string) => page.getByRole("status").filter({ hasText: said }).getByRole("button", { name: "Undo" });
  const intend = () => page.getByRole("listitem").filter({ hasText: "the lid is loose" }).getByRole("button", { name: "Intended" }).click();
  await intend();
  await expect(headline("1 thing to look at")).toBeVisible();
  await expect(model.getByRole("button", { name: "Fix it" })).toBeVisible();
  await expect(marked).toContainText(/the lid is loose.*Marked intended by you/);

  // Undo takes the mark back, on the server too.
  await undo("Marked intended:").click();
  await expect(headline("2 things to look at")).toBeVisible();
  await expect(marked).toHaveCount(0);
  expect((await (await page.request.get(`/api/session/${id}/document`)).json()).view.intended).toBeUndefined();

  // Marked again, Unmark counts it again, and Undo puts the mark back.
  await intend();
  await expect(headline("1 thing to look at")).toBeVisible();
  await marked.getByRole("button", { name: "Unmark" }).click();
  await expect(headline("2 things to look at")).toBeVisible();
  await undo("Unmarked:").click();
  await expect(headline("1 thing to look at")).toBeVisible();
  await expect(marked).toContainText(/the lid is loose.*Marked intended by you/);
});

test("the part menu lists the newest 40 parts and says how many more, leading to the search that finds any", async ({ page }) => {
  const id = await seed(page, PLATE);
  const many = Array.from({ length: 45 }, (_, i) => ({ id: `listed-${i}`, title: `Listed ${i}`, size: 1, versions: 1, updatedAt: Date.now() - i * 60_000 }));
  await page.route(/\/api\/sessions$/, (route) => route.fulfill({ json: many }));
  await open(page, id);
  await page.getByTitle("Switch or rename a part, start a new one, or open an example").click();
  const menu = page.getByRole("dialog");
  await expect(menu.getByRole("button", { name: /^Listed 39 / })).toBeVisible();
  await expect(menu.getByRole("button", { name: /^Listed 40 / })).toHaveCount(0);
  await menu.getByRole("button", { name: /^5 more parts/ }).click();
  await expect(menu.getByRole("searchbox", { name: "Search parts" })).toBeFocused();
});

test("the part menu, and its button closed, say as it happens which other part is building and which failed to build, and a hidden tab's title counts the builds that ended meanwhile", async ({ page }) => {
  test.slow();
  const id = await seed(page, PLATE);
  const other = await seed(page, py(`show(${block(30, 20, 5)})`));
  // Named its own, beside the parts the specs running alongside list.
  const named = `Other bracket ${other.slice(-6)}`;
  await page.request.post(`/api/session/${other}/document`, { data: { op: "title", title: named } });
  /** A program slow to build, `holes` its holes, this run's own: one built before, here or by another spec, is kept, and builds nothing. */
  const length = 40 + Math.random();
  const slow = (holes: number) => py(`box = ${block(length, 30, 20)}\nfor i in range(${holes}):\n    box = box - Pos(3 + (i % 30) * 1.1, 3 + (i // 30) * 0.9, 19.5) * Cylinder(0.3, 0.5)\nshow(box)`);
  /** The other part's program written and built by an agent of the person's own over MCP, not from this page: whether it built. */
  const call = await mcp(page);
  await call("open_document", { id: other });
  const overMcp = async (code: string) => {
    call.write("main.py", code);
    const built = (await call("build_project", {})).result as { isError?: boolean; content: Array<{ text?: string }> };
    return { ok: !built.isError, said: built.content.map((c) => c.text ?? "").join("\n").slice(0, 600) };
  };
  await open(page, id);
  // The switcher's button, which says of the other parts without opening (others the specs alongside leave named beside this one).
  const switcher = page.getByTitle("Switch or rename a part, start a new one, or open an example");
  /** The mark beside the name, which its description words. */
  const mark = switcher.locator("[data-others]");
  const says = (words: string) => new RegExp(`${named}[^.]*${words}`);
  await expect(switcher).not.toHaveAccessibleDescription(new RegExp(named));
  await switcher.click();
  const row = page.getByRole("dialog").getByRole("button", { name: new RegExp(`^${named}`) });
  await expect(row).toContainText("1 version");
  await expect(row.getByRole("img")).toHaveCount(0);

  // Building, said beside it while the build runs, and no more once it is done.
  const building = overMcp(slow(400));
  await expect(row.getByRole("img", { name: "Building" })).toBeVisible();
  await expect(row).toContainText("Building · 1 version");
  await expect(mark).toBeVisible();
  await expect(switcher).toHaveAccessibleDescription(says("building"));
  const built = await building;
  expect(built.ok, built.said).toBe(true);
  await expect(row.getByRole("img")).toHaveCount(0);
  await expect(row).toContainText("2 versions");

  // A change that does not build: failed, until one does.
  expect((await overMcp(broken(py(`show(${block(31, 20, 5)})`)))).ok).toBe(false);
  await expect(row.getByRole("img", { name: "Build failed" })).toBeVisible();
  await expect(row).toContainText("Build failed · 2 versions");
  await page.keyboard.press("Escape");
  await expect(mark).toHaveAttribute("data-others", "failed");
  await expect(switcher).toHaveAccessibleDescription(says("failed to build"));

  // Out of sight, the tab's title counts the build of the other part that ended, until the tab is shown again.
  const title = await page.title();
  const sight = (hidden: boolean) =>
    page.evaluate((hidden) => {
      Object.defineProperty(document, "visibilityState", { value: hidden ? "hidden" : "visible", configurable: true });
      document.dispatchEvent(new Event("visibilitychange"));
    }, hidden);
  await sight(true);
  const again = await overMcp(slow(401));
  expect(again.ok, again.said).toBe(true);
  // At least it: the specs running alongside build parts of the same person's, nobody signing in here, which count too.
  await expect.poll(() => page.title()).toMatch(new RegExp(`^\\([1-9]\\d*\\) ${title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`));
  await sight(false);
  await expect.poll(() => page.title()).toBe(title);
  // Built again: the switcher no longer names it, and its name is still the part's open.
  await expect(switcher).not.toHaveAccessibleDescription(new RegExp(named));
});

test("a part is renamed from its name in the bar: Enter and leaving the field keep the name, Escape and an empty one do not, and one in the list by its line", async ({ page }) => {
  const id = await seed(page, PLATE);
  const other = await seed(page, py(`show(${block(30, 20, 5)})`));
  const call = await mcp(page);
  await call("set_title", { title: "Plate", document: id });
  const listed = `Listed ${other}`.slice(0, 60);
  await call("set_title", { title: listed, document: other });
  await open(page, id);
  const bar = page.getByRole("banner");
  const menu = page.getByRole("dialog");
  const field = page.getByRole("textbox", { name: "Part name" });
  const edit = async (name: string) => {
    await bar.getByRole("button", { name, exact: true }).click();
    await menu.getByRole("button", { name: "Rename part" }).click();
    await expect(field).toBeFocused();
    // Selected whole: what is typed takes its place.
    expect(await field.evaluate((f: HTMLInputElement) => f.value.slice(f.selectionStart!, f.selectionEnd!))).toBe(name);
  };

  await edit("Plate");
  await page.keyboard.type("Desk foot");
  await page.keyboard.press("Enter");
  await expect(bar.getByRole("button", { name: "Desk foot", exact: true })).toBeFocused();
  await expect(page).toHaveTitle(`Desk foot · ${NAME}`);

  // Escape takes the field away, its row in the focus, the switcher open; a name of spaces is none.
  await edit("Desk foot");
  await page.keyboard.type("Not this");
  await page.keyboard.press("Escape");
  await expect(menu.getByRole("button", { name: "Rename part" })).toBeFocused();
  await page.keyboard.press("Enter");
  await field.fill("   ");
  await field.press("Enter");
  await expect(bar.getByRole("button", { name: "Desk foot", exact: true })).toBeFocused();

  // Left by a click outside the switcher, which closes it. As long as a name may be, and no longer.
  await edit("Desk foot");
  await page.keyboard.type("n".repeat(70));
  await page.mouse.click(1000, 400);
  await expect(menu).toHaveCount(0);
  await expect(page).toHaveTitle(`${"n".repeat(60)} · ${NAME}`);

  // Another in the list, by its line's pencil.
  await bar.getByRole("button", { name: "n".repeat(60) }).click();
  await menu.getByRole("searchbox").fill(listed);
  await menu.getByRole("button", { name: new RegExp(`^${listed} `) }).hover();
  await menu.getByRole("button", { name: `Rename ${listed}` }).click();
  await field.fill(`${listed} lid`.slice(-60));
  await field.press("Enter");
  await expect.poll(async () => (await (await page.request.get("/api/sessions")).json()).find((d: { id: string }) => d.id === other)?.title).toMatch(/ lid$/);
  // What was renamed is as the server has it.
  await page.reload();
  await expect(page).toHaveTitle(`${"n".repeat(60)} · ${NAME}`);
});

test("another document opens in the same page with nothing of the one before in it, Back opens that one again, and New a new one each time", async ({ page }) => {
  const a = await seed(page, PLATE);
  const b = await seed(page, py(`show(${block(30, 20, 5)})`));
  const call = await mcp(page);
  await call("set_title", { title: "Switched-from plate", document: a });
  await call("set_title", { title: "Switched-to block", document: b });
  await models(page, {
    agents: [
      {
        id: "acp/claude",
        name: "Claude Code",
        about: "Claude Code on this machine.",
        models: [
          { id: "acp/claude/claude-sonnet-4-6", name: "anthropic/claude-sonnet-4-6", label: "Claude Sonnet 4.6", levels: [] },
          { id: "acp/claude/claude-fable-5-1", name: "anthropic/claude-fable-5-1", label: "Claude Fable 5.1", levels: [] },
        ],
      },
    ],
  });
  const picker = page.getByRole("complementary", { name: "Conversation" }).getByLabel("Model", { exact: true });
  const box = page.getByPlaceholder(/Describe a part/);
  const chip = page.getByText(/planar \(normal \(0, 0, 1\)\) face, 3200mm² at \[40, 20, 10\]/);

  // The first, on a model chosen for it on its address, with words in the box and a face selected.
  await page.goto(`/?session=${a}&model=acp/claude/claude-fable-5-1`);
  await expect(line(page)).toHaveText(/^80 × 40 × 10 mm/);
  await expect(picker).toHaveText("Claude Fable 5.1");
  // Gone if the page is loaded again.
  await page.evaluate(() => ((window as any).__loaded = "once"));
  await box.fill("make it thicker");
  await clickWorld(page, 40, 20, 10);
  await expect(chip).toBeVisible();

  // The other, from the app bar's list: its part and name, in the same page, and none of the first's words, face or model.
  await page.getByTitle("Switch or rename a part, start a new one, or open an example").click();
  await page.getByRole("dialog").getByRole("button", { name: /^Switched-to block/ }).click();
  await expect(page).toHaveTitle(`Switched-to block · ${NAME}`);
  await expect(line(page)).toHaveText(/^30 × 20 × 5 mm/);
  await expect(page).toHaveURL((url) => url.search === `?session=${b}`);
  expect(await page.evaluate(() => (window as any).__loaded)).toBe("once");
  await expect(box).toHaveValue("");
  await expect(chip).toHaveCount(0);
  await expect(picker).toHaveText("Claude Sonnet 4.6");

  // Back is the first again, still in the same page.
  await page.goBack();
  await expect(page).toHaveTitle(`Switched-from plate · ${NAME}`);
  await expect(line(page)).toHaveText(/^80 × 40 × 10 mm/);
  await expect(page).toHaveURL((url) => url.searchParams.get("session") === a);

  // New, twice: a document of its own each time, the second though the address it is on names none already.
  const opened = new Set<string>();
  page.on("request", (req) => {
    const path = new URL(req.url()).pathname;
    if (/^\/api\/session\/[^/]+\/events$/.test(path)) opened.add(path);
  });
  for (const n of [1, 2]) {
    await page.getByTitle("Switch or rename a part, start a new one, or open an example").click();
    await page.getByRole("dialog").getByRole("button", { name: "New part" }).click();
    await expect(page).toHaveURL((url) => url.search === "");
    // Each document's event stream: a new one is a new document.
    await expect.poll(() => opened.size).toBe(n);
    await expect(page.getByRole("paragraph").filter({ hasText: "No part yet" })).toBeVisible();
  }
  expect(await page.evaluate(() => (window as any).__loaded)).toBe("once");
});

test("documents opened one after another in the page leave nothing of the ones before alive: Back and Forward between two, again and again, keep no viewport of theirs", async ({ page }) => {
  const a = await seed(page, PLATE);
  const b = await seed(page, py(`show(${block(30, 20, 5)})`));
  // A name of its own: the other tests' documents are in the same list.
  const title = `Back and forth ${b}`;
  await mcp(page).then((call) => call("set_title", { title, document: b }));
  await open(page, a);
  await page.getByTitle("Switch or rename a part, start a new one, or open an example").click();
  await page.getByRole("dialog").getByRole("button", { name: new RegExp(`^${title}`) }).click();
  await expect(line(page)).toHaveText(/^30 × 20 × 5 mm/);
  const nodes = await liveNodes(page);
  const backAndForth = async () => {
    await page.goBack();
    await expect(line(page)).toHaveText(/^80 × 40 × 10 mm/);
    await page.goForward();
    await expect(line(page)).toHaveText(/^30 × 20 × 5 mm/);
  };
  await backAndForth();
  const once = await nodes();
  const workbench = await page.evaluate(() => document.querySelectorAll("*").length);
  for (let i = 0; i < 4; i++) await backAndForth();
  // Let go of once the page is done with them: a page the machine keeps busy may still hold one it just left for work under way.
  await expect.poll(async () => (await nodes()) - once).toBeLessThan(workbench);
});

test("the workbench switches views on a phone and keeps the draft", async ({ page }) => {
  const id = await seed(page, PLATE);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/?session=${id}`);
  await page.waitForFunction(() => (window as any).__viewport?.shown != null);
  const views = page.getByRole("navigation", { name: "Views" });
  await views.getByRole("tab", { name: "Chat" }).click();
  await page.getByPlaceholder(/Describe a part/).fill("make it taller");
  await views.getByRole("tab", { name: "Program" }).click();
  await expect(page.locator("#param-length")).toBeVisible();
  await views.getByRole("tab", { name: "Model" }).click();
  await expect(page.getByTestId("viewport")).toBeVisible();
  await views.getByRole("tab", { name: "Chat" }).click();
  await expect(page.getByPlaceholder(/Describe a part/)).toHaveValue("make it taller");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test("Settings' MCP gives this app's MCP address and a message for the person's own agent, each to copy, with nothing of signing in, on a phone too", async ({ page, context, baseURL }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const id = await seed(page, PLATE);
  await open(page, id);
  const button = page.getByRole("button", { name: "Settings" });
  const settings = page.getByRole("dialog", { name: "Settings" });
  const panel = settings.getByRole("tabpanel", { name: "MCP" });
  const copied = () => page.evaluate(() => navigator.clipboard.readText());
  await button.click();
  await settings.getByRole("tab", { name: "MCP" }).click();
  await expect(panel).toContainText(`${NAME} is an MCP server: Claude Code, Codex, Cursor, Antigravity, opencode and your other coding agents can connect to it`);
  await expect(panel.getByText(`${baseURL}/api/mcp`, { exact: true })).toBeVisible();

  // Each button says it copied, as an answer's does, and the clipboard holds what it named.
  await panel.getByRole("button", { name: "Copy", exact: true }).click();
  await expect(panel.getByRole("button", { name: "Copied" })).toHaveCount(1);
  expect(await copied()).toBe(`${baseURL}/api/mcp`);
  await panel.getByRole("button", { name: "Copy for your agent" }).click();
  await expect(panel.getByRole("button", { name: "Copied" })).toHaveCount(2);
  // The message is for this address. Nobody signs in here: it has no command that does, and the panel counts no tools.
  const message = await copied();
  expect(message).toContain(`- Claude Code:  claude mcp add --transport http ${ID} ${baseURL}/api/mcp\n- Codex:`);
  expect(message).not.toMatch(/sign|login|auth/i);
  await expect(panel.getByText(/connected/)).toHaveCount(0);

  // Escape closes it, as it does the bar's panels.
  await page.keyboard.press("Escape");
  await expect(panel).toBeHidden();

  // On a phone Settings' button is still in the bar, beside Undo and Export, and Settings inside the screen, on the section its address names.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByRole("navigation", { name: "Views" })).toBeVisible();
  const inBar = await button.boundingBox();
  await page.goto(`/?session=${id}&settings=connect`);
  await expect(panel).toBeVisible();
  for (const box of [inBar, await settings.boundingBox(), await panel.getByRole("button", { name: "Copy for your agent" }).boundingBox()]) expect(box!.x >= 0 && box!.x + box!.width <= 390).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});

test("where the server lets in no tool of the person's own, Settings has no MCP to lead to it", async ({ page }) => {
  const id = await seed(page, PLATE);
  // A desktop server with external MCP tools switched off (src/account/account.ts outsideToolsReach).
  await page.route("**/api/mcp-door", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ outside: false }) }));
  await open(page, id);
  await page.getByRole("button", { name: "Settings" }).click();
  const settings = page.getByRole("dialog", { name: "Settings" });
  await expect(settings.getByRole("tab", { name: "About" })).toBeVisible();
  await expect(settings.getByRole("tab", { name: "MCP" })).toHaveCount(0);
});

test("the panel opens wide enough for its header: the render control, Render and the close button stay inside it", async ({ page }) => {
  const id = await seed(page, PLATE);
  await open(page, id);
  const panel = (await inspector(page).boundingBox())!;
  const inside = async (name: string | RegExp) => {
    const box = (await inspector(page).getByRole("button", { name }).boundingBox())!;
    expect(box.x + box.width, String(name)).toBeLessThanOrEqual(panel.x + panel.width);
  };
  await inside("Render mode");
  await inside("Hide the inspector");
  // With rendering on click and a change waiting, Render joins the header.
  await inspector(page).getByRole("button", { name: "Render mode" }).click();
  await page.getByRole("menuitemradio", { name: "Render on click" }).click();
  const slider = inspector(page).locator('input[type="range"]').first();
  await slider.fill("100");
  await slider.dispatchEvent("pointerup");
  await inside(/^Render(?! mode)/);
  await inside("Hide the inspector");
});

test.describe("on a small touch screen", () => {
  // An iPhone SE's width, and a finger for a pointer: (pointer: coarse) matches, as on the real phone.
  test.use({ viewport: { width: 375, height: 667 }, isMobile: true, hasTouch: true });
  // A phone's status bar folds to its icon once the build's checks are in, its build line with it: that is what opening waits for.
  const opened = async (page: Page, id: string) => {
    await openPage(page, id);
    await expect(page.getByRole("button", { name: "Checks passed" })).toBeVisible();
  };

  test("the panel's Render button stays on screen, and the viewport's tools are a finger's size", async ({ page }) => {
    const id = await seed(page, PLATE);
    await opened(page, id);
    const views = page.getByRole("navigation", { name: "Views" });
    await views.getByRole("tab", { name: "Program" }).click();
    await inspector(page).getByRole("button", { name: "Render mode" }).click();
    await page.getByRole("menuitemradio", { name: "Render on click" }).click();
    const slider = inspector(page).locator('input[type="range"]').first();
    await slider.fill("100");
    await slider.dispatchEvent("pointerup");
    // The waiting change's Render sits beside the tabs; past the screen's edge it could not be tapped.
    const render = inspector(page).getByRole("button", { name: /^Render(?! mode)/ });
    await expect(render).toBeVisible();
    const box = (await render.boundingBox())!;
    expect(box.x + box.width).toBeLessThanOrEqual(375);
    await render.tap();
    await expect(render).toHaveCount(0);

    await views.getByRole("tab", { name: "Model" }).click();
    const tools = page.getByRole("toolbar", { name: "Viewport tools" }).getByRole("radio");
    await expect(tools).toHaveCount(3);
    for (const b of await tools.all()) expect((await b.boundingBox())!.height).toBeGreaterThanOrEqual(40);
  });

  test("an assembly's Explode is one button on the toolbar's one row, and its slider pulls the pieces apart", async ({ page }) => {
    const id = await seed(page, ASSEMBLY);
    await opened(page, id);
    const toolbar = page.getByRole("toolbar", { name: "Viewport tools" });
    const explode = toolbar.getByRole("button", { name: "Explode" });
    await expect(explode).toBeVisible();
    // One row: as tall as its tallest button and the padding, not two.
    expect((await toolbar.boundingBox())!.height).toBeLessThan(2 * 40);
    await explode.tap();
    const slider = page.getByRole("slider", { name: "explode", exact: true });
    await expect(slider).toBeEnabled({ timeout: 15000 });
    const height = () => page.evaluate(() => { const g = (window as any).__viewport.shown.mesh.geometry; g.computeBoundingBox(); return Math.round(g.boundingBox.max.z - g.boundingBox.min.z); });
    await slider.fill("100");
    await expect.poll(height).toBe(73);
  });

  test("while drawing, one finger draws and two fingers turn the part", async ({ page }) => {
    const id = await seed(page, PLATE);
    await opened(page, id);
    await page.getByRole("radio", { name: "Draw" }).tap();
    // Playwright's touchscreen has one finger; Chromium's own input takes several.
    const cdp = await page.context().newCDPSession(page);
    const touch = (type: "touchStart" | "touchMove" | "touchEnd", points: Array<[number, number]>) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: points.map(([x, y], id) => ({ x, y, id })) });
    const camera = () => page.evaluate(() => (window as any).__viewport.camera.position.toArray().map((v: number) => Math.round(v)).join());
    const strokes = () => page.evaluate(() => (window as any).__viewport.ink.strokes.size);
    const box = (await page.getByTestId("viewport").boundingBox())!;
    const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];

    // The second finger lands just after the first has moved a little, as fingers do: no stroke, a turn.
    const before = await camera();
    await touch("touchStart", [[x - 40, y]]);
    await touch("touchMove", [[x - 36, y + 2]]);
    await touch("touchStart", [[x - 36, y + 2], [x + 40, y]]);
    for (let i = 1; i <= 10; i++) await touch("touchMove", [[x - 36 + i * 10, y + 2], [x + 40 + i * 10, y]]);
    await touch("touchEnd", []);
    await expect.poll(camera).not.toBe(before);
    expect(await strokes()).toBe(0);

    // The turn at rest, one finger draws and leaves the view where it is.
    await land(page);
    const turned = await camera();
    await touch("touchStart", [[x - 50, y - 30]]);
    for (let i = 1; i <= 10; i++) await touch("touchMove", [[x - 50 + i * 10, y - 30 + i * 6]]);
    await touch("touchEnd", []);
    await expect.poll(strokes).toBe(1);
    expect(await camera()).toBe(turned);
  });
});

test("a part playing while a change renders can be paused, though not played", async ({ page }) => {
  const id = await seed(page, BAR);
  await open(page, id);
  const play = page.getByRole("button", { name: "Play", exact: true });
  await play.click();
  await expect.poll(() => page.evaluate(() => (window as any).__viewport.values?.spin ?? 0), { timeout: 15_000 }).toBeGreaterThan(0);
  // A change held in flight, as a real part's render is: the page renders while the part plays.
  let release = () => {};
  const held = new Promise<void>((r) => (release = r));
  await page.route(`**/api/session/${id}/document`, async (route) => (await held, route.continue()));
  const slider = inspector(page).locator('input[type="range"]').first();
  await slider.fill("60");
  await slider.dispatchEvent("pointerup");
  await expect(page.getByText("Rendering…").first()).toBeVisible();
  const pause = page.getByRole("button", { name: "Pause" });
  await expect(pause).toBeEnabled();
  await pause.click();
  await expect(play).toHaveAttribute("aria-pressed", "false");
  await expect(play).toBeDisabled();
  release();
});

test("a mechanism whose parts pass through each other says so after it has played", async ({ page }) => {
  // A bar beside a post, long enough to sweep straight through the block beside it.
  const id = await seed(
    page,
    py(
      `post = Pos(0, 0, 5) * Cylinder(5, 10)
post.label = "post"
bar = Pos(6, -3, 2) * ${block(34, 6, 6)}
bar.label = "bar"
stop = Pos(28, -8, 0) * ${block(10, 16, 10)}
stop.label = "block"
show(post, bar, stop)

def spin(angle):  # [0:360]
    bar.location = Rot(0, 0, angle) * bar.location`,
    ),
  );
  await open(page, id);
  await page.getByRole("button", { name: "Play" }).click();
  // The warning comes once the whole sweep has been measured.
  await expect(page.getByText(/collides at \d+ of 24/)).toBeVisible({ timeout: 120_000 });
});

test("a mechanism whose check ran out of time before every position says so, not that it breaks", async ({ page }) => {
  const id = await seed(page, BAR);
  // A heavy part's check, as the server answers one its time budget cut short: 9 of 24 positions measured, nothing found in them.
  await page.route(`**/api/session/${id}/motion?*`, (route) => route.fulfill({ json: { moves: true, motion: { name: "spin", from: 0, to: 360, loops: true }, ok: false, frames: 9, bodies: 1, faults: [], collided: 0, ms: 90_000 } }));
  await open(page, id);
  await page.getByRole("button", { name: "Play" }).click();
  await expect(page.getByText("only 9 positions checked")).toBeVisible();
  await expect(page.getByText(/breaks at/)).toHaveCount(0);
});

test("in a browser that gives the page no WebGL, the stage shows the build's pictures and says the 3D view is unavailable and why, where the page said Something went wrong!", async ({ playwright, baseURL }) => {
  await withoutWebGL(playwright, baseURL, async (page) => {
    const id = await seed(page, PLATE);
    await page.goto(`/?session=${id}`);
    await expect(line(page)).toHaveText(/mm³|cm³/);
    await expect(page.getByRole("status").filter({ hasText: /^The 3D view is unavailable here: .+\. These are pictures of the part as built\.$/ })).toBeVisible();
    const picture = page.getByRole("img", { name: "The part as built, seen from each side" });
    await expect.poll(() => picture.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth)).toBeGreaterThan(0);
    await expect(page.getByText(/Something went wrong/)).toHaveCount(0);
    // Its controls all work on the 3D view: none is offered.
    await expect(page.getByRole("toolbar", { name: "Viewport tools" })).toBeHidden();

    // A new version is pictured anew.
    const first = await picture.getAttribute("src");
    const r = await page.request.post(`/api/session/${id}/document`, { data: { op: "edit", edits: [{ op: "set", name: "length", value: 120 }] } });
    expect(r.ok()).toBe(true);
    await expect(line(page)).toHaveText(/120/);
    await expect.poll(() => picture.getAttribute("src")).not.toBe(first);
    await expect.poll(() => picture.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth)).toBeGreaterThan(0);
  });
});

test("scrubbing Explode auto-frames an untouched camera and returns to rest, while respecting a camera the person moved", async ({ page }) => {
  const id = await seed(page, ASSEMBLY);
  await open(page, id);
  // Studio viewport defaults: 32 deg CAD lens, neutral tone mapping, radial backdrop texture, and shader plane floor grid.
  const setup = await page.evaluate(() => {
    const s = (window as any).__viewport;
    return { fov: s.camera.fov, toneMapping: s.renderer.toneMapping, bgTex: !!s.scene.background?.isTexture, gridMesh: s.grid?.isMesh && s.grid.material?.isShaderMaterial };
  });
  expect(setup).toEqual({ fov: 32, toneMapping: 7, bgTex: true, gridMesh: true });

  const camera = () =>
    page.evaluate(() => {
      const { camera: c, controls } = (window as any).__viewport;
      return {
        dist: Math.round(c.position.distanceTo(controls.target) * 10) / 10,
        target: controls.target.toArray().map((n: number) => Math.round(n * 10) / 10),
        pos: c.position.toArray().map((n: number) => Math.round(n * 10) / 10),
      };
    });
  const inFrame = () =>
    page.evaluate(() => {
      const { camera: c, shown } = (window as any).__viewport;
      const g = shown.mesh.geometry;
      g.computeBoundingBox();
      const { min, max } = g.boundingBox;
      c.updateMatrixWorld();
      const pt = c.position.clone();
      for (const x of [min.x, max.x])
        for (const y of [min.y, max.y])
          for (const z of [min.z, max.z]) {
            pt.set(x, y, z).project(c);
            if (Math.abs(pt.x) > 1 || Math.abs(pt.y) > 1 || Math.abs(pt.z) > 1) return false;
          }
      return true;
    });

  const rest = await camera();
  const slider = page.getByRole("slider", { name: "explode", exact: true });
  await slider.fill("100");
  await expect.poll(() => top(page)).toBe(73);
  const apart = await camera();
  // Untouched: target lifts toward the taller stack's middle, camera backs out, and every corner stays inside the frame.
  expect(apart.target[2]).toBeGreaterThan(rest.target[2] + 15);
  expect(apart.dist).toBeGreaterThan(rest.dist * 1.3);
  expect(await inFrame()).toBe(true);

  // Back to rest: framing returns to where it began.
  await slider.fill("0");
  await expect.poll(() => top(page)).toBe(23);
  expect(await camera()).toEqual(rest);

  // Once the person moves the camera, Explode leaves their camera where they put it.
  const canvas = (await page.locator("canvas").first().boundingBox())!;
  await page.mouse.move(canvas.x + canvas.width / 2, canvas.y + canvas.height / 2);
  await page.mouse.down();
  await page.mouse.move(canvas.x + canvas.width / 2 + 90, canvas.y + canvas.height / 2 + 25, { steps: 8 });
  await page.mouse.up();
  await land(page);
  const moved = await camera();
  await slider.fill("100");
  await expect.poll(() => top(page)).toBe(73);
  expect(await camera()).toEqual(moved);
  await slider.fill("0");
  await expect.poll(() => top(page)).toBe(23);
  expect(await camera()).toEqual(moved);
});

test("a translucent cover renders front-face culled until Section turns on, switching to double-sided for cut walls", async ({ page }) => {
  const id = await seed(
    page,
    py(
      `base = ${block(40, 30, 12)}\nbase.label = "base"\nbase.color = Color("#22252b")\nbase.finish = "matte"\ncover = Pos(0, 0, 12) * ${block(40, 30, 8)}\ncover.label = "cover"\ncover.color = Color(0.75, 0.9, 1.0, 0.35)\ncover.finish = "glass"\nshow(base, cover)`,
    ),
  );
  await open(page, id);
  const sides = () =>
    page.evaluate(() => {
      const mats = [((window as any).__viewport.shown.mesh.material)].flat();
      const opaque = mats.find((m: any) => !m.transparent);
      const clear = mats.find((m: any) => m.transparent);
      return { opaque: opaque?.side, clear: clear?.side, opaqueKey: opaque?.customProgramCacheKey?.(), clearKey: clear?.customProgramCacheKey?.() };
    });
  // Uncut: translucent cover is FrontSide (0), opaque body is DoubleSide (2).
  expect(await sides()).toEqual({ opaque: 2, clear: 0, opaqueKey: "cad-default", clearKey: "cad-default" });

  // Section ON: translucent cover switches to DoubleSide (2); OFF switches it back to FrontSide (0).
  await page.getByRole("button", { name: "Section", exact: true }).click();
  await expect.poll(async () => (await sides()).clear).toBe(2);
  await page.getByRole("button", { name: "Section", exact: true }).click();
  await expect.poll(async () => (await sides()).clear).toBe(0);

  // Finishes mode: opaque body gets crease glint, translucent glass cover does not, and stays FrontSide.
  const { toolbar, more, panel } = viewportTools(page);
  const finishes = toolbar.getByRole("button", { name: "Finishes", exact: true });
  if (await finishes.isVisible()) await finishes.click();
  else {
    await more.click();
    await panel.getByRole("button", { name: /^Finishes/ }).click();
    await page.keyboard.press("Escape");
  }
  await expect.poll(async () => (await sides()).opaqueKey).toBe("cad-finish-crease");
  const fin = await sides();
  expect(fin.clear).toBe(0);
  expect(fin.clearKey).not.toBe("cad-finish-crease");
});
