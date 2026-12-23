import { expect, type Page } from "@playwright/test";
import { block, cube, py } from "../src/cad/build123d/programs.testing";
import { newId, program, test, write } from "./page";

/**
 * A project through the real page: its parts on the Project tab, and the
 * name a part is linked by changed there and from the document's menu,
 * which rewrites the programs that link it (commands/rename.ts).
 */

/** A change of the project's parts, as the Project tab asks for it. */
async function parts(page: Page, project: string, body: object): Promise<{ id?: string; error?: string }> {
  const r = await page.request.post(`/api/session/${project}/parts`, { data: body });
  return (await r.json()) as { id?: string; error?: string };
}

test("a part's link name is changed on the Project tab and from the menu, the programs that link it rewritten, and a name taken refused", async ({ page }) => {
  const project = newId("project");
  const base = (await parts(page, project, { op: "add", title: "Block", role: "reference" })).id!;
  const tray = (await parts(page, project, { op: "add", title: "Tray", role: "printed" })).id!;
  expect((await write(page, base, cube(10))).ok).toBe(true);
  expect((await write(page, tray, py(`show(${block(30, 30, 4)} - part("block"))`))).ok).toBe(true);

  await page.goto(`/?session=${project}`);
  await page.getByRole("button", { name: "Change the link name of Block" }).click();
  const field = page.getByRole("textbox", { name: "Link name" });
  await field.fill("tray");
  await field.press("Enter");
  await expect(page.getByRole("alert").filter({ hasText: "named tray already" })).toHaveText("the project has a part named tray already: give this one another name");
  await field.fill("base");
  await field.press("Enter");
  await expect(field).toBeHidden();
  await expect(page.getByText(/^part\("base"\) · v1/)).toBeVisible();
  expect(await program(page, tray)).toContain(`- part("base")`);

  // From the part's own menu, where the bar names the part.
  await page.goto(`/?session=${base}`);
  await page.getByTitle(/^Switch or rename a part/).click();
  await page.getByRole("button", { name: /Change link name/ }).click();
  const again = page.getByRole("textbox", { name: "Link name" });
  await expect(again).toHaveValue("base");
  await again.fill("block");
  await again.press("Enter");
  await expect(again).toBeHidden();
  await expect.poll(() => program(page, tray)).toContain(`- part("block")`);
});
