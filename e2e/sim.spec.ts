import { existsSync } from "node:fs";
import { join } from "node:path";
import { expect } from "@playwright/test";
import { seed, test } from "./page";

/**
 * Interactive 3D FEA `Stress test` lens in the viewport: declared `clamp()` and
 * `load()` scenarios, honest unverified homogeneous-solid advisory banner,
 * reaction equilibrium verification, live 60 fps Gauss-point force-magnitude
 * dragging into overload, scenario switching, and graceful setup fallback when
 * the optional `.cache/fea` runtime is not installed.
 */

const FEA_INSTALLED = existsSync(
  join(
    process.cwd(),
    ".cache",
    "fea",
    "python",
    process.platform === "win32" ? "python.exe" : "bin/python3",
  ),
);

const CANTILEVER_CODE = `from build123d import *
from ocp_vscode import show

bar = Pos(40, 0, 5) * Box(80, 14, 10)
bar.label = "arm"
clamp(bar.faces().sort_by(Axis.X)[0], label="Wall mount", case="Tip push")
load(bar.faces().sort_by(Axis.X)[-1], (0, 0, -40), label="Tip load", case="Tip push", max_deflection=2.0, material="PLA")
clamp(bar.faces().sort_by(Axis.X)[0], label="Wall mount", case="Aluminum pull")
load(bar.faces().sort_by(Axis.X)[-1], (0, 0, 120), label="Pull up", case="Aluminum pull", max_deflection=1.0, material="ALUMINUM")
show(bar)
`;

test("Stress test lens solves declared scenarios, drags loads live via Gauss-point superposition, and shows honest unverified advisory", async ({ page }) => {
  test.setTimeout(90_000);
  const id = await seed(page, CANTILEVER_CODE, "sim");

  await page.goto(`/?session=${encodeURIComponent(id)}`);
  const simBtn = page.getByTestId("lens-stress-test");
  await expect(simBtn).toBeVisible({ timeout: 25_000 });
  await simBtn.click();

  const panel = page.getByTestId("sim-results-panel");
  await expect(panel).toBeVisible();

  if (!FEA_INSTALLED) {
    await expect(page.getByTestId("sim-fea-unavailable")).toContainText("pnpm setup:fea");
    return;
  }

  await expect(panel).toContainText("Deflection", { timeout: 35_000 });
  await expect(panel).toContainText("Volume p99.5 stress", { timeout: 35_000 });
  await expect(page.getByTestId("sim-equilibrium-badge")).toContainText("Equilibrium:");
  await expect(page.getByTestId("sim-advisory-banner")).toContainText("Homogeneous solid");
  await expect(panel).not.toContainText(/estimated pass/i);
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
  await expect(page.getByTestId("sim-advisory-banner")).toContainText("Overload vs solid reference");
  const scaledMag = Number(await slider.getAttribute("aria-valuenow"));
  expect(scaledMag).toBeGreaterThan(startMag * 2.5);
  await page.mouse.up();

  // Switch to the second declared scenario (6061-T6 Aluminum) and verify honest unverified banner (never "Estimated pass").
  await page.getByTestId("sim-scenario-bar").getByRole("button", { name: "Aluminum pull", exact: true }).click();
  await expect(panel).toContainText("6061-T6 Aluminum", { timeout: 35_000 });
  await expect(page.getByTestId("sim-advisory-banner")).toContainText("Unverified solid linear-elastic estimate", { timeout: 35_000 });
  await expect(panel).not.toContainText(/estimated pass/i);

  // Switch back to PLA scenario and verify print orientation interlayer ranking in Details.
  await page.getByTestId("sim-scenario-bar").getByRole("button", { name: /^Tip push/ }).click();
  await panel.getByRole("button", { name: "Details" }).click();
  await expect(panel).toContainText("Print orientation interlayer");
});
