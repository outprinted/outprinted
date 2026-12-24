import { expect } from "@playwright/test";
import { block, cube, py } from "../src/cad/build123d/programs.testing";
import { mcp, measuredNotSure } from "./mcp";
import { inspector, open, printTab, program, screenAt, seed, test, viewportTools } from "./page";

/**
 * The Print tab through the real page, a view at a time. Slice: the plates on
 * the stage and in the panel, one of them chosen, what each piece, filament
 * and setting of the process is set to, and the plate sliced and printed by
 * itself. Parts is bom.spec.ts's. Steps, on a box with a magnet sealed in its
 * floor or glued in and a lid that prints top down: one numbered list of
 * cards with tick boxes kept with the document, in the groups how-to-print.md
 * writes them under. Print: what is done before printing, then the plate as
 * the Bambu 3MF lays it out for the configuration's printer, then its pause
 * for the magnet, the box cut there with the magnet in its pocket, worded by
 * the step that pictures that pause. Then Assemble and Test, each step with
 * its picture of the part; until how-to-print.md is written, a way to ask the
 * agent for it. The steps are live: the setting they name is its control, a
 * passage shows only for the setting it is written for, and a value the
 * program echoes reads as it is now.
 */
const BOX = py(
  `glued = magnets == "glued"
pocket = 2.8 if glued else 1.2
box = ${block(40, 30, 20)} - Pos(2, 2, 2) * ${block(36, 26, 20)} - Pos(20, 15, (-1 if glued else 0.6) + pocket / 2) * Cylinder(5.2, pocket)
box.label = "box"
lid = Pos(0, 0, 20) * (${block(40, 30, 3)} + Pos(2.2, 2.2, -2) * ${block(35.6, 25.6, 2)})
lid.label = "lid"
magnet = Pos(20, 15, 1.1) * Cylinder(5, 1)
magnet.label = "magnet"
magnet.bought = True
echo(pocket="2.8 mm" if glued else "1.2 mm")
echo(lid_edge=Vector(20, 0, 21.5))
show(box, lid, magnet)

def exploded():
    lid.location = Pos(0, 0, 40) * lid.location

def printed():
    lid.location = Pos(50, 30, 3) * Rot(180, 0, 0)`,
  'magnets = "embedded"  # [embedded, glued]',
);

const STEPS = `# Print
## Mark the magnet
Dot its top face.
<!-- picture lid_edge -->

## Magnet in
Set *Magnets* to how the magnet goes in.
<!-- if magnets == "glued" -->
Glue the magnet into its {pocket} pocket from below.
<!-- else -->
At the pause, drop the magnet into its {pocket} pocket.
<!-- end -->
<!-- picture pause box -->

# Assemble
## Close it
Press the lid on.
<!-- picture lid_edge -->

# Test
## Shake it
Nothing rattles.
<!-- picture lid_edge from top -->
`;

/** A large tile and a small peg beside it, which one plate holds. */
const TILE_AND_PEG = py(`tile = ${block(100, 100, 10)}\ntile.label = "tile"\npeg = Pos(150, 0, 0) * ${block(10)}\npeg.label = "peg"\nshow(tile, peg)`);

