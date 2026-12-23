import { expect } from "@playwright/test";
import { block, py } from "../src/cad/build123d/programs.testing";
import { mcp } from "./mcp";
import { inspector, newId, open, printTab, seed, test, uiStream } from "./page";

/**
 * The Print tab's Parts, the bill of materials, through the real page, on a
 * bracket's wall plate: the piece to print, its filament — the plastic and
 * its color — as sliced, and the screws the program declares where it makes
 * their holes, which follow the hole when it is set for another size, without
 * waiting on the slicer, and only then: a new name is no new build. Then when
 * a plate is sliced: as it is clicked and not before, unless this browser has
 * chosen to slice as the print changes. Then the bought parts' three lists,
 * which the person moves parts between, a part's link to the shop its
 * declaration names, and /shop, which To buy offers while a part there has no
 * link.
 */
/** A bracket's wall plate with two countersunk holes, each declaring the screw its size takes. */
const BRACKET = py(
  `screw = "M3×35 countersunk screw, ISO 10642" if hole_d < 4 else "M4×35 countersunk screw, ISO 10642"
plate = ${block(60, 40, 5)}
for x in (15.0, 45.0):
    plate = plate - Pos(x, 20, 2.5) * Cylinder(hole_d / 2, 6)
    echo(bom=screw)
plate.color = Color("#4a6984")
show(plate)`,
  "# [Screws]\n# Screw hole\nhole_d = 4.5  # [3.4:0.1:6]",
);

