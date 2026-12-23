import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, type Locator } from "@playwright/test";
import { mcp } from "./mcp";
import { BRAND, open, screenAt, seed, tabTo, test, viewportTools, write } from "./page";

/** The app's name as it shows. */
const { name: NAME } = BRAND;

/**
 * The product app (`apps/product`), its builds run by Python build123d:
 * its threaded jar opens from the welcome under the product's brand, its two
 * pieces are counted from its build, the explode slider lifts the lid off with
 * no build, the export menu offers STEP, and the page says nothing of OpenSCAD.
 * A part that moves plays from its one build with no frame asked for.
 */
test("opens its threaded jar, two pieces pulled apart by the slider its build brings, exported as its STEP, and says nothing of OpenSCAD", async ({ page }) => {
  const opened = await page.request.post("/api/examples", { data: { id: "threaded-jar" } });
  const { id } = (await opened.json()) as { id: string };
  await open(page, id);
  await expect(page.getByRole("banner").getByText(NAME, { exact: true })).toBeVisible();
  await expect.poll(() => page.title()).toContain(NAME);
  expect((await (await page.request.get("/favicon.svg")).body()).toString("utf8")).toBe(readFileSync(join(import.meta.dirname, "..", "apps", "product", "icon.svg"), "utf8"));
  await expect(page.getByText(/· 2 pieces$/)).toBeVisible();

  // The lid lifts off by the slider, the far end of the pieces' own layout, with no build.
  const height = () =>
    page.evaluate(() => {
      const g = (window as any).__viewport.shown.mesh.geometry;
      g.computeBoundingBox();
      return Math.round(g.boundingBox.max.z - g.boundingBox.min.z);
    });
  const rest = await height();
  await page.getByRole("slider", { name: "explode", exact: true }).fill("100");
  await expect.poll(height).toBeGreaterThan(rest + 20);

  // The STEP is the build's own file.
  const step = await page.request.get(`/api/session/${id}/export?format=step`);
  expect([step.status(), (await step.text()).slice(0, 13)]).toEqual([200, "ISO-10303-21;"]);
  await page.getByRole("button", { name: "Export" }).click();
  await expect(page.getByRole("dialog", { name: "Export" }).getByText("STEP", { exact: true })).toBeVisible();

  expect(await page.locator("body").innerText()).not.toMatch(/openscad|\.scad\b|main\.json|bosl2|\$t\b/i);
});

/** A bar on a base, the bar longer than the base is wide, turning round as `spin` goes 0 → 360, and a cap on the bar's middle that `lift` raises 20 mm: two motions. */
const TURNTABLE = `from build123d import *
from ocp_vscode import show

base = Box(60, 60, 4, align=(Align.CENTER, Align.CENTER, Align.MAX))
base.label = "base"
base.color = Color("gray")
bar = Box(100, 6, 6, align=(Align.CENTER, Align.CENTER, Align.MIN))
bar.label = "bar"
bar.color = Color("orange")
cap = Pos(0, 0, 6) * Cylinder(5, 3, align=(Align.CENTER, Align.CENTER, Align.MIN))
cap.label = "cap"
cap.color = Color("white")
bar_at = bar.location
cap_at = cap.location
show(Compound(children=[base, bar, cap], label="turntable"))

def spin(angle):  # [0:360] Bar (°)
    bar.location = bar_at * Rot(0, 0, angle)
    cap.location = Rot(0, 0, angle) * cap_at

def lift(height):  # [0:20] Cap (mm)
    cap.location = Pos(0, 0, height) * cap.location
`;

/** The turntable with its cap marked bought. */
const BOUGHT_CAP = TURNTABLE.replace('cap.color = Color("white")', 'cap.color = Color("white")\ncap.bought = True');

