import { expect } from "@playwright/test";
import { block, py } from "../src/cad/build123d/programs.testing";
import { newId, open, printTab, seed, test } from "./page";

/**
 * The inventory through the real pages: lines added on its own page and kept
 * there, then a part whose program declares them, whose BOM starts what the
 * person has exactly enough of under Have and what they have too little of to buy,
 * each with how many they have. The scratch inventory is shared by every
 * spec of the run, so this one's names carry a tag of their own.
 */
test("what the person has is kept on the Inventory page, a line removed comes back with Undo, and the BOM starts it under Have unless there is too little of it", async ({ page }) => {
  const tag = newId("stock");
  const magnet = `Disc magnet 5 × 3 mm ${tag}`;
  const nut = `Hex nut M3 ${tag}`;
  await page.goto("/inventory");
  const form = page.getByRole("form", { name: "Add to the inventory" });
  const add = async (kind: string, name: string, amount: string) => {
    await form.getByLabel("Kind").fill(kind);
    await form.getByLabel("Name").fill(name);
    await form.getByLabel("How many").fill(amount);
    await form.getByRole("button", { name: "Add" }).click();
    await expect(form.getByLabel("Name")).toHaveValue("");
  };
  await add("Magnets", magnet, "2");
  await add("Nuts", nut, "1");
  // An amount that is not one is not added.
  await form.getByLabel("Name").fill(`Spring ${tag}`);
  await form.getByLabel("How many").fill("lots");
  await expect(form.getByRole("button", { name: "Add" })).toBeDisabled();

  // Kept: a reload finds both, under their kinds, as they were typed.
  await page.reload();
  await expect(page.getByRole("region", { name: "Magnets" }).getByLabel(`How many ${magnet}`)).toHaveValue("2");
  await expect(page.getByRole("region", { name: "Nuts" }).getByLabel(`How many ${nut}`)).toHaveValue("1");

  // Declared as the program spells them, two of each.
  const id = await seed(
    page,
    py(`plate = ${block(40, 20, 6)}
for x in (8.0, 32.0):
    echo(bom="disc magnet 5x3 mm ${tag}")
    echo(bom="Hex nut M3 ${tag}")
    plate = plate - Pos(x, 10, 4.6) * Cylinder(2.6, 3.2)
show(plate)`),
  );
  await open(page, id);
  await printTab(page, "Parts");
  const list = (where: string) => page.getByTestId(`bom-${where}`).getByTestId("bom-part");
  await expect(list("have")).toHaveText([/disc magnet 5x3 mm .*You have 2\s*×2/]);
  await expect(list("buy")).toHaveText([/Hex nut M3 .*You have 1\s*×2/]);

  // Removed on its page in one tap, Undo brings it back as it was, kept.
  await page.goto("/inventory");
  await page.getByRole("button", { name: `Remove ${nut}` }).click();
  await expect(page.getByLabel(`How many ${nut}`)).toHaveCount(0);
  await page.getByRole("status").filter({ hasText: `Removed "${nut}".` }).getByRole("button", { name: "Undo" }).click();
  await expect(page.getByLabel(`How many ${nut}`)).toHaveValue("1");
  await page.reload();
  await expect(page.getByRole("region", { name: "Nuts" }).getByLabel(`How many ${nut}`)).toHaveValue("1");
  // Removed and left, it is gone after a reload.
  await page.getByRole("button", { name: `Remove ${nut}` }).click();
  await expect(page.getByLabel(`How many ${nut}`)).toHaveCount(0);
  await page.reload();
  await expect(page.getByLabel(`How many ${magnet}`)).toHaveValue("2");
  await expect(page.getByLabel(`How many ${nut}`)).toHaveCount(0);
});

/**
 * What the page says of the BOM is the BOM's page half's, there as the page
 * opens: the inventory is not read here, as a server that has not answered
 * yet has not, and the page says it all the same.
 */
test("the Inventory page says the BOM lists a part by its name there from the moment it opens, before the inventory is read", async ({ page }) => {
  await page.route("**/api/inventory", (route) => route.abort());
  await page.goto("/inventory");
  await expect(page.getByRole("alert")).toContainText("The inventory could not be read");
  await expect(page.getByText("What you have on hand, for every part.")).toHaveText("What you have on hand, for every part. The agent reads it before it sizes a part around something bought or picks a material, and the BOM lists a part named as it is here under Have.");
});

