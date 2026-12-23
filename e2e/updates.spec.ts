import { expect, type Page } from "@playwright/test";
import type { Told, UpdateState } from "@platform/desktop/protocol.ts";
import { block, py } from "../src/cad/build123d/programs.testing";
import { BRAND, onTheDesktop, open, seed, test } from "./page";

/**
 * The app's updates on its own pages (src/ui/account/Updates.tsx): the
 * app bar's button, what a click on it came to, the version after an update,
 * and About's lines. The launcher is stood in for: what it tells a page at
 * the app's address, and what a page asks of it there (packages/desktop/front.ts,
 * whose own side front.test.ts and launcher.test.ts hold).
 */
async function launcher(page: Page, first: UpdateState) {
  let update = first;
  let once: Told = {};
  const asked: unknown[] = [];
  await onTheDesktop(page);
  await page.route("**/api/desktop/events", (route) => {
    const told = { ...once, update };
    once = {};
    return route.fulfill({ status: 200, headers: { "content-type": "text/event-stream", "cache-control": "no-store" }, body: `retry: 100\n\ndata: ${JSON.stringify(told)}\n\n` });
  });
  await page.route("**/api/desktop/update", (route) => {
    asked.push(route.request().postDataJSON());
    return route.fulfill({ json: { ok: true } });
  });
  return { asked, says: (change: Partial<UpdateState>) => void (update = { ...update, ...change }), saysOnce: (told: Told) => void (once = told) };
}

const PART = py(`show(${block(20)})`);

test("an update there is shows as a button in the app bar, which installs it; with an agent's turn running it says so and waits, until told to stop the turn; one that went wrong says why", async ({ page }) => {
  const app = await launcher(page, { runs: "0.5.3", automatic: true });
  await open(page, await seed(page, PART));
  const button = page.getByRole("banner").getByRole("button", { name: "Update to 0.5.4" });
  await expect(page.getByRole("button", { name: "Settings" })).toBeVisible();
  await expect(button).toHaveCount(0);

  app.says({ version: "0.5.4", ready: true, waiting: false });
  await expect(button).toBeVisible();
  await button.click();
  await expect.poll(() => app.asked).toEqual([{ do: "install" }]);

  app.says({ waiting: true });
  const said = page.getByRole("status").filter({ hasText: "Version 0.5.4 installs once the agent's turn ends." });
  await expect(said).toBeVisible();
  // Closed, the button says it again, and asks for nothing.
  await said.getByRole("button", { name: "Close" }).click();
  await expect(said).toHaveCount(0);
  await button.click();
  await expect(said).toBeVisible();
  expect(app.asked).toHaveLength(1);
  await said.getByRole("button", { name: "Stop the turn and update now" }).click();
  await expect.poll(() => app.asked.at(-1)).toEqual({ do: "install", stopTurn: true });

  // Under way, the button asks for nothing more.
  app.says({ waiting: false, doing: "Updating to 0.5.4…" });
  await expect(button).toHaveAttribute("title", "Updating to 0.5.4…");
  await expect(said).toHaveCount(0);
  await button.click({ force: true });
  app.says({ doing: undefined, failed: "the disk is full" });
  await expect(page.getByRole("alert")).toContainText("Could not update: the disk is full");
  expect(app.asked).toHaveLength(2);
});

test("after an update the page says the version it is on now, once, with what is new", async ({ page }) => {
  const app = await launcher(page, { runs: "0.5.9", automatic: true });
  await open(page, await seed(page, PART));
  const said = page.getByRole("status").filter({ hasText: `${BRAND.name} is now on version` });
  await expect.poll(() => page.evaluate(() => localStorage.getItem("app-version"))).toBe("0.5.9");
  await expect(said).toHaveCount(0);
  // Told of it while still the old version's, as while the server is swapped, the page leaves it to the one loaded next.
  app.says({ runs: "0.5.10", version: "0.5.11", ready: true });
  const button = page.getByRole("banner").getByRole("button", { name: "Update to 0.5.11" });
  await expect(button).toBeVisible();
  await expect(said).toHaveCount(0);
  await page.reload();
  await expect(said).toContainText(`${BRAND.name} is now on version 0.5.10.`);
  await expect(said.getByRole("link", { name: "What's new" })).toHaveAttribute("href", `https://${BRAND.domain}/changelog`);
  // Another part is another workbench: what is said goes on being.
  await page.getByTitle("Switch or rename a part, start a new one, or open an example").click();
  await page.getByRole("button", { name: "New part" }).click();
  await expect(page).not.toHaveURL(/session=/);
  await expect(said).toBeVisible();
  await expect(button).toBeVisible();
  await said.getByRole("button", { name: "Close" }).click();
  await expect(said).toHaveCount(0);
  // Nor is an older one news, as where the app moves to a place not updated yet.
  app.says({ runs: "0.5.9" });
  await page.reload();
  await expect(page.getByRole("button", { name: "Settings" })).toBeVisible();
  await expect.poll(() => page.evaluate(() => localStorage.getItem("app-version"))).toBe("0.5.10");
  await expect(said).toHaveCount(0);
});

test("a move that failed stays said for its time, whatever is told of the updates meanwhile", async ({ page }) => {
  const app = await launcher(page, { runs: "0.5.3", automatic: true });
  await open(page, await seed(page, PART));
  app.saysOnce({ failed: { title: "WSL (Ubuntu)", error: "it has no disk" } });
  const said = page.getByRole("alertdialog").filter({ hasText: "Could not switch to WSL (Ubuntu)." });
  await expect(said).toBeVisible();
  app.says({ version: "0.5.4", ready: true });
  await expect(page.getByRole("banner").getByRole("button", { name: "Update to 0.5.4", includeHidden: true })).toBeVisible();
  await expect(said).toBeVisible();
  await expect(said).toHaveCount(0, { timeout: 12_000 });
});

test("Settings' About says where the updates stand, looks for one, installs it, and turns Update automatically on and off", async ({ page }) => {
  const app = await launcher(page, { runs: "0.5.3", automatic: true, checkedAt: Date.UTC(2026, 11, 1) });
  await page.goto("/?settings=about");
  const updates = page.getByRole("dialog", { name: "Settings" }).getByRole("region", { name: "Updates" });
  await expect(updates).toContainText("Up to date, checked");
  await updates.getByRole("button", { name: "Check for updates" }).click();
  await expect.poll(() => app.asked).toEqual([{ do: "check" }]);
  app.says({ doing: "Checking for updates…" });
  await expect(updates.getByRole("status")).toHaveText("Checking for updates…");
  await expect(updates.getByRole("button", { name: "Check for updates" })).toBeDisabled();

  app.says({ doing: undefined, version: "0.5.4", ready: true, waiting: false });
  await expect(updates.getByRole("status")).toHaveText("Version 0.5.4 is ready.");
  await updates.getByRole("button", { name: "Update to 0.5.4" }).click();
  await expect.poll(() => app.asked.at(-1)).toEqual({ do: "install", stopTurn: false });

  const automatic = updates.getByRole("switch", { name: "Update automatically" });
  await expect(automatic).toHaveAttribute("aria-checked", "true");
  await automatic.click();
  await expect.poll(() => app.asked.at(-1)).toEqual({ do: "automatic", on: false });
  app.says({ automatic: false });
  await expect(automatic).toHaveAttribute("aria-checked", "false");
});
