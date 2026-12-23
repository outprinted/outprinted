import { expect } from "@playwright/test";
import { cube } from "../src/cad/build123d/programs.testing";
import { acquireOwnLock, open, printTab, seed, test } from "./page";

/**
 * The person's printer, one for this computer and kept by its server
 * (src/cad/print/chosen.ts): on the `own` server, whose documents are a
 * folder of their own for each run, so no pick reaches the specs beside it,
 * and serial, as each test picks where the one before left it. The Print
 * tab asks which printer they have until they pick, the plates laid out
 * for the default printer until then (src/cad/print/chosen.ts); picked, every part is
 * laid out for theirs, and the tab asks no more.
 */

test.describe.configure({ mode: "serial" });

let unlock: (() => void) | undefined;
test.beforeAll(async () => {
  unlock = await acquireOwnLock();
});
test.afterAll(() => {
  unlock?.();
  unlock = undefined;
});

test("the Print tab asks which printer you have until you pick one, lays the part out for it, and does not ask again", async ({ page }) => {
  const id = await seed(page, cube(20), "printer");
  await open(page, id);
  const tab = await printTab(page);
  const printer = tab.getByTestId("print-printer");
  await expect(tab.getByTestId("print-printer-ask")).toContainText("Which printer do you have?");
  await expect(printer).toHaveText("Bambu Lab A1");
  await expect(tab.getByText("256 × 256 × 256 mm, 0.4 mm nozzle, assumed until you pick yours", { exact: true })).toBeVisible();

  await tab.getByRole("combobox", { name: "Your printer" }).selectOption("Bambu Lab P1S 0.4 nozzle");
  await expect(tab.getByTestId("print-printer-ask")).toHaveCount(0);
  await expect(printer).toHaveText("Bambu Lab P1S");
  await expect(tab.getByText("256 × 256 × 250 mm, 0.4 mm nozzle", { exact: true })).toBeVisible();

  // Another document, after a reload: the same printer, and no question.
  await open(page, await seed(page, cube(10), "printer"));
  await printTab(page);
  await expect(printer).toHaveText("Bambu Lab P1S");
  await expect(tab.getByTestId("print-printer-ask")).toHaveCount(0);

  // Changed on the tab: laid out for the A1 mini's bed.
  await tab.getByRole("button", { name: "Change" }).click();
  await tab.getByRole("combobox", { name: "Your printer" }).selectOption("Bambu Lab A1 mini 0.4 nozzle");
  await expect(printer).toHaveText("Bambu Lab A1 mini");
  await expect(tab.getByText("180 × 180 × 180 mm, 0.4 mm nozzle", { exact: true })).toBeVisible();
  await expect(tab.getByRole("combobox", { name: "Your printer" })).toHaveCount(0);
});

test("another printer is given by its bed: the part is laid out on it and not sliced, and a piece larger than the bed is said with its size", async ({ page }) => {
  const id = await seed(page, cube(200), "printer-own");
  await open(page, id);
  const tab = await printTab(page);
  await tab.getByRole("button", { name: "Change" }).click();
  await tab.getByRole("combobox", { name: "Your printer" }).selectOption("Another printer");
  const use = tab.getByRole("button", { name: "Use this bed" });
  await expect(use).toBeDisabled();
  for (const side of ["Width", "Depth", "Height"]) await tab.getByRole("spinbutton", { name: side }).fill("180");
  await use.click();

  await expect(tab.getByTestId("print-printer")).toHaveText("Another printer");
  await expect(tab.getByText("180 × 180 × 180 mm", { exact: true })).toBeVisible();
  await expect(tab.getByText(/^Laid out for its bed, and not sliced: the slicer here has no profile of it\./)).toBeVisible();
  await tab.getByTestId("print-checks").click();
  await expect(tab.getByTestId("print-check").first()).toHaveText("Part, 200 × 200 × 200 mm, is larger than your printer prints (180 × 180 × 180 mm), so no plate holds it — split it, or turn it to fit");
  // Nothing of the slicer's: no settings, no layers to show, and its plates to save for the printer's own.
  await expect(tab.getByRole("button", { name: "Slice", exact: true })).toHaveCount(0);
  await expect(tab.getByTestId("print-process")).toHaveCount(0);
  await expect(page.getByTestId("print-stage").getByRole("radio")).toHaveText(["Prepare", "Model"]);
  await expect(tab.getByTestId("print-save")).toHaveText("Save 3MF");

  // A part within the bed fits it; the bed is kept, as typed, to change again.
  await open(page, await seed(page, cube(100), "printer-own"));
  await printTab(page);
  await expect(tab.getByTestId("print-checks")).toHaveText("Nothing to look at before it prints");
  await tab.getByTestId("print-checks").click();
  await expect(tab.getByTestId("print-check").first()).toHaveText("Fits the bed");
  await tab.getByRole("button", { name: "Change" }).click();
  await expect(tab.getByRole("spinbutton", { name: "Depth" })).toHaveValue("180");
});

