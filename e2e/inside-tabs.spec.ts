import { expect, type Page } from "@playwright/test";
import { block, py } from "../src/cad/build123d/programs.testing";
import { labsOn, seed, test, write } from "./page";

/**
 * What the tabs over the stage are for: Build it plays and keeps what is
 * ticked off, Try it does an action and reads it, a study answers its slider.
 * The bar that opens them is tabs.spec.ts's.
 */

const PART = py(`box = ${block(40, 30, 20)}
box.label = "box"
lid = Pos(0, 0, 20) * ${block(40, 30, 3)}
lid.label = "lid"
whole = rigid_body([box, lid], collision="convex", mass_g=40)
physics_scene(setting="studio")
trial("Slide it", action="slide", target=whole, target_mm=60, dir=(1, 0, 0), run_ms=1500)
readout("Moved", of=whole, measure="distance")
build_step("Put the lid on", lid, note="Its corners over the box's.")

@study("Draining", input="Hole", unit="mm", to=(1, 9), start=6, fill=(box, lambda hole: 2 * hole))
def drain(hole):
    return {"Time": (60 / hole, "s", box, "max", 20, "long enough to walk away from")}

show(box, lid)`);

test.beforeEach(({ page }) => labsOn(page));

/** The part, with one of its tabs open. */
async function on(page: Page, tab: string, part = PART) {
  await page.goto(`/?session=${await seed(page, part, "inside")}&tab=${tab}`);
}

/** The number a text starts with. */
const number = (text: string | null) => Number.parseFloat(text ?? "");

test("Build it plays on by itself, goes to the step pressed, and keeps the tick on it over a reload", async ({ page }) => {
  test.slow();
  await on(page, "build");
  const now = page.getByTestId("making-now");
  // Its plan is worked out with the slicer's time and filament, and software WebGL warms the workshop shaders slowly on CI.
  await expect(now).toContainText("Step 2 of", { timeout: 90_000 });
  await page.getByRole("button", { name: "Pause" }).click();

  const step = page.getByTestId("making-step").filter({ hasText: "Put the lid on" });
  await step.getByRole("button", { name: "Put the lid on" }).click();
  await expect(now).toContainText("Put the lid on");
  await expect(step).toContainText("Its corners over the box's.");
  const tick = step.getByRole("checkbox");
  await tick.click();
  await expect(tick).toBeChecked();
  await page.reload();
  await expect(tick).toBeChecked();
});

test("Try it does the action pressed, reads it live, and says how it came out", async ({ page }) => {
  // Software WebGL leaves little CPU for stepping physics alongside rendering.
  test.slow();
  await on(page, "try");
  const actions = page.getByRole("complementary").getByRole("list", { name: "Actions" });
  const slide = actions.getByRole("button", { name: "Slide it" });
  // Mounting the room and compiling MuJoCo WASM under software WebGL can exceed Playwright's 15 s default expect timeout on CI.
  await expect(slide).toContainText(/It moves \d+ mm/, { timeout: 60_000 });
  const moved = page.getByTestId("try-numbers");
  await slide.click();
  await expect(moved).toContainText("Moved");
  // On its way to 60 mm: a browser drawing in software plays it slowly.
  await expect.poll(async () => number(/Moved\s*([\d.]+)/.exec((await moved.innerText()).replace(/\n/g, " "))?.[1] ?? null), { timeout: 120_000 }).toBeGreaterThan(10);
});

test("Try it reads the moment that is drawn, on the way and as the action goes back to its start", async ({ page }) => {
  test.slow();
  await on(page, "try");
  const actions = page.getByRole("complementary").getByRole("list", { name: "Actions" });
  await expect(actions.getByRole("button", { name: "Slide it" })).toContainText(/It moves \d+ mm/, { timeout: 60_000 });
  // At each change of the numbers, whether the scene drawn last is of the moment they are of.
  const read = page.getByTestId("try-numbers");
  await read.evaluate((numbers) => {
    const view = (window as any).__viewport;
    const render = view.renderer.render.bind(view.renderer);
    const seen = ((window as any).seen = [] as Array<{ said: string; drawn: boolean }>);
    let drawn: unknown = null;
    view.renderer.render = (...of: unknown[]) => {
      if (of[0] === view.scene) drawn = view.physics.moves;
      return render(...of);
    };
    new MutationObserver(() => seen.push({ said: numbers.textContent!, drawn: drawn === view.physics.moves })).observe(numbers, { subtree: true, characterData: true, childList: true });
  });
  const seen = () => page.evaluate(() => (window as any).seen as Array<{ said: string; drawn: boolean }>);
  const moved = async () => number(/Moved\s*([\d.]+)/.exec((await read.innerText()).replace(/\n/g, " "))?.[1] ?? null);
  await actions.getByRole("button", { name: "Slide it" }).click();
  await expect.poll(moved, { timeout: 120_000 }).toBeGreaterThan(10);
  await page.getByTestId("physics-reset").click();
  await expect.poll(moved, { timeout: 60_000 }).toBe(0);
  expect((await seen()).length).toBeGreaterThan(5);
  expect((await seen()).filter((s) => !s.drawn)).toEqual([]);
});

