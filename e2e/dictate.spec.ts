import { expect, type Page } from "@playwright/test";
import { block, py } from "../src/cad/build123d/programs.testing";
import { open, seed, test } from "./page";

/**
 * Dictation through the real page and Chromium's stand-in microphone, which hums a tone: what it records reaches
 * the server as 16 kHz samples, and the words the server hears go into the box at the cursor. The server's hearing
 * is stubbed, so no engine or model is fetched; its own answers (src/agent/routes.ts `speech`) are tried by hand.
 */

const PLATE = py(`show(${block("length", 40, 10)})`, "# A plate\nlength = 80  # [20:1:200]");
const READY = { model: "test model", state: "ready" };

/** The server's speech routes, answering `text` for any recording; what each recording was, in samples, is kept in the list returned. */
async function hears(page: Page, text: string): Promise<number[]> {
  const heard: number[] = [];
  await page.route("**/api/speech/ready", (route) => route.fulfill({ json: READY }));
  await page.route("**/api/speech", async (route) => {
    if (route.request().method() !== "POST") return route.fulfill({ json: READY });
    heard.push((route.request().postDataBuffer()?.length ?? 0) / 4);
    await route.fulfill({ json: { text } });
  });
  return heard;
}

test("dictates into the box at the cursor", async ({ page }) => {
  const heard = await hears(page, "a plate with four holes");
  await open(page, await seed(page, PLATE));
  const box = page.getByRole("textbox", { name: "Message to the model" });
  await box.fill("make  please");
  await box.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(5, 5));

  await page.getByRole("button", { name: "Dictate" }).click();
  await expect(page.getByRole("timer")).toHaveText("0:01");
  await page.getByRole("button", { name: "Stop dictating" }).click();

  await expect(box).toHaveValue("make a plate with four holes please");
  await expect(box).toBeFocused();
  // About the second and a bit recorded, at 16 kHz.
  expect(heard).toHaveLength(1);
  expect(heard[0]).toBeGreaterThan(16000);
  expect(heard[0]).toBeLessThan(16000 * 4);
});

test("Esc drops the recording, and nothing is sent", async ({ page }) => {
  const heard = await hears(page, "never");
  await open(page, await seed(page, PLATE));
  const box = page.getByRole("textbox", { name: "Message to the model" });
  await box.fill("kept");

  await page.getByRole("button", { name: "Dictate" }).click();
  await expect(page.getByRole("timer")).toBeVisible();
  await page.keyboard.press("Escape");

  await expect(page.getByRole("button", { name: "Dictate" })).toBeEnabled();
  await expect(box).toHaveValue("kept");
  expect(heard).toEqual([]);
});

test("says how the first use's download is going, then dictates", async ({ page }) => {
  let asked = 0;
  await page.route("**/api/speech/ready", (route) => route.fulfill({ json: { model: "test model", state: "fetching", got: 0, of: 160e6 } }));
  await page.route("**/api/speech", async (route) => {
    if (route.request().method() === "POST") return route.fulfill({ json: { text: "hello" } });
    asked++;
    await route.fulfill({ json: asked < 3 ? { model: "test model", state: "fetching", got: 40e6 * asked, of: 160e6 } : READY });
  });
  await open(page, await seed(page, PLATE));
  const box = page.getByRole("textbox", { name: "Message to the model" });

  await page.getByRole("button", { name: "Dictate" }).click();
  // Longer than a press with nothing said between, which is not sent.
  await expect(page.getByRole("timer")).toHaveText("0:01");
  await page.getByRole("button", { name: "Stop dictating" }).click();

  await expect(page.getByRole("status").filter({ hasText: /Getting voice input ready, once: \d+% of 160 MB/ })).toBeVisible();
  await expect(box).toHaveValue("hello ");
  await expect(page.getByRole("status").filter({ hasText: "Getting voice input ready" })).toHaveCount(0);
});