test("a piece is put on a plate of its own, that plate chosen in the panel or on the stage, and sliced and saved by itself", async ({ page }) => {
  const id = await seed(page, TILE_AND_PEG, "print-plates");
  await open(page, id);
  const tab = await printTab(page);
  const history = inspector(page).getByRole("tab", { name: /History/ });
  const versions = await history.textContent();
  const cards = tab.getByTestId("print-plate-card");
  const row = (piece: string) => tab.locator(`[data-testid="print-piece"][data-key="${piece}"]`);
  // One plate holds both: nothing to choose between.
  await expect(tab.getByTestId("print-piece")).toHaveCount(2);
  await expect(cards).toHaveCount(0);

  await row("peg").getByRole("combobox", { name: "Plate of peg" }).selectOption("New plate");
  await expect(cards).toHaveCount(2);
  await expect(cards.nth(0)).toHaveAccessibleName("Plate 1: 1 piece, Not sliced");
  await expect(cards.nth(1)).toHaveAccessibleName("Plate 2: 1 piece, Not sliced");
  await expect(cards.nth(0)).toBeChecked();
  await expect(row("tile")).toBeVisible();
  await expect(row("peg")).toHaveCount(0);
  // Set beside the program, which it leaves as it was.
  await expect(history).toHaveText(versions!);

  await cards.nth(1).click();
  await expect(cards.nth(1)).toBeChecked();
  await expect(row("peg")).toBeVisible();
  // On the stage, a click on a plate chooses it, and one on a piece that piece with its plate. The plates lie side by side, the second a bed and a fifth of one along.
  const second = 256 * 1.2;
  const click = async (x: number, y: number, z: number) => {
    const at = await screenAt(page, x, y, z);
    await page.mouse.click(at.x, at.y);
  };
  await click(20, 20, 0);
  await expect(cards.nth(0)).toBeChecked();
  await click(second + 128, 128, 10);
  await expect(cards.nth(1)).toBeChecked();
  await expect(row("peg").getByRole("button", { name: "peg", exact: true })).toHaveAttribute("aria-pressed", "true");

  // The plate chosen is sliced, its layers shown, and the other is not.
  await tab.getByRole("button", { name: "Slice plate 2", exact: true }).click();
  await expect(page.getByTestId("print-layers-said")).toHaveText(/Layer 50 \/ 50\s*10 mm/);
  await expect(page.getByTestId("print-stage").getByRole("radio", { name: "Preview" })).toBeChecked();
  await expect(tab.getByTestId("print-time")).toHaveText(/^\d+ min$/);
  await expect(cards.nth(0)).toHaveAccessibleName("Plate 1: 1 piece, Not sliced");
  await expect(cards.nth(1)).toHaveAccessibleName(/^Plate 2: 1 piece, \d+ min$/);
  await tab.getByRole("button", { name: "More ways to print" }).click();
  const saved = page.getByRole("link", { name: /^Save plate 2's G-code/ });
  await expect(saved).toHaveAttribute("href", `/api/session/${id}/print/gcode?plate=2`);
  expect((await page.request.get(`/api/session/${id}/print/gcode?plate=2`)).status()).toBe(200);
  await page.keyboard.press("Escape");

  // Every plate at once, from beside the button.
  await tab.getByRole("button", { name: "More ways to slice" }).click();
  await page.getByRole("menuitem", { name: "Slice all 2 plates" }).click();
  await expect(tab.getByTestId("print-total")).toHaveText(/^All: /);
  await expect(cards.nth(0)).toHaveAccessibleName(/^Plate 1: 1 piece, \d+ (h|min)/);
});

test("a setting changed on the Print tab is kept with the document without a version, sliced by, and put back", async ({ page }) => {
  const id = await seed(page, cube(20), "print-settings");
  await open(page, id);
  const tab = await printTab(page);
  const was = await program(page, id);
  const history = inspector(page).getByRole("tab", { name: /History/ });
  const versions = await history.textContent();
  const slice = tab.getByRole("button", { name: "Slice", exact: true });
  const weight = async () => Number.parseFloat((await tab.getByTestId("print-grams").textContent())!);
  await slice.click();
  await expect(tab.getByTestId("print-grams")).toBeVisible();
  const before = await weight();

  // Found by its name, whichever tab of the settings has it.
  await tab.getByRole("searchbox", { name: "Search the settings of the whole print" }).fill("infill density");
  const density = tab.locator('[data-testid="print-setting"][data-key="sparse_infill_density"]');
  const field = density.getByRole("textbox");
  await field.fill("140");
  await field.press("Enter");
  await expect(density.getByRole("alert")).toHaveText("It takes 0 to 100%.");
  await expect(tab.getByTestId("print-changed")).toHaveCount(0);
  await field.fill("70");
  await field.press("Enter");
  await expect(density).toHaveAttribute("data-changed", "true");
  await expect(tab.getByTestId("print-changed")).toHaveText("1 changed");
  // The slice there was is not of the print as it is set now.
  await expect(tab.getByTestId("print-plate-said")).toHaveText("Not sliced yet");
  await slice.click();
  await expect(tab.getByTestId("print-grams")).toBeVisible();
  expect(await weight()).toBeGreaterThan(before);

  await page.reload();
  await printTab(page);
  await tab.getByTestId("print-changed").click();
  await expect(tab.getByTestId("print-setting")).toHaveCount(1);
  await expect(field).toHaveValue("70");
  await expect(history).toHaveText(versions!);
  expect(await program(page, id)).toBe(was);

  // Put back, and sliced already: the slice from before is kept, and shown in place of the other's, dimmed until the server has answered.
  await density.getByRole("button", { name: "Reset Sparse infill density" }).click();
  await expect(tab.getByTestId("print-changed")).toHaveCount(0);
  await expect.poll(weight).toBe(before);
});

test("a piece is set apart from the rest of the print, and a filament picked from the slicer's and set", async ({ page }) => {
  const id = await seed(page, TILE_AND_PEG, "print-pieces");
  await open(page, id);
  const tab = await printTab(page);
  const setting = (key: string) => tab.locator(`[data-testid="print-setting"][data-key="${key}"]`);
  const walls = setting("wall_loops").getByRole("textbox");

  // The peg's walls, and no other piece's.
  await tab.getByRole("button", { name: "Settings of peg" }).click();
  await expect(tab.getByRole("radiogroup", { name: "Settings of" }).getByRole("radio", { name: "One piece" })).toBeChecked();
  await expect(tab.getByRole("combobox", { name: "The piece set" })).toHaveValue("peg");
  await tab.getByRole("tab", { name: "Strength" }).click();
  const usual = await walls.inputValue();
  await walls.fill("6");
  await walls.press("Enter");
  await expect(setting("wall_loops")).toHaveAttribute("data-changed", "true");
  await expect(tab.getByRole("button", { name: "Settings of peg" })).toHaveAttribute("title", "1 setting of its own");
  await tab.getByRole("radiogroup", { name: "Settings of" }).getByRole("radio", { name: "Whole print" }).check();
  await expect(walls).toHaveValue(usual);
  await expect(tab.getByTestId("print-changed")).toHaveCount(0);

  // Show advanced settings on demand, and dependent support settings once support is enabled.
  await expect(setting("infill_direction")).toHaveCount(0);
  await tab.getByRole("button", { name: "Advanced" }).click();
  await expect(setting("infill_direction")).toBeVisible();
  await tab.getByRole("tab", { name: "Support" }).click();
  await expect(setting("support_type")).toHaveCount(0);
  await setting("enable_support").getByRole("switch").click();
  await expect(setting("support_type")).toBeVisible();

  // The print's one filament, in another of the slicer's for this printer, and hotter than its preset has it.
  const filament = tab.getByTestId("print-filament");
  await expect(filament).toHaveCount(1);
  await expect(filament).toContainText("Bambu PLA Basic");
  await filament.getByTitle(/^Filament 1: /).click();
  await page.getByRole("searchbox", { name: "Search the filaments" }).fill("bambu petg hf");
  await page.getByRole("button", { name: "Bambu PETG HF", exact: true }).click();
  await expect(filament).toContainText("Bambu PETG HF");
  await filament.getByRole("button", { name: "Settings of filament 1" }).click();
  const hot = setting("nozzle_temperature").getByRole("textbox");
  await expect(hot).not.toHaveValue("251");
  await hot.fill("251");
  await hot.press("Enter");
  await expect(setting("nozzle_temperature")).toHaveAttribute("data-changed", "true");

  // All of it what the server slices by: kept, and there after a reload.
  await page.reload();
  await printTab(page);
  await expect(filament).toContainText("Bambu PETG HF");
  await expect(tab.getByRole("button", { name: "Settings of peg" })).toHaveAttribute("title", "1 setting of its own");
  const { view } = (await (await page.request.get(`/api/session/${id}/document`)).json()) as { view: { printChoices: unknown } };
  expect(view.printChoices).toEqual({
    changed: { enable_support: "1" },
    pieces: { peg: { changed: { wall_loops: "6" } } },
    filaments: { [(await filament.getAttribute("data-key"))!]: { preset: expect.stringMatching(/^Bambu PETG HF @BBL A1/), changed: { nozzle_temperature: "251" } } },
  });
});

test("the Print tab's Steps are cards under Print, Assemble and Test — the plate and its pause in Print — asked of the agent until how-to-print.md is written", async ({ page }) => {
  const id = await seed(page, BOX, "print");
  await open(page, id);
  const panel = inspector(page);
  const tab = await printTab(page, "Steps");
  const top = async (l: ReturnType<typeof page.getByTestId>) => (await l.boundingBox())!.y;

  const print = page.getByRole("region", { name: "Print", exact: true });
  const plate = print.getByTestId("print-plate");
  await expect(plate).toHaveCount(1);
  await expect(plate).toContainText("1Print");
  await expect(plate).toContainText("lid");
  await expect(plate.getByRole("img", { name: "Plate 1" })).toBeVisible();
  // The magnet is sealed from 1.8 mm: the plate pauses before the layer that covers it, the box pictured as it is then.
  const pause = print.getByTestId("print-pause-card");
  await expect(pause.getByTestId("print-pause")).toHaveText("1 part goes into the box, then resume");
  await expect(pause).toContainText("Pause at 2 mm");
  await expect(pause.getByRole("img", { name: "The box at 2 mm" })).toBeVisible();
  await expect(print.getByTestId("print-group-done")).toHaveText("0/2");

  // No steps yet: the agent is asked for them, in the message box.
  await page.getByRole("button", { name: "Ask the agent for them" }).click();
  await expect(page.getByRole("textbox", { name: "Message to the model" })).toHaveValue("Write how-to-print.md for this part.");

  // Once written, the steps fall in the note's groups, numbered through them all.
  const put = await page.request.put(`/api/session/${id}/file?path=how-to-print.md`, { data: { text: STEPS, was: null } });
  expect((await put.json()).ok).toBe(true);
  await panel.getByRole("tab", { name: "Print" }).click();
  await expect(page.getByTestId("print-group").getByRole("heading")).toHaveText([/^Print/, /^Assemble/, /^Test/]);
  await expect(page.getByRole("button", { name: "Ask the agent for them" })).toHaveCount(0);
  // What is done before printing comes above the plate; the step that pictures the pause words its card.
  const steps = page.getByTestId("print-step");
  await expect(steps).toHaveCount(3);
  await expect(print.getByTestId("print-step")).toHaveText([/^1Mark the magnet/]);
  expect(await top(steps.first())).toBeLessThan(await top(plate));
  await expect(plate).toContainText("2Print");
  await expect(pause).toContainText("3Magnet in");
  await expect(pause.getByTestId("print-pause")).toHaveText("Pauses at 2 mm: 1 part goes into the box, then resume");
  await expect(print.getByTestId("print-group-done")).toHaveText("0/3");
  const assemble = page.getByRole("region", { name: "Assemble", exact: true });
  await expect(assemble.getByTestId("print-step")).toHaveText([/^4Close it/]);
  await expect(page.getByRole("region", { name: "Test", exact: true }).getByTestId("print-step")).toHaveText([/^5Shake it/]);
  const picture = assemble.getByRole("img", { name: "Step 4: Close it" });
  await expect.poll(() => picture.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth)).toBe(640);

  // Live: the passage for the setting the part has, the value the program echoes, and the setting itself to turn.
  await expect(pause).toContainText("At the pause, drop the magnet into its 1.2 mm pocket.");
  await expect(tab).not.toContainText("Glue");
  await expect(tab).not.toContainText("{pocket}");
  const setting = tab.getByRole("combobox", { name: "Magnets" });
  await expect(setting).toHaveValue("embedded");

  // Turned in the steps: one version, the program and the steps following it, and Undo takes it back. Glued, nothing pauses, and the step is a card of its own in Print.
  const history = panel.getByRole("tab", { name: /History/ });
  const versions = Number((await history.textContent())!.replace(/\D/g, ""));
  await setting.selectOption("glued");
  // Built, or the panel's own words for why not (under load an edit can fail to build, and is rolled back): said, not a passage that never changed.
  await expect.poll(async () => (await page.getByText(/^Not applied/).allInnerTexts())[0] ?? (await print.innerText()).includes("Glue the magnet into its 2.8 mm pocket from below.")).toBe(true);
  await expect(tab).not.toContainText("At the pause");
  expect(await program(page, id)).toContain('magnets = "glued"');
  await expect(history).toHaveText(`History${versions + 1}`);
  await expect(pause).toHaveCount(0);
  await expect(print.getByTestId("print-step")).toHaveText([/^1Mark the magnet/, /^3Magnet in/]);

  await page.getByRole("button", { name: "Undo" }).click();
  await expect(setting).toHaveValue("embedded");
  await expect(pause).toContainText("At the pause, drop the magnet into its 1.2 mm pocket.");
  expect(await program(page, id)).toContain('magnets = "embedded"');
});

test("Print in the app bar shows the Print tab, the inspector opened where it was closed", async ({ page }) => {
  const id = await seed(page, py(`show(${block(10)})`), "print");
  await open(page, id);
  const panel = inspector(page);
  await page.getByRole("button", { name: "Toggle the inspector" }).click();
  await expect(panel).toBeHidden();
  await page.getByRole("banner").getByRole("button", { name: "Print" }).click();
  await expect(panel.getByRole("tab", { name: "Print" })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByTestId("print")).toBeVisible();
});

test("a step ticked as done stays ticked when the page is opened again, until the person starts over, which Undo takes back, a group folded stays folded until opened, and /bom and /print open the tab's views, the last one shown again after a reload", async ({ page }) => {
  // Four page loads, where a test has one: 15 s alone, and past a test's 60 s in two whole runs of the suite beside other checks (load 55 and 71).
  test.slow();
  const id = await seed(page, BOX, "print-ticks");
  const put = await page.request.put(`/api/session/${id}/file?path=how-to-print.md`, { data: { text: STEPS, was: null } });
  expect((await put.json()).ok).toBe(true);
  await open(page, id);
  const panel = inspector(page);
  await printTab(page, "Steps");
  await expect(page.getByTestId("print-pause-card")).toContainText("Magnet in");
  const done = (name: string) => page.getByRole("checkbox", { name: `Done: ${name}` });
  const count = (group: string) => page.getByRole("region", { name: group, exact: true }).getByTestId("print-group-done");
  await done("Magnet in").check();
  await done("Close it").check();
  await expect(count("Print")).toHaveText("1/3");
  await expect(count("Assemble")).toHaveText("1/1");
  await expect(page.getByTestId("print-progress")).toContainText("2 of 5 steps done");

  await page.reload();
  await panel.getByRole("tab", { name: "Print" }).click();
  await expect(done("Magnet in")).toBeChecked();
  await expect(done("Close it")).toBeChecked();
  await expect(done("Print")).not.toBeChecked();

  const posted = () => page.waitForResponse((r) => new URL(r.url()).pathname === `/api/session/${id}/print` && r.request().method() === "POST");
  const cleared = posted();
  await page.getByRole("button", { name: "Start over" }).click();
  await expect(done("Close it")).not.toBeChecked();
  await cleared;
  // One tap unticks them all, so Undo ticks them all again at once, kept as before: a reload as soon as its request
  // has landed keeps every one. A request after its first is held here until the page has gone.
  let posts = 0;
  await page.route(`**/api/session/${id}/print`, async (route) => {
    if (route.request().method() !== "POST" || posts++ === 0) return route.continue();
  });
  const restored = posted();
  await page.getByRole("status").filter({ hasText: "Started over: 2 steps unticked." }).getByRole("button", { name: "Undo" }).click();
  await expect(done("Close it")).toBeChecked();
  await expect(done("Magnet in")).toBeChecked();
  await restored;
  await page.reload();
  await page.unrouteAll({ behavior: "ignoreErrors" });
  await panel.getByRole("tab", { name: "Print" }).click();
  await expect(done("Close it")).toBeChecked();
  await expect(done("Magnet in")).toBeChecked();
  await page.getByRole("button", { name: "Start over" }).click();
  await expect(done("Close it")).not.toBeChecked();
  await page.reload();
  await panel.getByRole("tab", { name: "Print" }).click();
  await expect(page.getByTestId("print-step").last()).toContainText("Shake it");
  await expect(done("Close it")).not.toBeChecked();
  await expect(done("Magnet in")).not.toBeChecked();
  await expect(count("Print")).toHaveText("0/3");

  // Print folds under its title, its count still beside it, the rest open below.
  const title = page.getByRole("region", { name: "Print", exact: true }).getByRole("heading");
  await done("Magnet in").check();
  await title.click();
  await expect(page.getByTestId("print-plate")).toHaveCount(0);
  await expect(count("Print")).toHaveText("1/3");
  await expect(page.getByTestId("print-step")).toHaveText([/^4Close it/, /^5Shake it/]);
  // Folded in this browser, across another tab and a reload, until opened.
  await page.reload();
  await panel.getByRole("tab", { name: "Files" }).click();
  await panel.getByRole("tab", { name: "Print" }).click();
  await expect(count("Print")).toHaveText("1/3");
  await expect(page.getByTestId("print-plate")).toHaveCount(0);
  await title.click();
  await expect(page.getByTestId("print-plate")).toHaveCount(1);

  // A command opens the tab on its view from any other, and the view last shown is the one it opens on.
  const box = page.getByRole("textbox", { name: "Message to the model" });
  for (const [command, shown] of [["/print", "print-slice"], ["/bom", "bom"]] as const) {
    await panel.getByRole("tab", { name: "Files" }).click();
    await box.fill(command);
    await box.press("Enter");
    await expect(page.getByTestId(shown)).toBeVisible();
  }
  await page.reload();
  await panel.getByRole("tab", { name: "Print" }).click();
  await expect(page.getByTestId("bom-printed")).toHaveCount(2);
});

test("a step ticked while the document as it was before the tick is still reaching the page stays ticked", async ({ page }) => {
  const id = await seed(page, BOX, "print-tick-held");
  const put = await page.request.put(`/api/session/${id}/file?path=how-to-print.md`, { data: { text: STEPS, was: null } });
  expect((await put.json()).ok).toBe(true);
  await open(page, id);
  await printTab(page, "Steps");
  const done = (name: string) => page.getByRole("checkbox", { name: `Done: ${name}` });
  await expect(done("Close it")).toBeVisible();

  // The page's reads of the document, each answered by the server at once and handed on by what it says: one with
  // the first tick alone when the test lets it, one with both once the test is done looking.
  let between!: () => void;
  const fetchedBetween = new Promise<void>((r) => (between = r));
  let letBetween!: () => void;
  const betweenGoes = new Promise<void>((r) => (letBetween = r));
  let letAfter!: () => void;
  const afterGoes = new Promise<void>((r) => (letAfter = r));
  await page.route(new RegExp(`/api/session/${id}/document\\?have=`), async (route) => {
    const response = await route.fetch();
    const ticked = ((await response.json()) as { view: { ticked?: string[] } }).view.ticked ?? [];
    if (ticked.length === 1) between();
    await (ticked.length === 1 ? betweenGoes : ticked.length === 2 ? afterGoes : undefined);
    await route.fulfill({ response });
  });

  await done("Magnet in").check();
  await fetchedBetween;
  const saved = page.waitForResponse((r) => new URL(r.url()).pathname === `/api/session/${id}/print` && r.request().method() === "POST");
  await done("Close it").check();
  await saved;
  // The document with the first tick and not the second reaches the page after the second was saved: the second stays.
  const reached = page.waitForResponse((r) => r.url().includes(`/api/session/${id}/document?have=`));
  letBetween();
  await reached;
  await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 50)))));
  expect(await done("Close it").isChecked()).toBe(true);
  letAfter();
  await expect(done("Close it")).toBeChecked();
  await expect(done("Magnet in")).toBeChecked();
  // A read the page starts after these is still in the route when the test ends, whose fetch then throws outside any test.
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