test("a part that moves plays from its one build, the page moving its pieces; the menu picks which motion plays, Pause holds the pose, Stop puts it back", async ({ page }) => {
  await open(page, await seed(page, TURNTABLE, "turntable"));
  const play = page.getByRole("button", { name: "Play", exact: true });
  await expect(play).toBeVisible({ timeout: 60_000 });
  /** How far the part on screen reaches along x, along y and up: the bar's length lies along x at rest, along y a quarter turn on, and the cap rises. */
  const span = () =>
    page.evaluate(() => {
      const g = (window as any).__viewport.shown.mesh.geometry;
      g.computeBoundingBox();
      const { min, max } = g.boundingBox;
      return [Math.round(max.x - min.x), Math.round(max.y - min.y), Math.round(max.z)];
    });
  expect(await span()).toEqual([100, 60, 9]);

  // The first motion plays: the bar comes round off the x axis, the cap where it is built. Its moves come from the server as Play asks for them, however busy the machine keeps it; then the page plays them.
  const moves = page.waitForResponse((r) => /[?&]poses=1/.test(r.url()), { timeout: 60_000 });
  await play.click();
  expect((await moves).ok()).toBe(true);
  // Looked at every 130 ms: the bar turns once a second, so looks a second apart (expect.poll's own, from its fourth) all find it at one angle, and along x again and again where the fourth did.
  await expect.poll(async () => (await span())[1], { timeout: 15_000, intervals: [130] }).toBeGreaterThan(70);
  expect((await span())[2]).toBe(9);
  await page.getByRole("button", { name: "Pause" }).click();
  await expect(play).toHaveAttribute("aria-pressed", "false");
  const held = await span();
  const at = await page.evaluate(() => (window as any).__viewport.values);
  await page.waitForTimeout(300);
  expect([await span(), await page.evaluate(() => (window as any).__viewport.values)]).toEqual([held, at]);

  // The menu picks the other: the cap rises, the bar staying where the pause left it.
  await page.getByRole("button", { name: /^Motion spin/ }).click();
  await page.getByRole("button", { name: /^lift/ }).click();
  await play.click();
  await expect.poll(async () => (await span())[2], { timeout: 15_000 }).toBeGreaterThan(15);
  expect((await span()).slice(0, 2)).toEqual(held.slice(0, 2));
  await page.getByRole("button", { name: "Pause" }).click();

  await page.getByRole("toolbar", { name: "Viewport tools" }).getByRole("button", { name: "Stop", exact: true }).click();
  expect(await page.evaluate(() => (window as any).__viewport.shown === (window as any).__viewport.main)).toBe(true);
  expect(await span()).toEqual([100, 60, 9]);
});

test("a slider for each motion moves its pieces live, the sliders combining, with no request to the server; a face picked there says each motion's value, and Stop puts every one back, the face going with its piece to rest", async ({ page }) => {
  const id = await seed(page, TURNTABLE, "sliders");
  await open(page, id);
  const call = await mcp(page);
  await call("open_document", { id });
  await expect(page.getByRole("button", { name: "Play", exact: true })).toBeVisible({ timeout: 60_000 });
  const span = () =>
    page.evaluate(() => {
      const g = (window as any).__viewport.shown.mesh.geometry;
      g.computeBoundingBox();
      const { min, max } = g.boundingBox;
      return [Math.round(max.x - min.x), Math.round(max.y - min.y), Math.round(max.z)];
    });

  await page.getByRole("button", { name: "Move" }).click();
  const lift = page.getByRole("slider", { name: "lift", exact: true });
  await expect(lift).toBeEnabled();
  const asked: string[] = [];
  page.on("request", (r) => /\/mesh/.test(r.url()) && asked.push(r.url()));
  await lift.fill("20");
  await expect.poll(span).toEqual([100, 60, 29]);
  // The bar turns a quarter while the cap stays up: the motions combine.
  await page.getByRole("textbox", { name: "spin value" }).fill("90");
  await expect.poll(span).toEqual([60, 100, 29]);
  expect(asked).toEqual([]);

  // A face picked there is where both motions put it, and says each.
  await page.keyboard.press("Escape");
  const top = await screenAt(page, 0, 0, 29);
  await page.mouse.click(top.x, top.y);
  await expect(page.getByText(/planar \(normal \(0, 0, 1\)\) face, [\d.]+mm² at \[0, 0, 29\], with (spin at 90, lift at 20|lift at 20, spin at 90)/)).toBeVisible();

  // At rest, the face is where its piece is, naming no pose, to an agent outside the app too.
  await page.getByRole("toolbar", { name: "Viewport tools" }).getByRole("button", { name: "Stop", exact: true }).click();
  expect(await span()).toEqual([100, 60, 9]);
  await expect(page.getByText(/with (spin|lift) at/)).toHaveCount(0);
  await expect(page.getByText(/planar \(normal \(0, 0, 1\)\) face, [\d.]+mm² at \[0, 0, 9\]/)).toBeVisible();
  await expect.poll(async () => (await call("pointed", {})).result.content[0].text as string).toMatch(/planar \(normal \(0, 0, 1\)\) face, [\d.]+mm² at \[0, 0, 9\]\. /);
});