test("a printer of another make is sliced for with its own profile, and its project opens in OrcaSlicer, not Bambu Studio", async ({ page }) => {
  const id = await seed(page, cube(20), "printer-prusa");
  await open(page, id);
  const tab = await printTab(page);
  await tab.getByRole("button", { name: "Change" }).click();
  await tab.getByRole("combobox", { name: "Your printer" }).selectOption("Prusa MK4S 0.4 nozzle");
  await expect(tab.getByTestId("print-printer")).toHaveText("Prusa MK4S");
  await expect(tab.getByText("250 × 210 × 220 mm, 0.4 mm nozzle", { exact: true })).toBeVisible();
  // Sliced with Prusa's own profile: its filament, its process, the time, and G-code to save where a Bambu printer is sent its print.
  await expect(tab.getByTestId("print-filament")).toContainText("Prusa Generic PLA");
  await expect(tab.getByRole("combobox", { name: "Process preset" })).toHaveValue(/^0\.20mm SPEED/);
  await tab.getByRole("button", { name: "Slice", exact: true }).click();
  await expect(tab.getByTestId("print-time")).toHaveText(/\d+ (h|min)/);
  await expect(tab.getByTestId("print-filament-grams")).toHaveText(/^[\d.]+ g$/);
  await expect(tab.getByTestId("print-send-toggle")).toHaveCount(0);
  await expect(tab.getByTestId("print-save")).toHaveText("Save G-code");
  expect((await page.request.get((await tab.getByTestId("print-save").getAttribute("href"))!)).status()).toBe(200);
  await tab.getByRole("button", { name: "More ways to print" }).click();
  const ways = page.getByRole("dialog", { name: "More ways to print" });
  await expect(ways.getByRole("link", { name: /^Open in OrcaSlicer/ })).toBeVisible();
  await expect(ways.getByRole("link", { name: /^Open in Bambu Studio/ })).toHaveCount(0);
  await page.keyboard.press("Escape");

  await page.getByTitle("Download this part for a slicer or a CAD tool, or its project's files").click();
  const menu = page.getByRole("dialog", { name: "Export" });
  await expect(menu.getByRole("link", { name: /^Open in Bambu Studio/ })).toHaveCount(0);
  const link = (await menu.getByRole("link", { name: /^Open in OrcaSlicer/ }).getAttribute("href"))!;
  // Read as OrcaSlicer reads it: the address after file=, decoded once, the file named by its download.
  expect(link).toMatch(/^orcaslicer:\/\/open\?file=https?%3A/);
  const file = await page.request.get(decodeURIComponent(link.slice("orcaslicer://open?file=".length)));
  expect(file.status()).toBe(200);
  expect(file.headers()["content-disposition"]).toMatch(/filename=".* v1 bambu\.3mf"/);
});