test("Try it wakes for a slider moved as all came to rest, and for the build after", async ({ page }) => {
  test.slow();
  // How the solver's answers come is the machine's: here the slider moves while the one that says all is still is on its way.
  await page.addInitScript(() => {
    const Real = Worker;
    window.Worker = class extends Real {
      override set onmessage(hear: (ev: MessageEvent) => void) {
        super.onmessage = (ev) => {
          if (ev.data.snapshot) (window as { seen?: unknown }).seen = { leanDeg: ev.data.snapshot.surface?.leanDeg, still: ev.data.snapshot.still };
          const slider = ev.data.snapshot?.still && document.querySelector<HTMLInputElement>("input[aria-label='Tilt angle']");
          if (slider && slider.value === "2") {
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(slider, "6");
            slider.dispatchEvent(new Event("input", { bubbles: true }));
          }
          setTimeout(() => hear(ev), slider ? 30 : 0);
        };
      }
    } as typeof Worker;
  });
  // In the studio, as a room takes far longer to draw without a GPU.
  const stands = (leanDeg: number) => py(`box = Rot(0, ${leanDeg}, 0) * Box(40, 30, 20)
whole = rigid_body([box], collision="convex", mass_g=40)
physics_scene(setting="studio")
trial("Lean it", action="tilt", target=whole, target_deg=2, slider=("Tilt angle", 0, 12), settle_ms=0, run_ms=200)
readout("Leans", of=whole, measure="tilt")
show(box)`);
  const id = await seed(page, stands(0), "inside");
  await page.goto(`/?session=${id}&tab=try`);
  const leans = async () => number(/Leans\s*([\d.]+)/.exec((await page.getByTestId("try-numbers").innerText()).replace(/\n/g, " "))?.[1] ?? null);
  await page.getByRole("complementary").getByRole("button", { name: "Lean it" }).click();
  await expect.poll(() => page.evaluate(() => (window as { seen?: unknown }).seen), { timeout: 150_000 }).toEqual({ leanDeg: 6, still: true });
  // Stood on its edge, it falls over with nothing done to it.
  await write(page, id, stands(30));
  await expect.poll(leans, { timeout: 90_000 }).toBeGreaterThan(20);
});

test("a study's slider moves its number, says when it is past its limit, and shows in the cut how full it is", async ({ page }) => {
  await on(page, "study:study_1");
  const result = page.getByTestId("study-result");
  await expect(result).toContainText("10");
  await expect(result).toContainText("Within its limit");
  await expect(page.getByTestId("study-holds")).toContainText("from 3 mm");
  await page.getByRole("slider", { name: "Hole" }).fill("2");
  await expect(result).toContainText("30");
  await expect(result).toContainText("Over its limit");
  await expect(page.getByTestId("study-label-input")).toHaveText("Hole2 mm");
});

test("a study of the part in another state is drawn in it, each name at the place its value is", async ({ page }) => {
  const raised = py(`box = ${block(40, 30, 20)}
box.label = "box"
lid = Pos(0, 0, 20) * ${block(40, 30, 4)}
lid.label = "lid"
low = lid.location

def raise_lid(up):  # [0:80] Lid raised (mm)
    lid.location = Pos(0, 0, up) * low

@study("Held open", input="Load", unit="N", to=(0, 10), motions={"raise_lid": 60}, section=("y", 0))
def held(load):
    return {"Foot": (load, "N", box, (0, 0, 0)), "Rim": (load, "N", box, (0, 0, 20)), "Bend": (load, "MPa", lid)}

show(box, lid)`);
  await on(page, "study:study_1", raised);
  await expect(page.getByTestId("study-label")).toHaveText([/^box/, /^lid/]);
  /** How high on the stage each name's line ends, px from its top. */
  const ends = () => page.getByTestId("study-labels").locator("circle").evaluateAll((all) => all.map((c) => Number(c.getAttribute("cy"))));
  await expect.poll(async () => (await ends())[0]).toBeGreaterThan(0);
  const [foot, lid] = await ends();
  await page.getByRole("button", { name: "Rim" }).click();
  await expect.poll(async () => (await ends())[0]).toBeLessThan(foot! - 10);
  const [rim] = await ends();
  // The middle of the lid is 22 mm up where it is built, and 60 more where the study has it.
  expect((20 * (foot! - lid!)) / (foot! - rim!)).toBeCloseTo(82, 0);
});