/** A knob on a plate, over the plate's screw hole: the knob's side a cylinder of radius 5, 7 mm tall. */
const KNOB = `from build123d import *
from ocp_vscode import show

plate = Box(40, 40, 4, align=(Align.CENTER, Align.CENTER, Align.MIN)) - Cylinder(1.6, 4, align=(Align.CENTER, Align.CENTER, Align.MIN))
plate.label = "plate"
plate.color = Color("gray")
knob = Pos(0, 0, 4) * Cylinder(5, 7, align=(Align.CENTER, Align.CENTER, Align.MIN))
knob.label = "knob"
knob.color = Color("orange")
show(Compound(children=[plate, knob], label="panel"))
`;

test("a face selected is named by the surface it lies on, on its chip and to an agent outside the app, as a dot drawn on it is", async ({ page }) => {
  const id = await seed(page, KNOB, "knob");
  await open(page, id);
  const call = await mcp(page);
  await call("open_document", { id });
  // The knob's side, where it faces the camera the page opens with.
  const side = await screenAt(page, 3.1, -3.9, 7.5);
  await page.mouse.click(side.x, side.y);
  const named = /cylindrical \(radius 5 mm, Ø 10 mm, axis \(0, 0, -?1\) through \([^)]*\)\) face, 219\.\dmm² at \[0, 0, 7\.5\]/;
  await expect(page.getByText(named)).toBeVisible();
  await expect.poll(async () => (await call("pointed", {})).result.content[0].text as string).toMatch(new RegExp(`^The user has selected a face of the current model in the viewport: ${named.source}`));
  // A dot drawn on it says the same of its face.
  await page.getByRole("radio", { name: "Draw" }).click();
  await page.mouse.click(side.x, side.y);
  await expect.poll(async () => (await call("pointed", {})).result.content[0].text as string).toMatch(/a dot at \([^)]*\) on the cylindrical \(radius 5 mm, Ø 10 mm,/);
});

test("Play pressed while the Hardware switch's view is on its way plays once it is in, rather than giving up", async ({ page }) => {
  // The turntable's cap bought: the Hardware switch draws it, and every motion moves it with the bar.
  const id = await seed(page, BOUGHT_CAP, "hardware-play");
  await open(page, id);
  const play = page.getByRole("button", { name: "Play", exact: true });
  await expect(play).toBeVisible({ timeout: 60_000 });
  // The view with the hardware drawn, held on its way as a slow render's is.
  let release = () => {};
  const held = new Promise<void>((r) => (release = r));
  await page.route(/\/mesh\?.*hardware=1/, async (route) => (await held, route.continue()));
  await page.getByRole("button", { name: "Hardware" }).click();
  const poses = page.waitForResponse(/[?&]poses=1/).catch(() => null);
  await play.click();
  // Let go once the motions have been asked for without the view, where Play would have given up, or once it is clear they wait for it.
  await Promise.race([poses, page.waitForTimeout(3000)]);
  release();
  await expect.poll(() => page.evaluate(() => (window as any).__viewport.values?.spin ?? 0), { timeout: 15_000 }).toBeGreaterThan(0);
  await expect(page.getByRole("button", { name: "Pause" })).toHaveAttribute("aria-pressed", "true");
});

test("Play says where the moves did not come, rather than waiting on them or giving up, and plays at the next press", async ({ page }) => {
  await open(page, await seed(page, TURNTABLE, "moves-missing"));
  const play = page.getByRole("button", { name: "Play", exact: true });
  await expect(play).toBeVisible({ timeout: 60_000 });
  let asked = 0;
  // The connection drops under the first ask, and a server restarting answers the once more 503.
  await page.route(/[?&]poses=1/, (route) => (asked++ === 0 ? route.abort() : asked === 2 ? route.fulfill({ status: 503, body: "" }) : route.continue()));
  const note = page.getByText("Motion unavailable", { exact: true });
  await play.click();
  await expect(note).toBeVisible({ timeout: 15_000 });
  // Missing, not failed: Play is offered again.
  await expect(play).toHaveAttribute("aria-pressed", "false");
  await expect(play).toBeEnabled();
  await play.click();
  await expect.poll(() => page.evaluate(() => (window as any).__viewport.values?.spin ?? 0), { timeout: 15_000 }).toBeGreaterThan(0);
  await expect(note).toHaveCount(0);
  expect(asked).toBe(3);
});