test("a bracket's BOM lists the bracket, its filament and the two screws its holes take", async ({ page }) => {
  const id = await seed(page, BRACKET);
  const call = await mcp(page);
  await call("open_document", { id });
  await call("set_title", { title: "Wall bracket" });
  await open(page, id);
  const tab = await printTab(page, "Parts");

  const printed = page.getByTestId("bom-printed");
  await expect(printed).toHaveCount(1);
  await expect(printed).toContainText("Wall bracket");
  await expect(printed).toContainText("60 × 40 × 5 mm");
  // Sliced for the configuration's printer, when asked: the filament by its type and color, its grams, what it was sliced with and how long it prints.
  await tab.getByRole("button", { name: "Slice it" }).click();
  const filament = page.getByTestId("bom-filament");
  await expect(filament).toContainText("Bambu PLA Basic");
  await expect(filament).toContainText(/#4a6984/i);
  await expect(filament).toContainText(/\d+ g$/);
  await expect(tab.getByText(/^Sliced with OrcaSlicer \d+\.\d+\.\d+, \d+ (h|min).* of printing, /)).toBeVisible();
  // The same slice on the plate's own view: its printer, its filament, its time, nothing to look at, and the Bambu project to save.
  await printTab(page, "Slice");
  await expect(tab.getByTestId("print-printer")).toHaveText("Bambu Lab A1");
  await expect(tab.getByTestId("print-filament")).toContainText("Bambu PLA Basic");
  await expect(tab.getByTestId("print-filament-grams")).toHaveText(/^[\d.]+ g$/);
  await expect(tab.getByTestId("print-time")).toHaveText(/\d+ (h|min)/);
  await expect(tab.getByTestId("print-checks")).toHaveText("Nothing to look at before it prints");
  await tab.getByRole("button", { name: "More ways to print" }).click();
  await expect(page.getByRole("link", { name: /^Save 3MF/ })).toHaveAttribute("href", new RegExp(`/api/session/${id}/export\\?format=3mf-bambu$`));
  await page.keyboard.press("Escape");
  await printTab(page, "Parts");
  const bought = page.getByTestId("bom-buy").getByTestId("bom-part");
  await expect(bought).toHaveCount(1);
  await expect(bought).toContainText("M4×35 countersunk screw, ISO 10642");
  await expect(bought).toContainText("×2");

  // A write that leaves the build as it is, a new name, works nothing out again.
  const asked: string[] = [];
  page.on("request", (r) => void (new URL(r.url()).pathname === `/api/session/${id}/bom` && asked.push(r.url())));
  await call("set_title", { title: "Shelf bracket" });
  await expect(page).toHaveTitle(/^Shelf bracket/);
  await page.waitForTimeout(500);
  expect(asked).toEqual([]);

  // Set for M3 by hand, the holes take M3 screws, and the open tab says so —
  // at once, not once the new build is sliced: the slicer takes one part at a
  // time behind every other document's, so the bill is held here as if it were busy.
  let free = () => {};
  const busy = new Promise<void>((r) => (free = r));
  await page.route(`**/api/session/${id}/bom`, (route) => busy.then(() => route.continue()));
  // Made, and a version of its own: under load an edit can be turned away or fail to build, which then says so here rather than as a list that never changed.
  const history = inspector(page).getByRole("tab", { name: /History/ });
  const versions = Number((await history.textContent())!.replace(/\D/g, ""));
  const edit = await page.request.post(`/api/session/${id}/document`, { data: { op: "edit", edits: [{ op: "set", name: "hole_d", value: 3.4 }] } });
  const answer = await edit.text();
  expect(edit.status(), answer).toBe(200);
  expect((JSON.parse(answer) as { ok?: boolean }).ok, answer).toBe(true);
  await expect(history).toHaveText(`History${versions + 1}`);
  await expect(bought).toContainText("M3×35 countersunk screw, ISO 10642");
  await expect(bought).toContainText("×2");
  free();
});

/** A block `x` × `y` × `z` in one dark color. */
const colored = (x: number, y: number, z: number) => py(`block = ${block(x, y, z)}\nblock.color = Color("#2f4f4f")\nshow(block)`);

test("a plate is sliced when Slice is clicked and not before, or, chosen in its menu, as the print changes, in this browser from then on", async ({ page }) => {
  const asked: string[] = [];
  page.on("request", (r) => void (new URL(r.url()).pathname.endsWith("/print/slice") && asked.push(new URL(r.url()).pathname)));
  const one = await seed(page, colored(12, 12, 3));
  await open(page, one);
  const tab = await printTab(page);
  // The plate is laid out, with no filament weighed and no print time: nothing has asked to slice it.
  await expect(tab.getByTestId("print-piece")).toHaveCount(1);
  await expect(tab.getByTestId("print-plate-said")).toHaveText("Not sliced yet");
  await expect(tab.getByTestId("print-filament-grams")).toHaveText("");
  expect(asked).toEqual([]);
  await tab.getByRole("button", { name: "Slice", exact: true }).click();
  await expect(tab.getByTestId("print-time")).toBeVisible();
  await expect(tab.getByTestId("print-filament-grams")).toHaveText(/^[\d.]+ g$/);

  // Chosen in its menu, a part not sliced yet is sliced as its plate shows: a page opened afresh reads the choice from this browser.
  await tab.getByRole("button", { name: "More ways to slice" }).click();
  await page.getByRole("menuitemradio", { name: "As the print changes" }).click();
  const two = await seed(page, colored(14, 14, 3));
  await open(page, two);
  await printTab(page);
  await expect(tab.getByTestId("print-time")).toBeVisible();
  expect(asked).toEqual([`/api/session/${one}/print/slice`, `/api/session/${two}/print/slice`]);
});

test("bought parts move between to buy, shipping and have, by drag or by menu, and stay there, a part's name a link to its shop's page", async ({ page }) => {
  const shop = "https://shop.example/item/4762.html";
  const id = await seed(
    page,
    py(`bar = ${block(30, 10, 5)}
for x in (8.0, 22.0):
    echo(bom="M3×10 socket head screw, ISO 4762", url="${shop}")
    bar = bar - Pos(x, 5, 2.5) * Cylinder(1.7, 12)
echo(bom="shower head washer, 23 × 15 × 3.5 mm", have=True)
show(bar)`),
  );
  const opened = async () => {
    await open(page, id);
    await printTab(page, "Parts");
    // The lists come with the document and the bill later: a drag before that is in drops where the lists were.
    await expect(page.getByTestId("bom-printed")).toHaveCount(1);
  };
  await opened();
  const list = (where: string) => page.getByTestId(`bom-${where}`).getByTestId("bom-part");
  // Where the program puts them: the screws to buy, the washer the person has.
  await expect(list("buy")).toHaveText([/M3×10 socket head screw, ISO 4762\s*×2/]);
  await expect(list("have")).toHaveText([/shower head washer/]);
  await expect(list("shipping")).toHaveCount(0);
  // The screws' name opens their shop's page in a tab of its own; the washer, given none, is no link.
  const link = list("buy").getByRole("link", { name: "M3×10 socket head screw, ISO 4762" });
  await expect(link).toHaveAttribute("href", shop);
  await expect(link).toHaveAttribute("target", "_blank");
  await expect(list("have").getByRole("link")).toHaveCount(0);

  // Dragged by its name, the link, the row moves: at once, ahead of the write that keeps it.
  const kept = page.waitForResponse((r) => r.request().method() === "POST" && new URL(r.url()).pathname === `/api/session/${id}/bom`);
  await link.dragTo(page.getByTestId("bom-shipping"));
  await expect(list("shipping")).toHaveText([/M3×10 socket head screw/]);
  // Kept with the document: a reload finds them where they were put.
  await kept;
  await opened();
  await expect(list("shipping")).toHaveText([/M3×10 socket head screw/]);
  await expect(list("buy")).toHaveCount(0);

  // The row's menu, for a phone or a keyboard.
  await page.getByRole("button", { name: "Move shower head washer, 23 × 15 × 3.5 mm" }).click();
  await page.getByRole("menuitem", { name: "Move to To buy" }).click();
  await expect(list("buy")).toHaveText([/shower head washer/]);
  await expect(list("have")).toHaveCount(0);
});

test("a part to buy without a link has the BOM offer /shop, which asks the agent with the shop named after it", async ({ page }) => {
  const id = await seed(
    page,
    py(`echo(bom="608 bearing")
echo(bom="M3×10 socket head screw, ISO 4762", url="https://shop.example/m3")
show(${block(10)})`),
  );
  const sent: Array<{ asked?: unknown; messages: Array<{ parts: Array<{ type: string; text?: string }> }> }> = [];
  await page.route("**/api/chat", (route) => {
    sent.push(route.request().postDataJSON());
    return route.fulfill({ status: 200, headers: { "content-type": "text/event-stream" }, body: uiStream([{ type: "start" }, { type: "finish" }]) });
  });
  await open(page, id);
  await printTab(page, "Parts");

  // The BOM puts the command in the message box, for a shop's name after it.
  const box = page.getByRole("textbox", { name: "Message to the model" });
  await page.getByTestId("bom-buy").getByRole("button", { name: "/shop" }).click();
  await expect(box).toHaveValue("/shop ");
  await box.fill("/shop aliexpress");
  await box.press("Enter");
  await expect.poll(() => sent.length).toBe(1);
  // The words go as the message; the server makes them the shop and lists the parts (agent.ts prepare).
  expect(sent[0].asked).toEqual({ shop: true });
  expect(sent[0].messages.flatMap((m) => m.parts).filter((p) => p.type === "text").map((p) => p.text)).toEqual(["aliexpress"]);
  await expect(page.getByRole("log", { name: "Conversation" }).getByText("Find shop links for the parts to buy, at aliexpress")).toBeVisible();

  // The bearing on its way, To buy holds only the linked screws: nothing for the agent to find.
  await page.getByRole("button", { name: "Move 608 bearing" }).click();
  await page.getByRole("menuitem", { name: "Move to Shipping" }).click();
  await expect(page.getByTestId("bom-shipping").getByTestId("bom-part")).toHaveText([/608 bearing/]);
  await expect(page.getByRole("button", { name: "/shop" })).toHaveCount(0);
  await box.fill("/sh");
  await expect(page.getByRole("listbox", { name: "Commands" }).getByRole("option", { name: /^\/shop/ })).toHaveCount(0);
});

test("a part to buy that the inventory holds enough of is not offered /shop, which would find nothing to search for", async ({ page }) => {
  const bearing = `608 bearing ${newId("shop")}`;
  const id = await seed(page, py(`echo(bom="${bearing}")\nshow(${block(10)})`));
  await open(page, id);
  const box = page.getByRole("textbox", { name: "Message to the model" });
  const commands = page.getByRole("listbox", { name: "Commands" });
  await box.fill("/");
  await expect(commands.getByRole("option", { name: /^\/shop/ })).toBeVisible();
  // Two on hand, as the Inventory page keeps them: the bearing is had, and nothing is left to shop for.
  const kept = (await (await page.request.post("/api/inventory", { data: { kind: "Bearings", name: bearing, amount: "2" } })).json()) as { items: Array<{ id: string; name: string }> };
  await page.reload();
  await page.waitForFunction(() => (window as any).__viewport?.shown != null);
  await box.fill("/");
  await expect(commands.getByRole("option", { name: /^\/stl/ })).toBeVisible();
  await expect(commands.getByRole("option", { name: /^\/shop/ })).toHaveCount(0);
  // Off the shelf every spec shares.
  await page.request.delete(`/api/inventory?id=${encodeURIComponent(kept.items.find((s) => s.name === bearing)!.id)}`);
});

test("a part in two colors shows its filament changes and offers Optimize for AMS, as /ams; one in one color offers neither", async ({ page }) => {
  // A band of the second color over the first, a hair clear of it, printed as one piece: every layer is one color, so the print changes filament once.
  const two = await seed(
    page,
    py(`base = ${block(20, 20, 3)}\nbase.color = Color("#2f4f4f")\nband = Pos(0, 0, 3.02) * ${block(20, 20, 1)}\nband.color = Color("#f2c14e")\nbanded = Compound(children=[base, band], label="banded")\nbanded.one_piece = True\nshow(banded)`),
  );
  const sent: Array<{ asked?: unknown }> = [];
  await page.route("**/api/chat", (route) => {
    sent.push(route.request().postDataJSON());
    return route.fulfill({ status: 200, headers: { "content-type": "text/event-stream" }, body: uiStream([{ type: "start" }, { type: "finish" }]) });
  });
  const box = page.getByRole("textbox", { name: "Message to the model" });
  const amsCommand = page.getByRole("listbox", { name: "Commands" }).getByRole("option", { name: /^\/ams/ });
  const optimize = page.getByRole("button", { name: "Optimize for AMS" });
  await open(page, two);
  const tab = await printTab(page);

  // As sliced: the two colors swap on the layer they share, and the changes' waste is counted.
  await tab.getByRole("button", { name: "Slice", exact: true }).click();
  await expect(tab.getByTestId("print-swaps")).toContainText(/^1 filament change/);
  await box.fill("/am");
  await expect(amsCommand).toBeVisible();
  await box.fill("");
  await optimize.click();
  await expect.poll(() => sent.length).toBe(1);
  // No words: the server writes the request (agent.ts prepare).
  expect(sent[0].asked).toEqual({ ams: true });
  await expect(page.getByRole("log", { name: "Conversation" }).getByText("Optimize for AMS printing")).toBeVisible();

  const one = await seed(page, colored(20, 20, 4));
  await open(page, one);
  await printTab(page);
  await tab.getByRole("button", { name: "Slice", exact: true }).click();
  await expect(tab.getByTestId("print-filament-grams")).toHaveText([/^[\d.]+ g$/]);
  await expect(optimize).toHaveCount(0);
  await expect(tab.getByTestId("print-swaps")).toHaveCount(0);
  await box.fill("/am");
  await expect(amsCommand).toHaveCount(0);
});

test("Parts Tree, Readiness/X-Ray lenses, ViewCube Ortho toggle, printed checkoff, Receive into inventory, and estimated cost work end to end", async ({ page }) => {
  const magnet = `Disc magnet 5x3 ${newId("rdy")}`;
  const id = await seed(
    page,
    py(`base = ${block(30, 30, 6)}
base.label = "housing"
lid = Pos(0, 0, 8) * ${block(30, 30, 3)}
lid.label = "lid"
mag = Pos(0, 0, 12) * Cylinder(2.5, 3)
mag.label = ${JSON.stringify(magnet)}
mag.bought = True
mag.price = 1.25
show(base, lid, mag)`),
    "readiness",
  );
  await open(page, id);

  // Parts Tree opens, lists printed and hardware parts, hides/restores bodies, and keeps a persistent chip when closed.
  const lensBar = page.getByTestId("viewport-lens-bar");
  await lensBar.getByRole("button", { name: "Parts", exact: true }).click();
  const tree = page.getByTestId("parts-tree");
  await expect(tree).toBeVisible();
  await expect(tree.getByTestId("parts-tree-row")).toHaveCount(3);
  await tree.getByRole("button", { name: "Hide housing" }).click();
  await expect(tree.getByTestId("parts-tree-hidden")).toContainText("Hidden (1)");
  await tree.getByRole("button", { name: "Close parts tree" }).click();
  const hiddenChip = page.getByTestId("viewport-hidden-chip");
  await expect(hiddenChip).toContainText("1 hidden");
  await hiddenChip.click();
  await expect(hiddenChip).toHaveCount(0);
  await lensBar.getByRole("button", { name: "Parts", exact: true }).click();
  await expect(tree.getByTestId("parts-tree-hidden")).toContainText("Hidden (0)");

  // Readiness lens keeps Parts Tree pinned, shows bottom-left filter & separated counts, and X-Ray toggles cleanly.
  const treeTopBefore = (await tree.boundingBox())!.y;
  await lensBar.getByRole("radio", { name: "Readiness", exact: true }).click();
  const readinessBar = page.getByTestId("readiness-bar");
  await expect(readinessBar).toBeVisible();
  expect((await tree.boundingBox())!.y).toBe(treeTopBefore);
  await expect(page.getByTestId("viewport-part-badge")).toContainText("1 to buy · 2 to print");
  await readinessBar.getByRole("radio", { name: "Ready (0)", exact: true }).click();
  await expect(tree.locator('[data-testid="parts-tree-row"][data-ghosted="true"]')).toHaveCount(3);
  await readinessBar.getByRole("radio", { name: "All (3)", exact: true }).click();
  await lensBar.getByRole("radio", { name: "X-Ray", exact: true }).click();
  await expect(readinessBar).toHaveCount(0);

  // ViewCube switches directly between Perspective and Orthographic cameras via its segmented toggle.
  const cube = page.getByTestId("viewcube");
  await expect(cube).toBeVisible();
  await expect(cube.getByRole("radio", { name: "Persp", exact: true })).toHaveAttribute("aria-checked", "true");
  await cube.getByRole("radio", { name: "Ortho", exact: true }).click();
  await expect(cube.getByRole("radio", { name: "Ortho", exact: true })).toHaveAttribute("aria-checked", "true");
  expect(await page.evaluate(() => (window as any).__viewport?.ortho)).toBe(true);

  // Print tab shows estimated to-spend cost, printed checkoff, and Receive into inventory.
  await printTab(page, "Parts");
  await expect(page.getByTestId("bom-cost")).toContainText("To spend");
  await expect(page.getByTestId("bom-cost")).toContainText("~$1.25");
  const printedBox = page.getByRole("checkbox", { name: "Mark housing printed" });
  await printedBox.click();
  await expect(printedBox).toHaveAttribute("aria-checked", "true");

  await page.getByRole("button", { name: `Move ${magnet}` }).click();
  await page.getByRole("menuitem", { name: "Move to Shipping" }).click();
  await expect(page.getByTestId("bom-shipping").getByTestId("bom-part")).toHaveCount(1);
  const received = page.waitForResponse((r) => r.request().method() === "POST" && new URL(r.url()).pathname === `/api/session/${id}/bom` && (r.request().postData() ?? "").includes('"receive":true'));
  await page.getByTestId("bom-receive").click();
  await received;
  await expect(page.getByTestId("bom-have").getByTestId("bom-part")).toHaveText([new RegExp(magnet)]);

  // Inventory received the part; clean up shared inventory afterwards.
  const inv = (await (await page.request.get("/api/inventory")).json()) as { items: Array<{ id: string; name: string; amount?: { n: number } }> };
  const added = inv.items.find((s) => s.name === magnet);
  expect(added?.amount).toEqual({ n: 1 });
  if (added) await page.request.delete(`/api/inventory?id=${encodeURIComponent(added.id)}`);
});

test("cross-project shopping list shows per-project status chips, line prices, Mark ordered, Receive, and #shopping highlight", async ({ page }) => {
  const tag = newId("xshop");
  const screw = `M3x10 Screw ${tag}`;
  const idA = await seed(
    page,
    py(`for _ in range(3):\n    echo(bom=${JSON.stringify(screw)}, price=0.50)\nshow(${block(12)})`),
    "xshop-a",
  );
  const idB = await seed(
    page,
    py(`echo(bom=${JSON.stringify(screw)}, price=0.50)\nshow(${block(10)})`),
    "xshop-b",
  );
  const call = await mcp(page);
  await call("open_document", { id: idA });
  await call("set_title", { title: "Gearbox" });
  await call("open_document", { id: idB });
  await call("set_title", { title: "Lid Box" });

  // Verify unambiguous multi-unit price formatting in the Print tab BOM first.
  await open(page, idA);
  await printTab(page, "Parts");
  await expect(page.getByTestId("bom-buy").getByTestId("bom-part")).toContainText("3 × $0.50 = $1.50");

  // Open /inventory#shopping: section highlights, shows line price and per-project status chips, and steps through Mark ordered -> Receive.
  await page.goto("/inventory#shopping");
  const section = page.getByTestId("inventory-shopping");
  await expect(section).toBeVisible();
  await expect(section).toHaveAttribute("data-highlighted", "true");
  await expect(section.getByTestId("shopping-summary-meta")).toContainText("Est. to spend");

  const row = section.getByTestId("shopping-item").filter({ hasText: screw });
  await expect(row).toContainText("4 × $0.50 = $2.00");
  const chipA = row.getByRole("link", { name: /Gearbox ×3 · to buy/ });
  const chipB = row.getByRole("link", { name: /Lid Box ×1 · to buy/ });
  await expect(chipA).toHaveAttribute("href", `/?session=${encodeURIComponent(idA)}`);
  await expect(chipB).toHaveAttribute("href", `/?session=${encodeURIComponent(idB)}`);
  await expect(row.getByTestId("shopping-order")).toBeVisible();
  await expect(row.getByTestId("shopping-receive")).toHaveCount(0);

  // Mark ordered transitions both projects to shipping, revealing Receive.
  const ordered = page.waitForResponse((r) => r.request().method() === "POST" && new URL(r.url()).pathname === "/api/shopping");
  await row.getByTestId("shopping-order").click();
  await ordered;
  await expect(row.getByRole("link", { name: /Gearbox ×3 · shipping/ })).toBeVisible();
  await expect(row.getByRole("link", { name: /Lid Box ×1 · shipping/ })).toBeVisible();
  await expect(row.getByTestId("shopping-order")).toHaveCount(0);
  await expect(row.getByTestId("shopping-receive")).toBeVisible();

  // Receive adds stock to inventory and clears the row.
  const received = page.waitForResponse((r) => r.request().method() === "POST" && new URL(r.url()).pathname === "/api/shopping");
  await row.getByTestId("shopping-receive").click();
  await received;
  await expect(row).toHaveCount(0);

  const inv = (await (await page.request.get("/api/inventory")).json()) as { items: Array<{ id: string; name: string; amount?: { n: number } }> };
  const added = inv.items.find((s) => s.name === screw);
  expect(added?.amount).toEqual({ n: 4 });
  if (added) await page.request.delete(`/api/inventory?id=${encodeURIComponent(added.id)}`);
});
