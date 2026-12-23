import { expect, type Page } from "@playwright/test";
import { cube } from "../src/cad/build123d/programs.testing";
import { open, seed, test } from "./page";
import { DRAWS, FURTHER, KIT } from "./site";

/**
 * The dialogs that reach the site (src/ui/workbench/siteDialogs.ts), on
 * the app's first server against the stand-in site (e2e/site.ts): opening
 * a shared part signed out asks to sign in by the site's own Allow page,
 * then shows what its code reaches before anything runs; Publish, with each
 * box unticked until ticked; opening a shared part by a pasted link whose
 * code reaches files; and Kits, installing one into the part.
 * Signing in is the server's, for every page, so the file's tests run one
 * after another.
 */
test.describe.configure({ mode: "serial" });

const SITE = `http://127.0.0.1:${process.env.APP_E2E_SITE_PORT}`;

const menu = (page: Page, item: string | RegExp) => page.getByTitle(/^Switch or rename/).click().then(() => page.getByRole("button", { name: item }).click());

/** Allow the sign-in a dialog's Sign in started, on the stand-in site's page it opens. */
const allow = async (page: Page, signIn: () => Promise<void>) => {
  const allowing = page.context().waitForEvent("page");
  await signIn();
  const site = await allowing;
  await site.getByRole("button", { name: "Allow" }).click();
  await expect(site.getByText("Done")).toBeVisible();
  await site.close();
};