test("a motion's slider taken back to 0 is the part at rest: no Stop offered, no pose kept; a field emptied is not 0", async ({ page }) => {
  await open(page, await seed(page, TURNTABLE, "back-to-rest"));
  await expect(page.getByRole("button", { name: "Play", exact: true })).toBeVisible({ timeout: 60_000 });
  const stop = page.getByRole("toolbar", { name: "Viewport tools" }).getByRole("button", { name: "Stop", exact: true });
  await page.getByRole("button", { name: "Move" }).click();
  const lift = page.getByRole("textbox", { name: "lift value" });
  await expect(page.getByRole("slider", { name: "lift", exact: true })).toBeEnabled();
  await lift.fill("20");
  await expect(stop).toBeVisible();
  // Emptied on the way to another number, the field leaves the cap where it is; typed past the range's end, the cap goes no further, and the field says where it is once left.
  const values = () => page.evaluate(() => (window as any).__viewport.values);
  await lift.fill("");
  expect(await values()).toEqual({ lift: 20 });
  await lift.fill("5");
  expect(await values()).toEqual({ lift: 5 });
  await lift.fill("30");
  expect(await values()).toEqual({ lift: 20 });
  await expect(lift).toHaveValue("30");
  await lift.blur();
  await expect(lift).toHaveValue("20");
  await lift.fill("0");
  await expect(stop).toHaveCount(0);
  expect(await values()).toBeNull();
});

test("a motion's slider dragged while Play moves it pauses Play there, from the press on: its moves still on their way, and before its first frame", async ({ page }) => {
  const id = await seed(page, TURNTABLE, "drag-while-playing");
  await page.clock.install();
  await open(page, id);
  const play = page.getByRole("button", { name: "Play", exact: true });
  await expect(play).toBeVisible({ timeout: 60_000 });
  const values = () => page.evaluate(() => (window as any).__viewport.values);
  const move = page.getByRole("button", { name: "Move" });
  const spin = page.getByRole("slider", { name: "spin", exact: true });
  // The moves held on their way, as a busy server holds them; the page's clock standing still, so Play's first frame waits however quickly the browser goes.
  let release = () => {};
  const held = new Promise<void>((r) => (release = r));
  let asked = 0;
  await page.route(/[?&]poses=1/, async (route) => (asked++, await held, route.continue()));
  await page.clock.pauseAt(Date.now() + 1000);
  await play.click();
  await expect(page.getByRole("button", { name: "Pause", exact: true })).toHaveAttribute("aria-pressed", "true");
  await move.click();
  // The slider waits for the moves Play asked for, asking none of its own, so it is dragged once Play has them, before its first frame.
  await expect(spin).toBeDisabled();
  release();
  await spin.fill("90");
  await page.clock.runFor(100);
  await expect(play).toHaveAttribute("aria-pressed", "false");
  await page.clock.runFor(300);
  expect([await values(), asked]).toEqual([{ spin: 90 }, 1]);

  // Played on from there, and dragged while it moves.
  await page.keyboard.press("Escape");
  await play.click();
  await page.clock.runFor(300);
  expect((await values()).spin).toBeGreaterThan(90);
  await move.click();
  await spin.fill("45");
  await page.clock.runFor(100);
  await expect(play).toHaveAttribute("aria-pressed", "false");
  await page.clock.runFor(300);
  expect(await values()).toEqual({ spin: 45 });
});