/**
 * The printer's line in the Print tab, kept as long as the server says its
 * answer holds (`until`): a printer that did not answer is asked again in
 * seconds, as it may just be switching on, not a minute later. Opened again
 * within that, the tab reads nothing; after it, it asks again.
 */
test("the printer's line is asked again once the server's answer no longer holds", async ({ page }) => {
  const id = await seed(page, cube(10), "print-printer-held");
  let reads = 0;
  await page.route("**/api/printer", (route) => {
    reads++;
    return route.fulfill({ json: { ok: true, loaded: { unavailable: "The printer did not answer on the network: it may be off, or on another network than this machine." }, until: Date.now() + 60_000 } });
  });
  await page.clock.install();
  await open(page, id);
  const panel = inspector(page);
  const show = async () => {
    const tab = await printTab(page);
    await tab.getByRole("button", { name: "Loaded in the printer" }).click();
    await expect(tab.getByTestId("printer-unavailable")).toHaveText(/^The printer did not answer/);
    await panel.getByRole("tab", { name: "Parameters" }).click();
    await expect(tab).toHaveCount(0);
  };
  await show();
  // Advance past any short fallback staleTime (and past half of `until`) while still within `until`.
  await page.clock.fastForward(35_000);
  await show();
  expect(reads).toBe(1);
  await page.clock.fastForward(30_000);
  await show();
  await expect.poll(() => reads).toBe(2);
});

