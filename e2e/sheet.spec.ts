import { expect } from "@playwright/test";
import { encode } from "uqr";
import { startFront } from "@platform/desktop/front.ts";
import { phoneRoute } from "@platform/desktop/phone.ts";
import { SHEET } from "../apps/product/desktop/phone";
import { block, cube, py } from "../src/cad/build123d/programs.testing";
import { mcp } from "./mcp";
import { PNG as PIXEL, seed, test } from "./page";

/**
 * The measuring sheet through the real page: opened over MCP, reached from
 * the document's Measuring sheet button, answered step by step with nothing
 * filled in for the person, kept across a reload, and Done — the answers in
 * the project, the person back on the part, and the sheet on its own page
 * still once the next one is out.
 * A sheet the app's agent asked for is also sent back as the next message, on
 * the model and effort of the turn that asked.
 */

const STEPS = [
  { id: "rim-depth", title: "Across the rim", how: "Close the big jaws across the rim, front to back.", tool: "outside", readings: 2, on: { from: [0, 0, 10], to: [0, 10, 10] } },
  { id: "top", kind: "photo", title: "From above", how: "Inside up, the phone flat above it." },
];

test("a sheet is answered on its own page, survives a reload, and Done puts it in the project", async ({ page }) => {
  const id = await seed(page, cube(10));
  const call = await mcp(page);
  await call("open_document", { id });
  // The tool's answer names the sheet, so its card in the transcript opens this sheet and no later one.
  expect(JSON.stringify(await call("measure", { title: "Original bottom", steps: STEPS }))).toContain(`/measure/${id}?sheet=1`);

  await page.goto(`/?session=${id}`);
  await page.getByRole("button", { name: "Measuring sheet, 0 of 2 answered" }).click();
  await expect(page).toHaveURL(new RegExp(`/measure/${id}$`));
  await expect(page.getByRole("heading", { name: "Across the rim" })).toBeVisible();
  // Where to measure: the step's line on the part, drawn by the server; the page's first request gets it.
  const where = page.getByAltText("Where: the red line on the part, for Across the rim");
  await expect(where).toBeVisible();
  await expect.poll(() => where.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(800);
  // How: the drawing of the caliper move the step names.
  await expect(page.getByRole("figure", { name: "How: Outside jaws: close them across the outer faces until they touch." })).toBeVisible();
  // Nothing is filled in for the person.
  await expect(page.getByLabel("Reading 1 in mm")).toHaveValue("");
  await page.getByLabel("Reading 1 in mm").fill("136,6");
  await page.getByLabel("Reading 2 in mm").fill("136.7");
  await page.getByRole("button", { name: "Next" }).click();

  await expect(page.getByRole("heading", { name: "From above" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Done" })).toBeDisabled();
  await expect(page.getByLabel("Take a photo with the camera")).toHaveAttribute("capture", "environment");
  await expect(page.getByLabel("Choose a photo from the gallery")).not.toHaveAttribute("capture");
  await page.getByLabel("Take a photo with the camera").setInputFiles({ name: "top.png", mimeType: "image/png", buffer: PIXEL });
  await expect(page.getByAltText("Your photo")).toBeVisible();
  await expect(page.getByRole("button", { name: "Gallery" })).toBeVisible();

  // Saved as it went: a reload opens on the first step with what was typed, and the photo.
  await page.reload();
  await expect(page.getByLabel("Reading 1 in mm")).toHaveValue("136.6");
  await expect(page.getByLabel("Reading 2 in mm")).toHaveValue("136.7");
  await page.getByRole("button", { name: "Step 2: From above, answered" }).click();
  // The saved photo, fetched back from the server: the one-pixel picture it was sent as.
  await expect.poll(() => page.getByAltText("Your photo").evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(1);
  // Done goes back to the part the sheet was opened from, by Back: the tab's history as it was before the sheet.
  const at = await page.evaluate(() => (window as any).navigation.currentEntry.index);
  await page.getByRole("button", { name: "Done" }).click();
  await expect(page).toHaveURL(new RegExp(`/\\?session=${id}$`));
  expect(await page.evaluate(() => (window as any).navigation.currentEntry.index)).toBe(at - 1);
  // The button goes once the sheet is done.
  await page.waitForFunction(() => (window as any).__viewport?.shown != null);
  await expect(page.getByRole("button", { name: /Measuring sheet/ })).toHaveCount(0);

  // The sheet keeps its page to look back at: each step as it was asked with its answer, the photo now from the project.
  await page.goto(`/measure/${id}`);
  await expect(page.getByText("Saved in the project")).toBeVisible();
  await expect(page.getByText("The answers are in measurements.json, where the agent reads them.")).toBeVisible();
  await expect(page.getByRole("region", { name: "Step 1" }).getByRole("heading", { name: "Across the rim" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Step 1" }).getByText("136.6, 136.7 mm")).toBeVisible();
  await expect.poll(() => page.getByRole("region", { name: "Step 2" }).getByAltText("Your photo").evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(1);

  const status = JSON.stringify(await call("measure", {}));
  expect(status).toContain("done, saved in measurements.json");
  expect(status).toContain("136.6, 136.7 mm");
  expect(call.read("measurements.json")).toContain("measurements/1-top.jpg");

  // A second sheet marks the photo the first one took, and the page shows it marked.
  const second = JSON.stringify(await call("measure", { title: "Rim", steps: [{ id: "rim", title: "At the mark", how: "Close the big jaws where the line is.", tool: "outside", photo: "measurements/1-top.jpg", marks: [{ at: [0.2, 0.5], to: [0.8, 0.5], label: "1" }] }] }));
  expect(second).toContain(`/measure/${id}?sheet=2`);
  // With no number the page is the latest sheet.
  await page.goto(`/measure/${id}`);
  await expect(page.getByRole("heading", { name: "At the mark" })).toBeVisible();
  const marked = page.getByAltText("Where: the marks on your photo, for At the mark");
  await expect.poll(() => marked.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(1);

  // The first sheet keeps its page, read back from measurements.json: each step as asked, its line on the part, its answer and photo.
  await page.getByRole("link", { name: "Sheet 1" }).click();
  await expect(page).toHaveURL(new RegExp(`/measure/${id}\\?sheet=1$`));
  const rim = page.getByRole("region", { name: "Step 1" });
  await expect(rim.getByRole("heading", { name: "Across the rim" })).toBeVisible();
  await expect(rim.getByText("136.6, 136.7 mm")).toBeVisible();
  await expect.poll(() => rim.getByAltText("Where: the red line on the part, for Across the rim").evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(800);
  await expect.poll(() => page.getByRole("region", { name: "Step 2" }).getByAltText("Your photo").evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(1);
  await expect(page.getByRole("link", { name: "Sheet 1" })).toHaveAttribute("aria-current", "page");
});

test("a reading is saved as it is typed, and as the page is left, with no Next pressed", async ({ page, context }) => {
  const id = await seed(page, cube(10));
  const call = await mcp(page);
  await call("open_document", { id });
  await call("measure", { title: "Original bottom", steps: STEPS });
  await page.goto(`/measure/${id}`);
  // A moment after the last key, as another device then shows.
  const saved = page.waitForResponse((r) => r.request().method() === "POST" && new URL(r.url()).pathname === `/api/session/${id}/sheet`);
  await page.getByLabel("Reading 1 in mm").fill("136.6");
  await saved;
  const other = await context.newPage();
  await other.goto(`/measure/${id}`);
  await other.getByRole("button", { name: "Step 1: Across the rim, answered" }).click();
  await expect(other.getByLabel("Reading 1 in mm")).toHaveValue("136.6");
  await other.close();
  // Typed and left at once, as a reload leaves it.
  await page.getByLabel("Reading 2 in mm").fill("136.7");
  await page.reload();
  await page.getByRole("button", { name: "Step 1: Across the rim, answered" }).click();
  await expect(page.getByLabel("Reading 2 in mm")).toHaveValue("136.7");
});

test("a reading typed in inches, as a fraction, is kept in millimeters with what was typed, and shows as typed again", async ({ page }) => {
  const id = await seed(page, cube(10));
  const call = await mcp(page);
  await call("open_document", { id });
  await call("measure", { title: "Bolt", steps: [{ id: "shank", title: "The shank", how: "Close the big jaws on it.", tool: "outside" }] });
  await page.goto(`/measure/${id}`);
  await page.getByRole("group", { name: "Unit" }).getByRole("button", { name: "inches" }).click();
  const saved = page.waitForResponse((r) => r.request().method() === "POST" && new URL(r.url()).pathname === `/api/session/${id}/sheet`);
  await page.getByLabel("Reading in inches").fill("5/16");
  expect(await (await saved).json()).toMatchObject({ answer: { values: [7.94], typed: ["5/16 in"] } });
  await page.reload();
  await expect(page.getByLabel("Reading in inches")).toHaveValue("5/16");
  await page.getByRole("button", { name: "Done" }).click();
  await expect(page).toHaveURL(new RegExp(`/\\?session=${id}$`));
  expect(JSON.stringify(await call("measure", {}))).toContain("7.94 mm (typed 5/16 in)");
});

test("a photo removed from a step comes back with Undo, on the server too", async ({ page }) => {
  const id = await seed(page, cube(10));
  const call = await mcp(page);
  await call("open_document", { id });
  await call("measure", { title: "Original bottom", steps: STEPS });
  await page.goto(`/measure/${id}`);
  await page.getByRole("button", { name: "Step 2: From above" }).click();
  const [chooser] = await Promise.all([page.waitForEvent("filechooser"), page.getByRole("button", { name: "Choose from gallery" }).click()]);
  await chooser.setFiles({ name: "top.png", mimeType: "image/png", buffer: PIXEL });
  await expect(page.getByAltText("Your photo")).toBeVisible();
  // Removed as the server has it, after a reload: the page reads it back to keep for Undo.
  await page.reload();
  await page.getByRole("button", { name: "Step 2: From above, answered" }).click();
  await page.getByRole("button", { name: "Remove" }).click();
  await expect(page.getByAltText("Your photo")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Take the photo" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Choose from gallery" })).toBeVisible();
  await page.getByRole("status").filter({ hasText: "Photo removed from step 2." }).getByRole("button", { name: "Undo" }).click();
  await expect(page.getByAltText("Your photo")).toBeVisible();
  await page.reload();
  await page.getByRole("button", { name: "Step 2: From above, answered" }).click();
  await expect.poll(() => page.getByAltText("Your photo").evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(1);
});

test("a photo this browser cannot read says so, and the step then takes one it can", async ({ page }) => {
  const id = await seed(page, cube(10));
  const call = await mcp(page);
  await call("open_document", { id });
  await call("measure", { title: "Original bottom", steps: STEPS });
  await page.goto(`/measure/${id}`);
  await page.getByRole("button", { name: "Step 2: From above" }).click();
  // A HEIC, as some phones take, which Chromium does not decode.
  await page.getByLabel("Take a photo with the camera").setInputFiles({ name: "IMG_1.heic", mimeType: "image/heic", buffer: Buffer.from("not a picture") });
  await expect(page.getByRole("alert")).toContainText("IMG_1.heic: this browser could not read the picture");
  await expect(page.getByRole("button", { name: "Take the photo" })).toBeEnabled();
  await expect(page.getByRole("button", { name: "Choose from gallery" })).toBeEnabled();
  await page.getByLabel("Choose a photo from the gallery").setInputFiles({ name: "top.png", mimeType: "image/png", buffer: PIXEL });
  await expect(page.getByAltText("Your photo")).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("a step's picture the server cannot draw says so in place of loading for good: a line on a part not built yet", async ({ page }) => {
  const call = await mcp(page);
  const id = JSON.parse((await call("open_document", {})).result.content[0].text).document as string;
  expect(JSON.stringify(await call("measure", { title: "Original bottom", steps: [STEPS[0]] }))).toContain("Nothing is built yet");
  await page.goto(`/measure/${id}`);
  await expect(page.getByRole("heading", { name: "Across the rim" })).toBeVisible();
  await expect(page.getByText("The red line on the part could not be drawn; it is drawn once the part is built.")).toBeVisible();
  await expect(page.getByRole("img", { name: "Where: the red line on the part, for Across the rim" })).toHaveCount(0);
});

test("a sheet replaced before Done keeps its page, read-only, with what was entered and a way to the sheet that replaced it", async ({ page }) => {
  const id = await seed(page, cube(10));
  const call = await mcp(page);
  await call("open_document", { id });
  await call("measure", { title: "Original bottom", steps: [...STEPS, { id: "base", title: "The base", how: "Close the big jaws across the base." }] });
  await page.goto(`/measure/${id}`);
  await page.getByLabel("Reading 1 in mm").fill("136.6");
  await page.getByRole("button", { name: "Next" }).click();
  await expect(page.getByRole("heading", { name: "From above" })).toBeVisible();
  await page.getByLabel("Take a photo with the camera").setInputFiles({ name: "top.png", mimeType: "image/png", buffer: PIXEL });
  await expect(page.getByAltText("Your photo")).toBeVisible();
  // The agent sends a sheet that asks none of its steps, the third not answered yet: sheet 1 goes into the project as it stood.
  expect(JSON.stringify(await call("measure", { title: "Lid", steps: [{ id: "lid", title: "Lid height", how: "Close the big jaws on the lid." }] }))).toContain("Sheet 1 is kept in measurements.json as it stood, marked replaced");

  await page.goto(`/measure/${id}?sheet=1`);
  await expect(page.getByText("Replaced by sheet 2")).toBeVisible();
  await expect(page.getByText("Saved in the project")).toHaveCount(0);
  await expect(page.getByText("2 of 3", { exact: true })).toBeVisible();
  await expect(page.getByRole("region", { name: "Step 1" }).getByText("136.6 mm")).toBeVisible();
  await expect.poll(() => page.getByRole("region", { name: "Step 2" }).getByAltText("Your photo").evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(1);
  await expect(page.getByRole("region", { name: "Step 3" }).getByText("No answer")).toBeVisible();
  await page.getByRole("link", { name: "Sheet 2", exact: true }).first().click();
  await expect(page).toHaveURL(new RegExp(`/measure/${id}\\?sheet=2$`));
  await expect(page.getByRole("heading", { name: "Lid height" })).toBeVisible();
});

test("a request the network drops says so and leaves the page usable: the sheet read again, an answer saved again", async ({ page }) => {
  const id = await seed(page, cube(10));
  const call = await mcp(page);
  await call("open_document", { id });
  await call("measure", { title: "Original bottom", steps: STEPS });
  const sheet = `**/api/session/${id}/sheet`;
  await page.route(sheet, (route) => route.abort());
  await page.goto(`/measure/${id}`);
  await expect(page.getByRole("alert")).toContainText("could not be read");
  await page.unroute(sheet);
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByRole("heading", { name: "Across the rim" })).toBeVisible();

  // Dropped from the first key: a reading is saved as it is typed.
  await page.route(sheet, (route) => (route.request().method() === "POST" ? route.abort() : route.fallback()));
  await page.getByLabel("Reading 1 in mm").fill("136.6");
  await page.getByLabel("Reading 2 in mm").fill("136.7");
  await page.getByRole("button", { name: "Next" }).click();
  await expect(page.getByRole("alert")).toContainText("could not be saved");
  await expect(page.getByRole("button", { name: "Next" })).toBeEnabled();
  await page.unroute(sheet);
  await page.getByRole("button", { name: "Next" }).click();
  await expect(page.getByRole("heading", { name: "From above" })).toBeVisible();
});

test("Done on the app's agent's sheet, opened from a link, sends the answers to the model by the server and opens the part; a refusal stays on the sheet and says why", async ({ page }) => {
  const id = "e2e-sheet-app";
  const sheet = { n: 1, title: "Original bottom", steps: [STEPS[0]].map((s) => ({ ...s, kind: "number" })), answers: { "rim-depth": { at: 1, values: [136.6, 136.7] } }, at: 1, door: "app", model: "test/model", effort: "high" };
  await page.route(`**/api/session/${id}/sheet`, (route) => route.fulfill({ json: { sheet, sheets: [{ n: 1, title: sheet.title }] } }));
  let done = { ok: true, saved: "version", sent: true } as object;
  await page.route(`**/api/session/${id}/sheet/done`, (route) => route.fulfill({ json: done }));
  let chats = 0;
  await page.route("**/api/chat", (route) => (chats++, route.abort()));
  await page.goto(`/measure/${id}`);
  const at = await page.evaluate(() => (window as any).navigation.currentEntry.index);
  await page.getByRole("button", { name: "Done" }).click();
  // Not opened from the part (a phone's link or QR code): the part's page takes the sheet's place.
  await expect(page).toHaveURL(new RegExp(`/\\?session=${id}$`));
  expect(await page.evaluate(() => (window as any).navigation.currentEntry.index)).toBe(at);
  // The phone sends the photos once, with the answers: the turn is the server's to start.
  expect(chats).toBe(0);

  done = { ok: true, saved: "version", sent: false, sendError: "A turn started at 10:00:00 is still running on this document. Wait for it, or stop it." };
  await page.goto(`/measure/${id}`);
  await page.getByRole("button", { name: "Done" }).click();
  await expect(page.getByText(/is still running on this document\. Wait for it, or stop it\. Your answers are saved in measurements\.json/)).toBeVisible();
});

test("a size the program reads from the sheets shows in the panel with how it was measured, and follows a new sheet and the person's correction", async ({ page }) => {
  const id = await seed(page, cube(10), "sheet-measured");
  const call = await mcp(page);
  await call("open_document", { id });
  const answer = async (sheet: number, values: number[], unsure: boolean) => {
    await call("measure", { title: `The jar, ${sheet}`, steps: [{ id: "rim-depth", title: "Across the rim", how: "Close the big jaws across the rim.", tool: "outside" }] });
    for (const [path, data] of [["sheet", { sheet, step: "rim-depth", values, unsure }], ["sheet/done", { sheet }]] as const) {
      const res = await page.request.post(`/api/session/${id}/${path}`, { data });
      expect(res.ok(), await res.text()).toBe(true);
    }
  };
  await answer(1, [136.6], true);
  call.write("main.py", py(`rim = measured("rim-depth")\nshow(${block("rim", 10, 5)})`));
  await call("build_project", {});

  await page.goto(`/?session=${id}`);
  const measured = page.getByRole("region", { name: "Measured" });
  await expect(measured.getByTestId("measured-size")).toHaveText("rim-depth136.6 mmAcross the rim, with the caliper's outside jaws, sheet 1 · marked not sure");
  await answer(2, [136.8], false);
  await expect(measured.getByTestId("measured-size")).toHaveText("rim-depth136.8 mmAcross the rim, with the caliper's outside jaws, sheet 2");
  // The person's correction goes into the file it is read from, which the build follows.
  await measured.getByRole("button", { name: "Correct rim-depth" }).click();
  const box = measured.getByRole("textbox", { name: "Corrected reading of rim-depth" });
  await box.fill("137");
  await box.press("Enter");
  await expect(measured.getByTestId("measured-size")).toHaveText("rim-depth137 mmAcross the rim, with the caliper's outside jaws, sheet 2, corrected by hand");
});

test("on the desktop app the sheet opens on a phone by the code it draws: a browser with nothing of the app's follows its link once, answers the sheet and is done, reaches no other page, and the door shuts behind it", async ({ page, browser, baseURL }) => {
  const id = await seed(page, cube(10));
  const call = await mcp(page);
  await call("open_document", { id });
  await call("measure", { title: "Original bottom", steps: STEPS });
  // The desktop app's launcher holding the page's address before this server, as it does, this computer's own address standing in for its home network's.
  const front = await startFront({ port: 0, log: () => {}, waiting: () => "Starting", doors: [phoneRoute(SHEET, () => "127.0.0.1")] });
  front.to(baseURL!);
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  try {
    await page.goto(`${front.origin}/measure/${id}`);
    await page.getByRole("button", { name: "Open on my phone" }).click();
    const card = page.getByRole("region", { name: "On your phone" });
    const link = (await card.getByText(/\/measure\/.+\?key=/).textContent())!;
    expect(link).toMatch(new RegExp(`^http://127\\.0\\.0\\.1:\\d+/measure/${id}\\?key=[\\w-]{24}$`));
    // The code drawn is that link's.
    const { data } = encode(link, { ecc: "M", border: 4 });
    expect(await card.getByRole("img", { name: "A code to scan with your phone" }).locator("path").getAttribute("d")).toBe(data.flatMap((row, y) => row.flatMap((dark, x) => (dark ? [`M${x} ${y}h1v1h-1z`] : []))).join(""));

    const door = new URL(link).origin;
    // The built page's files are under /assets, which the door hands on; the dev server's page asks for its modules elsewhere, fetched from it here in their place, saying what the browser asked them for (it answers a JSON module or a stylesheet by that), and its socket is stood in for.
    await phone.route((url) => url.origin === door && /^\/(@|src\/|apps\/|packages\/|node_modules\/)/.test(url.pathname), async (route) => {
      const { pathname, search } = new URL(route.request().url());
      const dest = { script: "script", stylesheet: "style", image: "image", font: "font" }[route.request().resourceType()] ?? "empty";
      const answer = await fetch(`${baseURL}${pathname}${search}`, { headers: { accept: route.request().headers().accept ?? "*/*", "sec-fetch-dest": dest } });
      await route.fulfill({ status: answer.status, headers: Object.fromEntries(answer.headers), body: Buffer.from(await answer.arrayBuffer()) });
    });
    await phone.routeWebSocket((url) => url.port === new URL(door).port, () => {});
    const on = await phone.newPage();
    // A real phone opens the sheet over plain HTTP on the LAN, where browsers do not expose `crypto.randomUUID`.
    await on.addInitScript(() => {
      Object.defineProperty(crypto, "randomUUID", { value: undefined, configurable: true });
    });
    await on.goto(link);
    await expect(on).toHaveURL(`${door}/measure/${id}?sheet=1&phone=true`);
    await expect(on.getByRole("heading", { name: "Across the rim" })).toBeVisible();
    await expect.poll(() => on.getByAltText("Where: the red line on the part, for Across the rim").evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(800);
    // No way from it to the rest of the app, and no code of its own.
    await expect(on.getByRole("link", { name: /Back to the document/ })).toHaveCount(0);
    await expect(on.getByRole("button", { name: "Open on my phone" })).toHaveCount(0);
    await expect(card).toContainText("Your phone has the sheet open.");

    // The link once: another browser that follows it gets nothing.
    const other = await browser.newContext();
    const refused = await other.newPage();
    await refused.goto(link);
    await expect(refused.getByText("This link was used already")).toBeVisible();
    await refused.goto(`${door}/measure/${id}`);
    await expect(refused.getByText("This opens a measuring sheet from your computer alone")).toBeVisible();
    await other.close();
    // The phone itself reaches no other page of the app, nor its API.
    for (const path of ["/", `/?session=${id}`, "/inventory", "/api/sessions", `/api/session/${id}/file?path=main.py`, `/api/session/${id}/export?format=step`]) {
      const answer = await phone.request.get(`${door}${path}`);
      expect([path, answer.status()]).toEqual([path, 404]);
    }
    const elsewhere = await phone.newPage();
    await elsewhere.goto(`${door}/?session=${id}`);
    await expect(elsewhere.getByText("Not here: this address opens one measuring sheet alone.")).toBeVisible();
    await elsewhere.close();

    await on.getByLabel("Reading 1 in mm").fill("136.6");
    await on.getByLabel("Reading 2 in mm").fill("136.7");
    await on.getByRole("button", { name: "Next" }).click();
    await expect(on.getByRole("heading", { name: "From above" })).toBeVisible();
    await on.getByLabel("Choose a photo from the gallery").setInputFiles({ name: "top.png", mimeType: "image/png", buffer: PIXEL });
    await expect(on.getByAltText("Your photo")).toBeVisible();
    await on.getByRole("button", { name: "Done" }).click();
    await expect(on.getByText("Saved on your computer")).toBeVisible();
    await expect(on.getByText("You can close this page.")).toBeVisible();
    expect(call.read("measurements.json")).toContain("136.6");

    // Done shut the door: nothing answers at its address, and the computer's page offers it again.
    await expect.poll(() => fetch(door).then(() => "answered", () => "shut")).toBe("shut");
    await expect(page.getByRole("button", { name: "Open on my phone" })).toBeVisible({ timeout: 10_000 });
  } finally {
    await phone.close();
    await front.close();
  }
});

test("a measuring sheet can be dismissed from its page, clearing the app-bar button and showing dismissed if opened again", async ({ page }) => {
  const id = await seed(page, cube(10));
  const call = await mcp(page);
  await call("open_document", { id });
  await call("measure", { title: "Original bottom", steps: STEPS });

  await page.goto(`/?session=${id}`);
  await page.getByRole("button", { name: "Measuring sheet, 0 of 2 answered" }).click();
  await expect(page).toHaveURL(new RegExp(`/measure/${id}$`));
  await page.getByRole("button", { name: "Dismiss" }).click();
  await expect(page).toHaveURL(new RegExp(`/\\?session=${id}$`));
  await expect(page.getByRole("button", { name: /Measuring sheet/ })).toHaveCount(0);

  await page.goto(`/measure/${id}`);
  await expect(page.getByText("Dismissed", { exact: true })).toBeVisible();
  await expect(page.getByText("This measuring sheet was dismissed without saving answers.")).toBeVisible();
  expect((await call("measure", {})).result.content[0].text).toContain('Measuring sheet 1, "Original bottom": dismissed.');
});