test("a motion its build keeps no moves for fails Play for itself alone: another picked plays", async ({ page }) => {
  await open(page, await seed(page, TURNTABLE, "no-such-motion"));
  const play = page.getByRole("button", { name: "Play", exact: true });
  await expect(play).toBeVisible({ timeout: 60_000 });
  // The build's moves as the server sends them, spin's left out.
  await page.route(/[?&]poses=1/, async (route) => {
    const response = await route.fetch();
    const kept = (await response.json()) as { motions: Array<{ name: string }> };
    await route.fulfill({ response, json: { ...kept, motions: kept.motions.filter((m) => m.name !== "spin") } });
  });
  await play.click();
  await expect(play).toBeDisabled();
  await page.getByRole("button", { name: /^Motion spin/ }).click();
  await page.getByRole("button", { name: /^lift/ }).click();
  await expect(play).toBeEnabled();
  await play.click();
  await expect.poll(() => page.evaluate(() => (window as any).__viewport.values?.lift ?? 0), { timeout: 15_000 }).toBeGreaterThan(0);
});

/** How far the part on screen reaches along x, along y and up. */
const spanOf = (page: import("@playwright/test").Page) =>
  page.evaluate(() => {
    const g = (window as any).__viewport.shown.mesh.geometry;
    g.computeBoundingBox();
    const { min, max } = g.boundingBox;
    return [Math.round(max.x - min.x), Math.round(max.y - min.y), Math.round(max.z)];
  });

test("a pose set by hand stays across the Hardware switch and a rebuild, within its motion's range as the rebuild has it", async ({ page }) => {
  // The cap bought: the Hardware switch draws it, on the bar's middle.
  const program = BOUGHT_CAP;
  const id = await seed(page, program, "pose-kept");
  await open(page, id);
  await expect(page.getByRole("button", { name: "Play", exact: true })).toBeVisible({ timeout: 60_000 });
  await page.getByRole("button", { name: "Move" }).click();
  await expect(page.getByRole("slider", { name: "spin", exact: true })).toBeEnabled();
  await page.getByRole("textbox", { name: "spin value" }).fill("90");
  await expect.poll(() => spanOf(page)).toEqual([60, 100, 6]);
  await page.keyboard.press("Escape");
  // From here on, every frame the page draws: none may show the part at rest.
  await page.evaluate(() => {
    const w = window as any;
    w.__rested = false;
    const every = () => {
      if (w.__viewport.values === null) w.__rested = true;
      requestAnimationFrame(every);
    };
    requestAnimationFrame(every);
  });
  const values = () => page.evaluate(() => (window as any).__viewport.values);

  // The cap drawn, the bar still turned.
  await page.getByRole("button", { name: "Hardware" }).click();
  await expect.poll(() => spanOf(page), { timeout: 15_000 }).toEqual([60, 100, 9]);
  expect(await values()).toEqual({ spin: 90 });

  // A rebuild whose spin runs to 60 now: the bar turned as far as it goes.
  expect((await write(page, id, program.replace("# [0:360] Bar (°)", "# [0:60] Bar (°)"), { label: "shorter spin" })).ok).toBe(true);
  await expect.poll(values, { timeout: 15_000 }).toEqual({ spin: 60 });
  await expect.poll(() => spanOf(page)).toEqual([60, 90, 9]);
  expect(await page.evaluate(() => (window as any).__rested)).toBe(false);
});

/** The turntable dressed as a car is: its base painted and its cap chrome and bought, so the toolbar has every control it can — Finishes, Hardware, Explode, Play with its two motions and speed, and Move. */
const DRESSED = TURNTABLE.replace('base.color = Color("gray")', 'base.color = Color("gray")\nbase.finish = "gloss paint"').replace('cap.color = Color("white")', 'cap.color = Color("white")\ncap.bought = True\ncap.finish = "chrome"');