/**
 * While the Print tab's Slice view is open the stage shows the print in the
 * part's place (PrintStage.tsx): the plates as they go to the slicer, or,
 * once sliced, the plate's layers (Preview.tsx): the toolpaths up to the
 * layer its slider stands at, in the colors of their features with a legend
 * of them, the slider saying the layer and how high it reaches. The part is
 * one click away with its own tools, and back with any other tab.
 */
test("the stage shows the plate, then its layers once sliced, with a slider and a legend, and the part with its tools again when asked or with another tab", async ({ page }) => {
  const id = await seed(page, py(`plate = ${block(30, 20, 3)}\nplate.color = Color("#4a6984")\nshow(plate)`), "print-layers");
  await open(page, id);
  const { toolbar } = viewportTools(page);
  const onStage = () => page.evaluate(() => (window as any).__viewport.onStage !== null);
  await expect(toolbar).toBeVisible();
  const tab = await printTab(page);
  const stage = (shows: "Prepare" | "Preview" | "Model") => page.getByTestId("print-stage").getByRole("radio", { name: shows });
  const slider = page.getByTestId("print-layers-slider");
  const said = page.getByTestId("print-layers-said");
  // Not sliced yet: the plate as it goes to the slicer, in the part's place.
  await expect(stage("Prepare")).toBeChecked();
  await expect.poll(onStage).toBe(true);
  await expect(toolbar).toBeHidden();
  await expect(slider).toHaveCount(0);

  await tab.getByRole("button", { name: "Slice", exact: true }).click();
  // 3 mm in the standard process's 0.2 mm layers, the last shown.
  await expect(stage("Preview")).toBeChecked();
  await expect(slider).toHaveAttribute("aria-valuemax", "15");
  await expect(said).toHaveText(/Layer 15 \/ 15\s*3 mm/);
  const legend = page.getByTestId("print-layers-legend");
  await expect(legend).toContainText("Outer wall");
  await expect(legend).toContainText("Top surface");

  await slider.focus();
  await page.keyboard.press("ArrowDown");
  await expect(said).toHaveText(/Layer 14 \/ 15\s*2\.8 mm/);
  await page.keyboard.press("Home");
  await expect(said).toHaveText(/Layer 1 \/ 15\s*0\.2 mm/);
  await expect(slider).toHaveAttribute("aria-valuenow", "1");
  // Colored by filament instead, the legend says the filaments.
  await page.getByRole("radio", { name: "Filament" }).click();
  await expect(legend).toHaveText("Filament 1");

  await stage("Model").click();
  await expect(slider).toHaveCount(0);
  expect(await onStage()).toBe(false);
  await expect(toolbar).toBeVisible();
  await stage("Preview").click();
  await expect(slider).toBeVisible();

  await inspector(page).getByRole("tab", { name: "Parameters" }).click();
  await expect(slider).toHaveCount(0);
  expect(await onStage()).toBe(false);
  await expect(toolbar).toBeVisible();
  await printTab(page);
  await expect(slider).toBeVisible();
});