test("signed out, the site's link to a shared part signs in first, shows what its code uses, and Open makes a new part of it, built and credited", async ({ page }) => {
  expect((await page.request.delete("/api/site/account")).ok()).toBe(true);
  await page.goto(`/?open=${DRAWS.id}`);
  const dialog = page.getByTestId("open-shared");
  // The link only brings the dialog up, and leaves the address.
  expect(new URL(page.url()).searchParams.has("open")).toBe(false);
  await expect(dialog.getByText(/Opening a part someone shared takes an account/)).toBeVisible();
  await allow(page, () => dialog.getByRole("button", { name: "Sign in" }).click());
  await expect(dialog.getByRole("heading", { name: `Open "${DRAWS.name}"?` })).toBeVisible();
  await expect(dialog.getByText(`by ${DRAWS.author}`)).toBeVisible();
  await expect(dialog.locator("[data-reaches]")).toHaveAttribute("data-reaches", "draws");
  await expect(dialog.getByText("Nothing else: no files, no internet, no other programs")).toBeVisible();
  await dialog.getByRole("button", { name: "Read the code" }).click();
  await expect(dialog.getByTestId("the-code")).toContainText("main.py");

  const before = ((await (await page.request.get(`${SITE}/api/parts/${DRAWS.id}`)).json()) as { opened: number }).opened;
  await dialog.getByRole("button", { name: "Open", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await page.waitForFunction(() => (window as any).__viewport?.shown != null);
  const id = new URL(page.url()).searchParams.get("session")!;
  await expect(page.getByTitle(/^Switch or rename/)).toContainText(DRAWS.name);
  expect(await (await page.request.get(`/api/session/${id}/file?path=SOURCES.md`)).text()).toContain(`"${DRAWS.name}" by ${DRAWS.author}`);
  await expect.poll(async () => ((await (await page.request.get(`${SITE}/api/parts/${DRAWS.id}`)).json()) as { opened: number }).opened).toBe(before + 1);
});

test("Publish signs in on the site, publishes with only the boxes ticked, shows the link, and unpublishes", async ({ page }) => {
  expect((await page.request.delete("/api/site/account")).ok()).toBe(true);
  const id = await seed(page, cube(12), "e2e-publish");
  await open(page, id);
  await page.getByRole("button", { name: "Export" }).click();
  await page.getByRole("dialog", { name: "Export" }).getByRole("button", { name: /^Publish…/ }).click();
  const dialog = page.getByTestId("publish");
  await expect(dialog.getByRole("heading", { name: "Publish this part" })).toBeVisible();
  for (const box of ["List it in Parts", "Share its program", "Show the request it started from"]) await expect(dialog.getByRole("checkbox", { name: box })).not.toBeChecked();
  await expect(dialog.getByRole("button", { name: "Publish", exact: true })).toBeDisabled();

  // Sign in: the site's page opens in the browser, the person allows it there, and the dialog has their name.
  await allow(page, () => dialog.getByRole("button", { name: "Sign in" }).click());
  await expect(dialog.getByText("Ada", { exact: true })).toBeVisible();

  await dialog.getByRole("checkbox", { name: "Share its program" }).check();
  await dialog.getByRole("checkbox", { name: "Show the request it started from" }).check();
  await dialog.getByRole("textbox", { name: "The request to show" }).fill("A cube for the browser test");
  await expect(dialog.getByRole("button", { name: "Publish", exact: true })).toBeDisabled();
  await dialog.getByRole("combobox", { name: "It is for" }).selectOption("workshop");
  await dialog.getByRole("button", { name: "Publish", exact: true }).click();
  const link = dialog.locator("[data-published-link]");
  await expect(link).toHaveAttribute("href", new RegExp(`^${SITE}/p/[A-Za-z0-9]{10}$`));
  await expect(dialog.getByRole("heading", { name: "Published" })).toBeVisible();

  const partId = (await link.getAttribute("href"))!.split("/").pop()!;
  const said = (await (await page.request.get(`${SITE}/api/parts/${partId}`)).json()) as { part: { listed: boolean; request?: string; category?: string }; author: { name: string }; program: boolean };
  expect(said).toMatchObject({ part: { listed: false, request: "A cube for the browser test", category: "workshop" }, author: { name: "Ada" }, program: true });

  page.once("dialog", (d) => void d.accept());
  await dialog.getByRole("button", { name: "Unpublish" }).click();
  await expect(dialog.getByRole("heading", { name: "Publish this part" })).toBeVisible();
  expect((await page.request.get(`${SITE}/api/parts/${partId}`)).status()).toBe(404);
});

test("a pasted link to a part whose code reaches files says so, and its Open reads Open anyway", async ({ page }) => {
  await page.goto("/");
  await menu(page, "Open a shared part…");
  const dialog = page.getByTestId("open-shared");
  await dialog.getByRole("textbox", { name: "The part's link" }).fill("not a link");
  await dialog.getByRole("button", { name: "Read it" }).click();
  await expect(dialog.getByText(/That is not a link to a part/)).toBeVisible();
  await dialog.getByRole("textbox", { name: "The part's link" }).fill(`${SITE}/p/${FURTHER.id}`);
  await dialog.getByRole("button", { name: "Read it" }).click();
  // Works both serially after Publish (already signed in) and when run standalone.
  const acct = (await (await page.request.get("/api/site/account")).json()) as { name: string | null };
  if (!acct.name) await allow(page, () => dialog.getByRole("button", { name: "Sign in" }).click());
  await expect(dialog.getByText("Reads or writes files on this computer")).toBeVisible();
  await expect(dialog.getByText(/if you don't know Mallory, read the code first/)).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Open anyway" })).toBeVisible();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);
});

test("Kits searches the site's kits here, and installs one into the part, marked in Files, which the model may then install by itself unless asked not to", async ({ page }) => {
  const id = await seed(page, cube(12), "e2e-kits");
  await open(page, id);
  await menu(page, "Kits…");
  const kits = page.getByTestId("kits");
  const card = kits.locator(`[data-testid="kit-card"][data-slug="${KIT.slug}"]`);
  await expect(card).toContainText(KIT.name);
  await expect(card).toContainText("Only draws shapes");
  await kits.getByRole("textbox", { name: "What are you making?" }).fill("spaceship");
  await expect(kits.getByText("No kit knows that yet.")).toBeVisible();
  await kits.getByRole("textbox", { name: "What are you making?" }).fill("rounded cube");
  await card.getByRole("button", { name: "Install" }).click();

  const install = page.getByTestId("kit-install");
  await expect(install.getByRole("heading", { name: `Install the ${KIT.name} kit?` })).toBeVisible();
  await expect(install.getByText(/Kits are code that runs on this computer/)).toBeVisible();
  await install.getByRole("button", { name: "Install", exact: true }).click();
  await expect(card.getByText("Installed", { exact: true })).toBeVisible();
  const trust = card.getByTestId("kit-trust");
  await expect(trust).toContainText("The model may install version 1 into other parts by itself: you installed it.");
  await trust.getByRole("button", { name: "Ask me first" }).click();
  await expect(trust).toContainText("The model asks you before it installs this kit.");
  await trust.getByRole("button", { name: "Let it" }).click();
  await expect(trust).toContainText("you installed it.");
  await page.keyboard.press("Escape");

  expect(await (await page.request.get(`/api/session/${id}/file?path=SOURCES.md`)).text()).toContain(`the ${KIT.slug} kit, version 1, by ${KIT.author}`);
  await page.getByRole("tab", { name: "Files" }).click();
  await expect(page.getByTestId("kit-mark")).toHaveText("Kit · 1");
});