test("the toolbar is one row at 1440 and 1280 px with the rails as they start and at a phone's width, Hardware, Explode, Play and Move on it and the rest in More by name, which works from the keyboard, and Move's panel opens over the model", async ({ page }) => {
  const id = await seed(page, DRESSED, "dressed");
  const { toolbar, more, panel, rows } = viewportTools(page);
  const stage = page.getByRole("main");
  // The model's room: the stage at least this wide.
  for (const [width, height, room] of [[1440, 900, 712], [1280, 800, 552], [390, 844, 390]] as const) {
    await page.setViewportSize({ width, height });
    await open(page, id);
    await expect(toolbar.getByRole("button", { name: "Play", exact: true })).toBeVisible({ timeout: 60_000 });
    for (const name of ["Hardware", "Move"]) await expect(toolbar.getByRole("button", { name, exact: true }), `${name} at ${width} px`).toBeVisible();
    await expect(toolbar.getByRole("slider", { name: "explode", exact: true }).or(toolbar.getByRole("button", { name: "Explode", exact: true })), `Explode at ${width} px`).toBeVisible();
    expect(await rows(), `rows at ${width} px`).toBe(1);
    expect((await stage.boundingBox())!.width, `the model's room at ${width} px`).toBeGreaterThanOrEqual(room);

    // Each of the rest is on the row or in More, once, named there.
    if (await more.isVisible()) await more.click();
    const placed: Array<[string, Locator, Locator]> = [
      ["Section", toolbar.getByRole("button", { name: "Section", exact: true }), panel.getByRole("button", { name: /^Section/ })],
      ["Finishes", toolbar.getByRole("button", { name: "Finishes", exact: true }), panel.getByRole("button", { name: /^Finishes/ })],
      ["Fit", toolbar.getByRole("button", { name: "Fit", exact: true }), panel.getByRole("button", { name: /^Fit/ })],
      ["View", toolbar.getByRole("button", { name: "View", exact: true }), panel.getByRole("group", { name: "View" }).getByRole("button", { name: "Top" })],
      ["Capture", toolbar.getByRole("button", { name: "Capture", exact: true }), panel.getByRole("group", { name: "Capture" }).getByRole("button", { name: /^Screenshot/ })],
      ["the motion", toolbar.getByRole("button", { name: /^Motion spin/ }), panel.getByRole("group", { name: "Which motion Play plays" }).getByRole("button", { name: /^lift/ })],
      ["the speed", toolbar.getByRole("button", { name: /^Speed 1×/ }), panel.getByRole("group", { name: "Play's speed" }).getByRole("button", { name: /^0\.5×/ })],
    ];
    for (const [name, row, inMore] of placed) await expect(row.or(inMore), `${name} at ${width} px`).toHaveCount(1);
    await page.keyboard.press("Escape");
    await expect(panel).toHaveCount(0);

    // Move's sliders open over the model, never over the conversation beside it.
    const move = toolbar.getByRole("button", { name: "Move", exact: true });
    await move.click();
    await expect(panel.getByRole("slider", { name: "lift", exact: true })).toBeVisible();
    const [over, under] = [(await panel.boundingBox())!, (await stage.boundingBox())!];
    expect(over.x >= under.x && over.x + over.width <= under.x + under.width, `Move's panel inside the model at ${width} px`).toBe(true);
    await page.keyboard.press("Escape");
    await expect(move).toBeFocused();
  }

  // At a phone's width the motions are in More: one picked there with the keyboard alone is the one Play plays.
  await more.focus();
  await page.keyboard.press("Enter");
  await tabTo(page, panel.getByRole("group", { name: "Which motion Play plays" }).getByRole("button", { name: /^lift/ }));
  await page.keyboard.press("Enter");
  await expect(panel).toHaveCount(0);
  await expect(more).toBeFocused();
  await toolbar.getByRole("button", { name: "Play", exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__viewport.values?.lift ?? 0), { timeout: 15_000 }).toBeGreaterThan(0);
  expect(await page.evaluate(() => (window as any).__viewport.values?.spin ?? 0)).toBe(0);
});

test("while the latest edit does not build, Move and Play pose the build on screen, and the Parameters panel says so once", async ({ page }) => {
  const id = await seed(page, TURNTABLE, "failed-edit");
  await open(page, id);
  await expect(page.getByRole("button", { name: "Play", exact: true })).toBeVisible({ timeout: 60_000 });
  expect((await write(page, id, TURNTABLE.replace("show(", 'raise ValueError("Failed creating a fillet with radius of 30")\nshow('), { turn: "turn-bad", keep: true })).ok).toBe(false);
  await expect(page.getByRole("region", { name: "Build status" }).getByText("Build failed · showing v1, the last good build")).toBeVisible();
  await expect(page.getByText("Build failed · showing v1, the last good build. The latest edit does not build; the sliders apply once it does.")).toHaveCount(1);
  await expect(page.getByRole("button", { name: "Play", exact: true })).toBeEnabled();
  await page.getByRole("button", { name: "Move" }).click();
  const lift = page.getByRole("slider", { name: "lift", exact: true });
  await expect(lift).toBeEnabled();
  await lift.fill("20");
  await expect.poll(() => spanOf(page)).toEqual([100, 60, 29]);
});