/**
 * A slice shorter than the part says so among the checks, with both
 * heights and why: a post on a base with a 0.3 mm fin on top, which the
 * slicer leaves out (short.ts). The status bar counts it once sliced, and
 * its report says what is left out, so neither says "Checks passed" while
 * the tab says the fin is left out.
 */
test("a slice shorter than the part says how much shorter, and why, among the Print tab's checks and in the status bar", async ({ page }) => {
  const id = await seed(page, py("show(Pos(0, 0, 3) * Cylinder(20, 6) + Pos(0, 0, 23) * Cylinder(4, 34) + Pos(0, 0, 43) * Box(6, 0.3, 6))"), "print-short");
  await open(page, id);
  const model = page.getByRole("main", { name: "Model" });
  await expect(model.getByText(/^Checks passed/)).toBeVisible();
  const tab = await printTab(page);
  await tab.getByRole("button", { name: "Slice", exact: true }).click();
  await expect(page.getByTestId("print-layers-said")).toHaveText(/Layer 200 \/ 200\s*40 mm/);
  await tab.getByTestId("print-checks").click();
  await expect(tab.getByTestId("print-check").filter({ hasText: "The slice is" })).toHaveText("The slice is 40 mm tall, the part 46 mm: a 0.3 mm wall is too thin to print and is left out");
  await model.getByText("1 thing to look at", { exact: true }).click();
  await expect(page.getByRole("listitem").filter({ hasText: "A 0.3 mm wall is too thin to print and is left out of the print" })).toContainText("The slice is 40 mm tall, the part 46 mm, as sliced to print.");
});

