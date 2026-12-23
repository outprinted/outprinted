import { expect } from "@playwright/test";
import { BRAND, test } from "./page";

const { domain: DOMAIN, repo: REPO } = BRAND;

/**
 * Settings' About opened from Settings and via `?settings=about`, showing
 * version details and low-key links for terms, privacy, notices, and the source (`src/account/about.ts`).
 */
test("About opens in Settings from the bar and from its address, with version and site links and no desktop-only lines outside the desktop app", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Settings" }).click();
  const settings = page.getByRole("dialog", { name: "Settings" });
  await settings.getByRole("tab", { name: "About" }).click();
  await expect(settings.getByRole("tab", { name: "About" })).toHaveAttribute("aria-selected", "true");
  expect(new URL(page.url()).searchParams.get("settings")).toBe("about");
  await expect(settings.getByRole("region", { name: "Version" })).not.toContainText("Updates");
  await expect(settings.getByRole("region", { name: "License and privacy" })).toHaveCount(0);
  await expect(settings.getByRole("region", { name: "Open-source notices" })).toHaveCount(0);
  await expect(settings.getByRole("region", { name: "Programs under the GNU Affero General Public License" })).toHaveCount(0);
  const legal = settings.getByRole("navigation", { name: "Legal and notices" });
  await expect(legal.getByRole("link", { name: "Terms" })).toHaveAttribute("href", `https://${DOMAIN}/terms`);
  await expect(legal.getByRole("link", { name: "Privacy" })).toHaveAttribute("href", `https://${DOMAIN}/privacy`);
  await expect(legal.getByRole("link", { name: "Open-source notices" })).toHaveAttribute("href", `https://${DOMAIN}/notices`);
  await expect(legal.getByRole("link", { name: "Source code" })).toHaveAttribute("href", REPO);
  await page.keyboard.press("Escape");
  await expect(settings).toHaveCount(0);
  expect(new URL(page.url()).searchParams.has("settings")).toBe(false);

  // The tray's way: the address, Settings open on About as the page loads.
  await page.goto("/?settings=about");
  await expect(settings.getByRole("tab", { name: "About" })).toHaveAttribute("aria-selected", "true");
  await expect(settings.getByRole("region", { name: "Version" })).toBeVisible();
});

test("on the desktop app About names the app's version with the way to what is new, on the site", async ({ page }) => {
  await page.route("**/api/about", (route) =>
    route.fulfill({
      json: {
        name: "App",
        version: "0".repeat(40),
        desktop: { app: "0.0.11", system: "linux-x64" },
        links: { terms: `https://${DOMAIN}/terms`, privacy: `https://${DOMAIN}/privacy`, notices: `https://${DOMAIN}/notices` },
      },
    }),
  );
  await page.goto("/?settings=about");
  const version = page.getByRole("dialog", { name: "Settings" }).getByRole("region", { name: "Version" });
  await expect(version).toContainText("0.0.11");
  await expect(version.getByRole("link", { name: "What's new" })).toHaveAttribute("href", `https://${DOMAIN}/changelog`);
});