/**
 * What is typed stays while a save is on its way: a line's amount typed as
 * its new name saves, and the next line's name typed as the last one adds.
 * Each save is held until the test lets it go, as on a slow connection.
 */
test("what is typed on the Inventory page stays while a save or an add is on its way", async ({ page }) => {
  const tag = newId("typing");
  const spring = `Spring 6 × 20 mm ${tag}`;
  const nut = `Hex nut M5 ${tag}`;
  await page.goto("/inventory");
  const form = page.getByRole("form", { name: "Add to the inventory" });
  await form.getByLabel("Kind").fill("Springs");
  await form.getByLabel("Name").fill(spring);
  await form.getByLabel("How many").fill("4");
  await form.getByRole("button", { name: "Add" }).click();
  await expect(page.getByLabel(`How many ${spring}`, { exact: true })).toHaveValue("4");

  const held: Array<() => void> = [];
  await page.route("**/api/inventory", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    await new Promise<void>((r) => held.push(r));
    await route.continue();
  });
  const letGo = async () => {
    await expect.poll(() => held.length).toBe(1);
    held.shift()!();
  };

  // The name saved as its box is left for the amount, typed in while that save is out.
  const line = page.getByTestId("inventory-line").filter({ has: page.getByLabel(`How many ${spring}`, { exact: true }) });
  await line.getByLabel("Name", { exact: true }).fill(`${spring} stainless`);
  await line.getByLabel(`How many ${spring}`, { exact: true }).click();
  await line.getByLabel(`How many ${spring}`, { exact: true }).fill("7");
  await letGo();
  const amount = page.getByLabel(`How many ${spring} stainless`, { exact: true });
  // Leaving a box shows nothing else, so the line says it was saved.
  await expect(page.getByTestId("inventory-line").filter({ has: amount }).getByRole("status")).toHaveText("Saved");
  await expect(amount).toHaveValue("7");
  await expect(amount).toBeFocused();
  await amount.press("Enter");
  await letGo();

  // Added with Enter, and the next one's name typed while the add is out.
  await form.getByLabel("Kind").fill("Nuts");
  await form.getByLabel("Name").fill(nut);
  await form.getByLabel("How many").fill("10");
  await form.getByLabel("How many").press("Enter");
  await form.getByLabel("Name").fill(`Washer M5 ${tag}`);
  await letGo();
  await expect(page.getByLabel(`How many ${nut}`, { exact: true })).toHaveValue("10");
  await expect(form.getByLabel("Name")).toHaveValue(`Washer M5 ${tag}`);
  await expect(form.getByLabel("How many")).toHaveValue("");

  // Kept as saved, and taken off the shelf every spec shares.
  await page.unroute("**/api/inventory");
  await page.reload();
  await expect(page.getByLabel(`How many ${spring} stainless`, { exact: true })).toHaveValue("7");
  for (const name of [`${spring} stainless`, nut]) await page.getByRole("button", { name: `Remove ${name}` }).click();
  await expect(page.getByLabel(new RegExp(tag))).toHaveCount(0);
});

/**
 * The printer beside the shelf: with no printer set up, as under the test
 * server, one plain line where its slots would be; and the switch that has
 * the agent take a part's colors from them, on until it is turned off, kept
 * with the inventory. Put back on at the end, as the scratch inventory is
 * every spec's.
 */
test("the Inventory page says plainly when the printer cannot be read, and keeps whether colors come from it", async ({ page }) => {
  await page.goto("/inventory");
  const printer = page.getByRole("region", { name: "Loaded in the printer" });
  await expect(printer.getByTestId("printer-unavailable")).toHaveText(/^No printer is set up here/);
  const pick = printer.getByRole("checkbox", { name: /Pick colors from what's loaded in the printer/ });
  await expect(pick).toBeChecked();
  await pick.uncheck();
  await page.reload();
  await expect(pick).not.toBeChecked();
  await pick.check();
  await page.reload();
  await expect(pick).toBeChecked();
});