test("two filaments of one material are told apart by their colors, each with its grams once sliced", async ({ page }) => {
  const opened = await page.request.post("/api/examples", { data: { id: "two-color-coaster" } });
  const { id } = (await opened.json()) as { id: string };
  await open(page, id);
  const tab = await printTab(page);
  const filament = tab.getByTestId("print-filament");
  await expect(filament).toHaveCount(2);
  for (const [i, color] of ["blue", "yellow"].entries()) {
    await expect(filament.nth(i)).toContainText("Bambu PLA Basic");
    await expect(filament.nth(i)).toContainText(color);
  }
  await tab.getByRole("button", { name: "Slice", exact: true }).click();
  await expect(tab.getByTestId("print-filament-grams")).toHaveText([/^[\d.]+ g$/, /^[\d.]+ g$/]);
});

test("a part too big for the plate is no longer \"Checks passed\" in the status bar once sliced, as the Print tab's checks say", async ({ page }) => {
  const id = await seed(page, py(`show(${block(300, 60, 10)})`), "print-refused");
  await open(page, id);
  const model = page.getByRole("main", { name: "Model" });
  await expect(model.getByText(/^Checks passed/)).toBeVisible();
  const tab = await printTab(page);
  // Said with its size from the plates, before it is sliced, and once: what the slicer refuses of it is that.
  await expect(tab.getByTestId("print-checks")).toContainText("larger than");
  await tab.getByRole("button", { name: "Slice", exact: true }).click();
  await expect(tab.getByTestId("print-plate-said")).toHaveText("The slicer refuses it");
  await tab.getByTestId("print-checks").click();
  await expect(tab.getByTestId("print-check").filter({ hasText: "larger than" })).toHaveText(/300 × 60 × 10 mm, is larger than the Bambu Lab A1 0\.4 nozzle prints \(256 × 256 × 256 mm\)/);
  await expect(tab.getByTestId("print-check").filter({ hasText: "The slicer refuses it" })).toHaveCount(0);
  await model.getByText("1 thing to look at", { exact: true }).click();
  await expect(page.getByRole("listitem").filter({ hasText: "The slicer refuses to print it" })).toContainText("larger than");
});

