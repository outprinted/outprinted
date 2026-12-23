import { expect } from "@playwright/test";
import { block, py } from "../src/cad/build123d/programs.testing";
import { measuredNotSure } from "./mcp";
import { acquireOwnLock, BRAND, inspector, open, PNG, printTab, seed, test, write } from "./page";

/** The app's name as it shows. */
const { name: NAME } = BRAND;

test.describe.configure({ mode: "serial" });

let unlock: (() => void) | undefined;
test.beforeAll(async () => {
  test.setTimeout(180_000);
  unlock = await acquireOwnLock();
});
test.afterAll(() => {
  unlock?.();
  unlock = undefined;
});

test.beforeEach(async ({ request }) => {
  const res = await request.post("/api/mcp-door", { data: { do: "setup", agent: false } });
  expect(res.status()).toBe(200);
});

test.afterEach(async ({ request }) => {
  await request.post("/api/mcp-door", { data: { do: "setup", agent: true } });
});

/**
 * The app with its agent switched off at runtime via
 * `POST /api/mcp-door { do: "setup", agent: false }`, used with an agent of
 * the person's own over MCP: `/api/chat` returns 404, the page has no
 * conversation, the workbench's buttons copy the request they would have sent
 * (naming the MCP prompt and document id), a file dropped on the canvas goes
 * to the Files tab, and every version has its ranges checked ahead of
 * `check_params`.
 */
test("with the agent off, the page has no conversation, Fix copies its request and names the prompt that sends it, and a dropped file goes to Files", async ({ page }) => {
  expect((await page.request.post("/api/chat", { data: {} })).status()).toBe(404);

  // Two warnings of the program's own.
  const id = await seed(page, py(`echo("WARNING: the lid is loose")\necho("WARNING: the hinge is weak")\nshow(${block(10)})`));
  await open(page, id);
  await expect(page.getByRole("complementary", { name: "Conversation" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Toggle the conversation" })).toHaveCount(0);

  const bar = page.getByRole("region", { name: "Build status" }).filter({ hasText: "2 things to look at" });
  await bar.getByRole("button", { name: "Fix all 2" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Copied the request" })).toHaveText(`Copied the request. Paste it into your agent, or run ${NAME}'s fix prompt there.`);
  expect(await page.evaluate(() => navigator.clipboard.readText())).toMatch(new RegExp(`^Fix all 2 problems the checks flag on version #1:\\n- [^\\n]+\\n- [^\\n]+\\n\\n\\(${NAME.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} document ${id}\\)$`));

  // Dropped on the model, a file is added to the project in the Files tab, and the browser keeps the page.
  const kept = await page.evaluate((b64) => {
    const data = new DataTransfer();
    data.items.add(new File([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], "reference.png", { type: "image/png" }));
    const target = document.querySelector("canvas")!;
    return [target.dispatchEvent(new DragEvent("dragover", { dataTransfer: data, bubbles: true, cancelable: true })), target.dispatchEvent(new DragEvent("drop", { dataTransfer: data, bubbles: true, cancelable: true }))];
  }, PNG.toString("base64"));
  expect(kept).toEqual([false, false]);
  const panel = inspector(page);
  await expect(panel.getByRole("tab", { name: "Files" })).toHaveAttribute("aria-selected", "true");
  await expect(panel.locator('[data-testid="file-row"][data-path="assets/reference.png"]')).toBeVisible();
});

test("every version has its ranges checked as it lands, ahead of the agent's check_params: the page shows the verdict with nothing pressed, and that of a new shape written while it is open, but for the advanced settings, which it offers to check", async ({ page }) => {
  // Two waits of up to a minute each for work made ahead, which runs at the system's idle priority, so a busy machine gives
  // it the processor last: within a test's own minute the second ran out once beside other checks (load 71).
  test.slow();
  const plate = (more = "") => py(`show(${block("length", "width", 10)}${more})`, `length = 80  # [20:1:200]\nwidth = 40  # [10:1:80]${more ? "\nlip = 5  # [2:1:8]\nrib = 3  # [2:1:6] advanced" : ""}`);
  const id = await seed(page, plate());
  await open(page, id);
  const panel = inspector(page);
  await expect(panel.getByRole("img", { name: /^Builds at 20 and 200/ })).toBeVisible({ timeout: 60_000 });
  await expect(panel.getByText("Ranges sampled")).toBeVisible();
  // Another shape of the program, written as a tool over MCP writes it: its own check comes in while the page holds it.
  expect((await write(page, id, plate(` + Pos(0, 0, 10) * ${block("lip", "rib", "lip")}`))).ok).toBe(true);
  await expect(panel.getByRole("img", { name: /^Builds at 2 and 8/ })).toBeVisible({ timeout: 60_000 });
  await expect(panel.getByText("Ranges sampled")).toBeVisible();
  // Nobody having asked for them, the advanced settings are left: their group says so and offers the check.
  await panel.getByRole("button", { name: /^Advanced/ }).click();
  await expect(panel.getByText("The ranges of these are not checked yet.")).toBeVisible();
  await panel.getByRole("button", { name: "Check ranges" }).click();
  await expect(panel.getByRole("img", { name: /^Builds at 2 and 6/ })).toBeVisible({ timeout: 60_000 });
  await expect(panel.getByRole("button", { name: "Check ranges" })).toHaveCount(0);
});

test("with the agent off, Did it fit?'s Too tight copies the request, naming the size in doubt", async ({ page }) => {
  const id = await seed(page, py(`show(${block(10)})`));
  await measuredNotSure(page, id);
  await open(page, id);
  await printTab(page, "Steps");
  await page.getByTestId("print-fit").getByRole("button", { name: "Too tight" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Copied" })).toHaveText("Copied. Paste it into your agent.");
  expect(await page.evaluate(() => navigator.clipboard.readText())).toMatch(/^I printed version \d+ of this part, and it is too tight\.\nThe sizes in doubt, which no print has confirmed:\n- rim-depth \(Across the rim\): 136\.6 mm, with the caliper's outside jaws, sheet 1, marked not sure\n/);
  await expect(page.getByTestId("print-untested")).toBeVisible();
});
