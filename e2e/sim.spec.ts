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
load(bar.faces().sort_by(Axis.X)[-1], (0, 0, 120), label="Pull up", case="Aluminum pull", max_deflection=1.0, safety_factor=20.0, material="ALUMINUM")
clamp(bar.faces().sort_by(Axis.X)[0], label="Wall mount", case="TPU refused")
load(bar.faces().sort_by(Axis.X)[-1], (0, 0, -20), label="Soft push", case="TPU refused", material="TPU")
show(bar)
`;

test("Stress test lens solves declared scenarios, drags loads live via Gauss-point superposition, and shows honest unverified advisory", async ({ page }) => {
  test.setTimeout(90_000);
  const id = await seed(page, CANTILEVER_CODE, "sim");

  let labs = false;
  await page.route("**/api/mcp-door", async (route) => {
    if (route.request().method() === "POST") {
      const body = route.request().postDataJSON() as { do?: string; on?: boolean } | null;
      if (body?.do === "labs" && typeof body.on === "boolean") {
        labs = body.on;
        await route.fulfill({ json: { outside: false, ...(labs ? { labs: true } : {}) } });
        return;
      }
    }
    if (route.request().method() === "GET") {
      await route.fulfill({ json: { outside: false, ...(labs ? { labs: true } : {}) } });
      return;
    }
    await route.fallback();
  });

  await page.goto(`/?session=${encodeURIComponent(id)}`);
  await expect(page.getByTestId("viewport-lens-bar")).toBeVisible({ timeout: 25_000 });
  await expect(page.getByTestId("lens-try-it")).toHaveCount(0);
  await expect(page.getByTestId("lens-stress-test")).toHaveCount(0);

  // Enable Labs with one click in Settings -> Labs so Try it and Stress test appear.
  await page.getByRole("button", { name: /^Settings/ }).click();
  const settings = page.getByRole("dialog", { name: "Settings" });
  await settings.getByRole("tab", { name: "Labs" }).click();
  await settings.getByRole("switch", { name: "Simulations & FEA" }).click();
  await page.keyboard.press("Escape");

  await expect(page.getByTestId("lens-try-it")).toBeVisible();
  const simBtn = page.getByTestId("lens-stress-test");
  await expect(simBtn).toBeVisible();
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

  // Clicking the force handle immediately without dragging (even while the committed solve is in flight) never doubles the load.
  const committedMag = Number(await slider.getAttribute("aria-valuenow"));
  const postBox = await slider.boundingBox();
  expect(postBox).not.toBeNull();
  await page.mouse.click(postBox!.x + postBox!.width / 2, postBox!.y + postBox!.height / 2);
  const afterClickMag = Number(await slider.getAttribute("aria-valuenow"));
  expect(afterClickMag).toBeLessThanOrEqual(committedMag + 2);

  // Switch to the refused TPU scenario: stale PLA results clear immediately and material select shows TPU (unsupported).
  await page.getByTestId("sim-scenario-bar").getByRole("button", { name: "TPU refused", exact: true }).click();
  await expect(panel).toContainText(/elastomer|hyperelastic/i, { timeout: 25_000 });
  await expect(page.getByTestId("sim-advisory-banner")).toHaveCount(0);
  await expect(panel.locator("#sim-material-select")).toHaveValue("TPU");
  await expect(panel.locator("#sim-material-select option:checked")).toHaveText("TPU (unsupported)");

  // Switch to the 6061-T6 Aluminum scenario with declared safety_factor=20 and verify honest advisory wording (never "Estimated pass").
  await page.getByTestId("sim-scenario-bar").getByRole("button", { name: "Aluminum pull", exact: true }).click();
  await expect(panel).toContainText("6061-T6 Aluminum", { timeout: 35_000 });
  await expect(page.getByTestId("sim-target-ratio")).toContainText(/advisory target ratio 20×/i, { timeout: 35_000 });
  await expect(panel).not.toContainText(/estimated pass/i);

  // Switch back to PLA scenario, test Flip ± redraw, and verify print orientation interlayer ranking and Solver details.
  await page.getByTestId("sim-scenario-bar").getByRole("button", { name: /^Tip push/ }).click();
  await expect(panel).toContainText("Print orientation interlayer ranking", { timeout: 35_000 });
  await panel.getByRole("button", { name: "Solver details" }).click();
  await expect(panel).toContainText("Netgen + NGSolve P2");
  await expect(panel).toContainText("Footprint:");

  await page.locator('[data-testid^="sim-force-pill-"]').first().click();
  await expect(page.getByTestId("sim-edit-force-footprint")).toContainText("Footprint:");
  await page.getByRole("button", { name: "Flip ±" }).click();
  await expect(page.getByTestId("sim-equilibrium-badge")).toContainText("Equilibrium:", { timeout: 35_000 });

  // Turning Labs back off while Stress test is active cleanly exits Stress test and hides both lenses.
  await page.getByRole("button", { name: /^Settings/ }).click();
  await settings.getByRole("tab", { name: "Labs" }).click();
  await settings.getByRole("switch", { name: "Simulations & FEA" }).click();
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
  await expect(page.getByTestId("lens-try-it")).toHaveCount(0);
  await expect(page.getByTestId("lens-stress-test")).toHaveCount(0);
});