test("a star is asked for once, at the first plate ready to print and not at one the slicer refuses", async ({ page }) => {
  // The desktop app's door, which keeps that it was asked for (src/routes/api/mcp-door.ts).
  const setup = { asked: true, agent: true, tools: false, starAsked: undefined as true | undefined };
  await page.route("**/api/mcp-door", (route) => {
    const asked = route.request().method() === "POST" ? (route.request().postDataJSON() as { starAsked?: true }) : {};
    if (asked.starAsked) setup.starAsked = true;
    return route.fulfill({ json: { outside: false, setup, door: { address: "http://127.0.0.1/api/mcp", tools: [] } } });
  });
  // Each a size no other test slices: a plate sliced before comes back sliced, with no Slice to click.
  const slice = async (size: [number, number, number], kind: string) => {
    await open(page, await seed(page, py(`show(${block(...size)})`), kind));
    const tab = await printTab(page);
    await tab.getByRole("button", { name: "Slice", exact: true }).click();
    return tab;
  };
  const ask = page.getByTestId("star-ask");
  const refused = await slice([310, 50, 10], "star-refused");
  await expect(refused.getByTestId("print-plate-said")).toHaveText("The slicer refuses it");
  await expect(ask).toHaveCount(0);

  await slice([21, 22, 9], "star-ready");
  const link = ask.getByRole("link", { name: "Star on GitHub" });
  await expect(link).toHaveAttribute("href", /^https:\/\/github\.com\//);
  await expect(link).toHaveAttribute("target", "_blank");
  await ask.getByRole("button", { name: "No thanks" }).click();
  await expect(ask).toHaveCount(0);

  const next = await slice([23, 22, 9], "star-next");
  await expect(next.getByTestId("print-time")).toBeVisible();
  await expect(ask).toHaveCount(0);
});

test("a stand tall on a narrow base is warned of before it is sliced, with its numbers, among the checks and in the status bar, and a brim added there answers it", async ({ page }) => {
  const id = await seed(page, py(`show(${block(12, 12, 140)})`), "print-tipping");
  await open(page, id);
  const tab = await printTab(page);
  const said = /may tip over as it prints: its base is 12 mm wide and it is 140 mm tall — add a brim or widen the base/;
  const checks = tab.getByTestId("print-checks");
  await expect(checks).toHaveText(said);
  await checks.click();
  const tips = tab.getByTestId("print-check").filter({ hasText: "tip over" });
  await expect(tips).toHaveText(said);
  await expect(tab.getByTestId("print-plate-said")).toHaveText("Not sliced yet");
  // The status bar lists it too, once the plates are made.
  await page.getByRole("main", { name: "Model" }).getByText("1 thing to look at", { exact: true }).click();
  await expect(page.getByRole("listitem").filter({ hasText: "may tip over as it prints" })).toContainText("Its base is 12 mm wide and it is 140 mm tall — add a brim or widen the base.");
  await page.keyboard.press("Escape");

  // Answered from the check itself: the brim is one of the print's settings now, to be put back there.
  await tips.getByRole("button", { name: "Add a brim" }).click();
  await expect(tips).toHaveCount(0);
  await expect(checks).not.toContainText("tip over");
  await expect(tab.getByTestId("print-changed")).toHaveText("1 changed");
});

test("a count in the Print group that names no piece is said under the parts to print, with the piece there is and its own", async ({ page }) => {
  // A one-piece part is named after its document, "part" while it has no title: a count of the name it had before counts nothing.
  const id = await seed(page, py(`show(${block(20, 20, 10)})`, "# [Print]\ncount_stand = 2"), "print-uncounted");
  await open(page, id);
  await printTab(page, "Parts");
  await expect(page.getByTestId("bom-uncounted")).toHaveText("count_stand = 2 counts no piece, so nothing follows it: the piece is part, counted by count_part.");
  await printTab(page, "Slice");
  await expect(page.getByRole("spinbutton", { name: "How many part" })).toHaveValue("1");
});

test("a piece's count on the Print tab prints that many, split over plates where one does not hold them, 0 leaving it off, a version each that Undo takes back", async ({ page }) => {
  const id = await seed(page, TILE_AND_PEG, "print-count");
  await open(page, id);
  const tab = await printTab(page);
  const cards = tab.getByTestId("print-plate-card");
  const tiles = tab.getByRole("spinbutton", { name: "How many tile" });
  const pegs = tab.getByRole("spinbutton", { name: "How many peg" });
  await expect(tiles).toHaveValue("1");
  await expect(cards).toHaveCount(0);
  const history = inspector(page).getByRole("tab", { name: /History/ });
  const versions = Number((await history.textContent())!.replace(/\D/g, ""));

  // Six 100 mm tiles: four to the A1's 256 mm plate, the other two and the peg on a second.
  await tiles.fill("6");
  await tiles.press("Enter");
  await expect(cards).toHaveCount(2);
  await expect(cards.nth(0)).toHaveAttribute("title", "tile, tile 2, tile 3, tile 4");
  await expect(cards.nth(1)).toHaveAttribute("title", "tile 5, tile 6, peg");
  expect(await program(page, id)).toContain("count_tile = 6  # [0:1:100] tile: how many to print");
  await expect(history).toHaveText(`History${versions + 1}`);
  await expect(tiles).toHaveValue("6");

  // None of the peg: it stays listed, to be counted back, and no plate has it.
  await cards.nth(1).click();
  await pegs.fill("0");
  await pegs.press("Enter");
  await expect(tab.getByTestId("print-left-off")).toHaveText(/^peg left off/);
  await expect(cards.nth(1)).toHaveAttribute("title", "tile 5, tile 6");
  await expect(history).toHaveText(`History${versions + 2}`);

  await page.getByRole("button", { name: "Undo" }).click();
  await expect(tab.getByTestId("print-left-off")).toHaveCount(0);
  await expect(pegs).toHaveValue("1");
  await expect(cards.nth(1)).toHaveAttribute("title", "tile 5, tile 6, peg");
});

test("a size marked not sure is said above the plates and in the status bar until the print is answered It fits", async ({ page }) => {
  const id = await seed(page, cube(10), "print-fit");
  await measuredNotSure(page, id);
  await open(page, id);
  await printTab(page, "Steps");
  await expect(page.getByTestId("print-untested")).toHaveText("Fit not tested: Across the rim: marked not sure on the measuring sheet. Print it, then say below whether it fit.");
  await page.getByRole("region", { name: "Build status" }).getByText(/Checks passed|things? to look at/).click();
  await expect(page.getByRole("dialog").getByText("Fit not tested: Across the rim")).toBeVisible();
  await page.keyboard.press("Escape");

  const card = page.getByTestId("print-fit");
  await expect(card).toContainText("It fits confirms Across the rim.");
  await card.getByRole("button", { name: "It fits" }).click();
  await expect(page.getByTestId("print-untested")).toHaveCount(0);
  await expect(card).toContainText(/Last answered for version \d+: it fits\./);
  expect(JSON.parse((await (await page.request.get(`/api/session/${id}/file?path=measurements.json`)).text())).fits).toEqual([{ answer: "fits", at: expect.any(String), version: expect.any(Number), sizes: [{ step: "rim-depth", sheet: 1 }] }]);
});

test("Slice says Slice again once the slicer ran on the plate and stopped short", async ({ page }) => {
  const id = await seed(page, cube(12), "print-slice-again");
  await page.route(`**/api/session/${id}/print/slices`, async (route) => {
    const answer = (await (await route.fetch()).json()) as { slicing: object };
    await route.fulfill({ json: { ...answer, slicing: { ...answer.slicing, plates: [{ stopped: "OrcaSlicer ran past 180 s" }] } } });
  });
  await open(page, id);
  const tab = await printTab(page);
  await expect(tab.getByRole("button", { name: "Slice again", exact: true })).toBeEnabled();
  await expect(tab.getByTestId("print-checks")).toContainText("The slicer did not finish: OrcaSlicer ran past 180 s");
});

test("a test print the agent names shows on the Print tab with its time and 3MF, Did it fit? closing it, until it is cleared", async ({ page }) => {
  const id = await seed(page, py(`show(${block(60, 40, 12)})`), "print-test");
  const call = await mcp(page);
  await call("open_document", { id });
  const named = await call("test_print", { box: { min: [-1, -1, -1], max: [15, 41, 4] } });
  expect(named.result.content[0].text).toMatch(/^test print: x -1 to 15, y -1 to 41, z -1 to 4 mm of the part/);
  await open(page, id);
  await printTab(page, "Steps");
  const test = page.getByTestId("print-test");
  await expect(test).toContainText("Part, cut to x -1 to 15, y -1 to 41, z -1 to 4 mm as laid out to print.");
  await expect(test.getByTestId("print-test-time")).toHaveText(/^\d+ min · [\d.]+ g$/);
  await expect(test.getByRole("link", { name: "Save test 3MF" })).toHaveAttribute("href", `/api/session/${id}/print/test/file`);
  const file = await page.request.get(`/api/session/${id}/print/test/file`);
  expect([file.status(), file.headers()["content-disposition"]]).toEqual([200, expect.stringMatching(/test\.3mf$/)]);
  await expect(page.getByTestId("print-fit")).toContainText("Once the test print is printed.");
  await test.getByRole("button", { name: "Clear" }).click();
  await expect(test).toHaveCount(0);
  await expect(page.getByTestId("print-fit")).toHaveCount(0);
});

test("a print sliced to over an hour offers a test of its fit first where the part has a fit, and neither one under an hour nor one with nothing to fit does", async ({ page }) => {
  /** The steps of `id` once it is sliced on the plates' view, where its time is said. */
  const sliced = async (id: string, time: RegExp | string) => {
    await open(page, id);
    const tab = await printTab(page, "Slice");
    await tab.getByRole("button", { name: "Slice", exact: true }).click();
    await expect(tab.getByTestId("print-time")).toHaveText(time);
    await printTab(page, "Steps");
    await expect(page.getByTestId("print-plate")).toBeVisible();
  };
  await sliced(await seed(page, py(`gap = 0.2\nshow(${block("10 + fit(gap)", 12, 12)})`), "print-test-short"), /^\d+ min$/);
  await expect(page.getByTestId("print-test-offer")).toHaveCount(0);

  /** The same with each slice said to be three hours long: what the slicer says of a large part. */
  const slicedLong = async (id: string) => {
    await page.route(new RegExp(`/api/session/${id}/print/slices?$`), async (route) => {
      const answer = (await (await route.fetch()).json()) as { slicing?: { plates?: Array<{ sliced?: { seconds: number } } | null> } };
      for (const plate of answer.slicing?.plates ?? []) if (plate?.sliced) plate.sliced.seconds = 3 * 3600;
      await route.fulfill({ json: answer });
    });
    await sliced(id, "3 h");
  };
  // Nothing on it fits anything: a long print is offered no test of a fit.
  await slicedLong(await seed(page, cube(14), "print-test-plain"));
  await expect(page.getByTestId("print-test-offer")).toHaveCount(0);

  // A gap kept with fit(): it is.
  await slicedLong(await seed(page, py(`gap = 0.2\nshow(${block("12 + fit(gap)", 14, 14)})`), "print-test-long"));
  const offer = page.getByTestId("print-test-offer");
  await expect(offer).toContainText("Print a short test of this fit firstThis print takes 3 h.");
  await expect(offer.getByRole("button", { name: /Ask for a test print|Copy a request for your agent/ })).toBeVisible();
});
