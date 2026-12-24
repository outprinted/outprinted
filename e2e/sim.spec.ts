import { expect } from "@playwright/test";
import { seed, test } from "./page";

/**
 * Interactive 3D structural simulation in the viewport: declared `clamp()` and
 * `load()` scenarios, live 60 fps force-magnitude dragging into overload,
 * switching scenarios, and toggling printed walls + infill structure.
 */

const CANTILEVER_CODE = `from build123d import *
from ocp_vscode import show

bar = Pos(40, 0, 5) * Box(80, 14, 10)
bar.label = "arm"
clamp(bar.faces().sort_by(Axis.X)[0], label="Wall mount", case="Tip push")
load(bar.faces().sort_by(Axis.X)[-1], (0, 0, -40), label="Tip load", case="Tip push", max_deflection=2.0, safety_factor=2.0, material="PLA")
clamp(bar.faces().sort_by(Axis.X)[0], label="Wall mount", case="Aluminum pull")
load(bar.faces().sort_by(Axis.X)[-1], (0, 0, 120), label="Pull up", case="Aluminum pull", max_deflection=1.0, safety_factor=2.0, material="ALUMINUM")
show(bar)
`;

test("Simulate lens solves declared scenarios, scales loads live via drag, switches cases, and models printed walls", async ({ page }) => {
  test.setTimeout(90_000);
  const id = await seed(page, CANTILEVER_CODE, "sim");

  await page.goto(`/?session=${encodeURIComponent(id)}`);
  const simBtn = page.getByTestId("lens-simulate");
  await expect(simBtn).toBeVisible({ timeout: 25_000 });
  await simBtn.click();

  const panel = page.getByTestId("sim-results-panel");
  await expect(panel).toBeVisible();
  await expect(panel).toContainText("Deflection", { timeout: 30_000 });
  await expect(panel).toContainText("Safety factor", { timeout: 30_000 });
  await expect(page.getByTestId("sim-annotations")).toContainText("Wall mount");
  await expect(page.getByTestId("sim-annotations")).toContainText("Tip load");

  // Drag the force magnitude handle along -forceDir (+Z = up on screen) to scale the load live into overload.
  const slider = page.getByRole("slider", { name: /force magnitude/i }).first();
  await expect(slider).toBeVisible();
  const box = await slider.boundingBox();
  expect(box).not.toBeNull();
  const startMag = Number(await slider.getAttribute("aria-valuenow"));
  await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);
  await page.mouse.down();
  await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2 - 220, { steps: 12 });
  await expect(panel).toContainText("Overloaded by");
  const scaledMag = Number(await slider.getAttribute("aria-valuenow"));
  expect(scaledMag).toBeGreaterThan(startMag * 3);
  await page.mouse.up();

  // Switch to the second declared scenario (6061-T6 Aluminum).
  await page.getByTestId("sim-scenario-bar").getByRole("button", { name: "Aluminum pull", exact: true }).click();
  await expect(panel).toContainText("6061-T6 Aluminum", { timeout: 30_000 });
  await expect(panel).toContainText("Estimated pass", { timeout: 30_000 });

  // Switch back to PLA scenario and toggle Printed walls + infill mode.
  await page.getByTestId("sim-scenario-bar").getByRole("button", { name: /^Tip push/ }).click();
  await panel.getByRole("button", { name: "Printed" }).click();
  await expect(panel).toContainText("walls", { timeout: 30_000 });
  await panel.getByRole("button", { name: "Details" }).click();
  await expect(panel).toContainText("Print orientation interlayer margin");
});
