import { expect, type Page } from "@playwright/test";
import { block, broken, py } from "../src/cad/build123d/programs.testing";
import { labsOn, newId, open, printTab, seed, test, viewportTools, write } from "./page";

/**
 * The tabs over the stage and what holds them together: the bar, its + and
 * its dashed studies, the address and Back, the editor as it was once the
 * person is back in it, the message box's suggestions, and the agent at work
 * on the stage. What each tab draws is its own tests'.
 */

const DRAIN = (width: number) => `@study("Draining", input="Hole", to=(1, 10))\ndef drain(hole):\n    return {"Time": (${width} / hole, "s")}\n`;
const STEP = 'build_step("Put the lid on", lid)';
/** A tank and its lid, two pieces that come apart, and `more` said of them. */
const tank = (more = "") =>
  py(`tank = ${block(40, 30, 20)}\ntank.label = "tank"\nlid = Pos(0, 0, 20) * ${block(40, 30, 3)}\nlid.label = "lid"\nshow(tank, lid)\n${more}`);

const bar = (page: Page) => page.getByTestId("stage-tabs");
const stageTab = (page: Page, name: string | RegExp) => bar(page).getByRole("tab", { name });
const opened = (page: Page) => bar(page).getByRole("tab", { selected: true });

test.beforeEach(({ page }) => labsOn(page));

/** What the page asked the agent for, and a turn it is held in: its chunks come as the test says them, until it ends it. */
async function heldTurns(page: Page) {
  await page.addInitScript(() => {
    const real = window.fetch;
    const turns = ((window as any).__turns = { asked: [] as unknown[], say: (_: object) => {}, end: () => {} });
    window.fetch = async (url, init) => {
      if (!String(url instanceof Request ? url.url : url).endsWith("/api/chat")) return real(url, init);
      turns.asked.push(JSON.parse(String(init?.body)));
      const text = new TextEncoder();
      const body = new ReadableStream({
        start(c) {
          turns.say = (chunk) => c.enqueue(text.encode(`data: ${JSON.stringify(chunk)}\n\n`));
          turns.end = () => {
            turns.say({ type: "finish" });
            c.enqueue(text.encode("data: [DONE]\n\n"));
            c.close();
          };
          turns.say({ type: "start" });
        },
      });
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
    };
  });
  return {
    say: (chunk: object) => page.evaluate((c) => (window as any).__turns.say(c), chunk),
    end: () => page.evaluate(() => (window as any).__turns.end()),
    /** The last turn asked for, as text: the words, and the request by its name. */
    asked: () => page.evaluate(() => JSON.stringify((window as any).__turns.asked.at(-1) ?? null)),
  };
}

test("the bar has the editor, Try it, Stress test, Build it and each study, by click and by keyboard, the address keeping the one open and Back leaving it for the editor", async ({ page }) => {
  const id = await seed(page, tank(`${DRAIN(9)}\n${STEP}`), "tabs");
  await open(page, id);
  await expect(bar(page).getByRole("tab")).toHaveText([/^Editor/, /^Try it/, /^Stress test/, /^Build it/, /^Draining/]);
  await expect(opened(page)).toHaveText("Editor");

  await stageTab(page, "Build it").click();
  await expect(opened(page)).toHaveText("Build it");
  await expect(page).toHaveURL(/[?&]tab=build\b/);
  // Its panel takes the stage: the editor's tools and dock are gone.
  await expect(viewportTools(page).toolbar).toBeHidden();
  await expect(page.getByRole("radiogroup", { name: "What a click does" })).toHaveCount(0);

  await page.keyboard.press("ArrowRight");
  await expect(stageTab(page, "Draining")).toBeFocused();
  await expect(opened(page)).toHaveText("Draining");
  await page.keyboard.press("ArrowRight");
  await expect(opened(page)).toHaveText("Editor");
  await page.keyboard.press("End");
  await expect(page).toHaveURL(/tab=study/);

  // A link to a tab opens on it, and Back from one opened by hand is the editor, on the same part.
  await page.reload();
  await expect(opened(page)).toHaveText("Draining");
  await stageTab(page, "Editor").click();
  await expect(page).not.toHaveURL(/tab=/);
  await stageTab(page, "Try it").click();
  await stageTab(page, "Build it").click();
  await expect(opened(page)).toHaveText("Build it");
  await page.goBack();
  await expect(opened(page)).toHaveText("Editor");
  await expect(page).toHaveURL(new RegExp(`session=${id}`));
  await expect(viewportTools(page).toolbar).toBeVisible();
});

test("a tab with something new has a dot until it is opened, and one whose study is gone is the editor again", async ({ page }) => {
  const id = await seed(page, tank(DRAIN(9)), "tabs");
  await open(page, id);
  const dot = (name: RegExp) => stageTab(page, name).getByTestId("tab-new");
  await expect(dot(/^Draining/)).toBeVisible();
  await expect(dot(/^Build it/)).toHaveCount(0);
  await stageTab(page, /^Draining/).click();
  await stageTab(page, "Editor").click();
  await expect(dot(/^Draining/)).toHaveCount(0);

  // Changed, it is new again; the part changed around it, it is not.
  await write(page, id, tank(DRAIN(12)));
  await expect(dot(/^Draining/)).toBeVisible();
  await stageTab(page, /^Draining/).click();
  await write(page, id, `# A tank\n${tank(DRAIN(12))}`);
  await stageTab(page, "Editor").click();
  await expect(dot(/^Draining/)).toHaveCount(0);
  await page.reload();
  await expect(stageTab(page, /^Draining/)).toBeVisible();
  await expect(dot(/^Draining/)).toHaveCount(0);

  await stageTab(page, /^Draining/).click();
  await write(page, id, tank());
  await expect(stageTab(page, /^Draining/)).toHaveCount(0);
  await expect(opened(page)).toHaveText("Editor");
  await expect(page).not.toHaveURL(/tab=/);
});

test("the editor comes back as it was left: cut, pulled apart, a piece hidden, and none of it on another tab", async ({ page }) => {
  const id = await seed(page, tank(STEP), "tabs");
  await open(page, id);
  const { toolbar } = viewportTools(page);
  const seen = () =>
    page.evaluate(() => {
      const st = (window as any).__viewport;
      const g = st.shown.mesh.geometry;
      g.computeBoundingBox();
      return { cut: st.section.on, axis: st.section.plane.axis, high: Math.round(g.boundingBox.max.z) };
    });
  await toolbar.getByRole("button", { name: "Section", exact: true }).click();
  await page.getByRole("button", { name: "x", exact: true }).click();
  await page.getByLabel("section offset").fill("15");
  await toolbar.getByRole("button", { name: "Explode", exact: true }).click();
  await page.getByRole("slider", { name: "explode", exact: true }).fill("100");
  await expect.poll(async () => (await seen()).high).toBeGreaterThan(40);
  await toolbar.getByRole("button", { name: "Parts", exact: true }).click();
  await page.getByRole("button", { name: /Hide lid/ }).click();
  const left = await seen();
  expect(left).toMatchObject({ cut: true, axis: "x" });

  await stageTab(page, "Build it").click();
  await expect.poll(seen).toMatchObject({ cut: false, high: 23 });

  await stageTab(page, "Editor").click();
  await expect.poll(seen).toEqual(left);
  await expect(page.getByLabel("section offset")).toHaveValue("15");
  await expect(page.getByRole("slider", { name: "explode", exact: true })).toHaveValue("100");
  await expect(page.getByRole("button", { name: /Show lid/ })).toBeVisible();
});

test("the Print tab's plate gives the stage to a tab picked over it and has it back with the editor, and the editor picked again is the part", async ({ page }) => {
  const id = await seed(page, tank(STEP), "tabs");
  await open(page, id);
  const onStage = () => page.evaluate(() => (window as any).__viewport.onStage !== null);
  await printTab(page);
  await expect.poll(onStage).toBe(true);
  await stageTab(page, "Try it").click();
  await expect.poll(onStage).toBe(false);
  await expect(page.getByTestId("print-stage")).toHaveCount(0);
  await stageTab(page, "Editor").click();
  await expect.poll(onStage).toBe(true);
  await stageTab(page, "Editor").click();
  await expect.poll(onStage).toBe(false);
  await expect(viewportTools(page).toolbar).toBeVisible();

  // Print in the app bar leaves a tab for the plate.
  await stageTab(page, "Build it").click();
  await page.getByRole("banner").getByRole("button", { name: "Print", exact: true }).click();
  await expect(opened(page)).toHaveText("Editor");
});

test("Try it left has nothing running", async ({ page }) => {
  test.slow();
  const id = await seed(page, tank(), "tabs");
  await open(page, id);
  const workers = () => page.workers().filter((w) => /physics/i.test(w.url())).length;
  await stageTab(page, "Try it").click();
  // One plays the scene, and one plays every action through for what the panel says of it; mounting the room in software WebGL can take past 15 s on CI.
  await expect.poll(workers, { timeout: 60_000 }).toBe(2);
  await stageTab(page, "Editor").click();
  await expect.poll(workers).toBe(0);
  expect(await page.evaluate(() => new Promise((r) => {
    const g = (window as any).__viewport.shown.mesh.geometry;
    g.computeBoundingBox();
    r([g.boundingBox.min.z, g.boundingBox.max.z].map(Math.round));
  }))).toEqual([0, 23]);
});

test("the + asks the agent for a tab in words that name its helpers, a safety check among them, and a dashed tab for the study the part's name calls for", async ({ page }) => {
  const turns = await heldTurns(page);
  const id = await seed(page, tank(), "tabs");
  await page.request.post(`/api/session/${id}/document`, { data: { op: "title", title: "Rain water tank" } });
  await open(page, id);
  const add = page.getByRole("button", { name: "Add a tab" });
  await add.click();
  await expect(page.getByRole("dialog").getByRole("button")).toHaveText([/^Try it in use/, /^How it goes together/, /^A study…/, /^A safety check/, /^Something else…/]);
  await page.getByRole("dialog").getByRole("button", { name: /^A safety check/ }).click();
  await expect.poll(turns.asked).toContain('"safety":true');
  // While it works, nothing more is asked from there.
  await expect(bar(page).getByTestId("tab-idea")).toBeDisabled();
  await turns.end();

  await bar(page).getByTestId("tab-idea").click();
  await expect.poll(turns.asked).toContain('"study":true');
  expect(await turns.asked()).toContain("how long it takes to run dry");
  await turns.end();

  // In the person's own words, theirs to finish.
  await add.click();
  await page.getByRole("dialog").getByRole("button", { name: /^Something else/ }).click();
  await expect(page.getByLabel("Message to the model")).toHaveValue(/^Add to the tabs over this part/);

  // The words themselves are the server's, which name what fills the tab.
  for (const [name, helpers] of Object.entries({ try: ["physics_scene", "trial", "readout"], steps: ["build_step", "before_start"], study: ["@study"], safety: ["mains voltage", "not a certification"] })) {
    const { text } = (await (await page.request.get(`/api/session/${id}/request?for=${name}`)).json()) as { text: string };
    for (const helper of helpers) expect(text).toContain(helper);
  }
});

test("while the agent works the stage says at what, the tab it writes says so, and Follow opens what its build changed", async ({ page }) => {
  const turns = await heldTurns(page);
  const id = await seed(page, tank(), "tabs");
  await open(page, id);
  const next = page.getByRole("region", { name: "What next" });
  await expect(next.getByRole("button", { name: "More ideas" })).toBeVisible();
  await page.getByRole("button", { name: "Change", exact: true }).click();
  await page.getByLabel("What should change on the part?").fill("say how the lid goes on");
  await page.keyboard.press("Enter");
  await expect.poll(turns.asked).toContain("say how the lid goes on");
  const label = page.getByTestId("at-work");
  await expect(label).toHaveText("Still working…");
  await expect(next).toHaveCount(0);

  await turns.say({ type: "tool-input-available", toolCallId: "c1", toolName: "Edit", dynamic: true, input: { file_path: "main.py", old_string: "x", new_string: `${STEP}\n${DRAIN(9)}` } });
  await expect(label).toHaveText("Working on the part");
  await expect(stageTab(page, /^Build it/).getByTestId("tab-writing")).toBeVisible();
  // One that is not built yet stands at the end, not to be opened.
  await expect(bar(page).getByTestId("tab-coming")).toHaveText(/^Draining/);
  await turns.say({ type: "tool-output-available", toolCallId: "c1", output: { ok: true } });
  await turns.say({ type: "tool-input-available", toolCallId: "c2", toolName: "build_project", dynamic: true, input: { label: "steps" } });
  await expect(label).toHaveText("Building");

  await page.getByRole("switch", { name: "Follow the agent" }).click();
  await write(page, id, tank(DRAIN(9)));
  await expect(opened(page)).toHaveText(/^Draining/);
  // The part changed alone: the editor shows it.
  await write(page, id, tank(DRAIN(9)).replace("40, 30, 3", "40, 30, 5"));
  await expect(opened(page)).toHaveText("Editor");
  await turns.end();
  await expect(label).toHaveCount(0);
  await expect(page.getByRole("switch", { name: "Follow the agent" })).toHaveCount(0);

  // The agent done, a build is the person's own, and moves them nowhere.
  await next.getByRole("button", { name: "See how it goes together" }).click();
  await expect(opened(page)).toHaveText(/^Build it/);
});

test("a part not built has the editor alone, and one whose last edit does not build keeps the tabs of the one on screen and asks for nothing", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByPlaceholder(/Describe a part/)).toBeVisible();
  await expect(bar(page).getByRole("tab")).toHaveText(["Editor"]);
  await expect(page.getByRole("button", { name: "Add a tab" })).toHaveCount(0);

  const none = newId("tabs");
  await write(page, none, broken(tank()), { turn: "t1", keep: true });
  await page.goto(`/?session=${none}&tab=build`);
  await expect(bar(page).getByRole("tab")).toHaveText(["Editor"]);

  const said = tank(`${DRAIN(9)}\n${STEP}`);
  const id = await seed(page, said, "tabs");
  expect((await write(page, id, broken(said), { turn: "t1", keep: true })).ok).toBe(false);
  await open(page, id);
  await expect(stageTab(page, /^Draining/)).toBeVisible();
  await page.getByRole("button", { name: "Add a tab" }).click();
  await expect(page.getByRole("dialog").getByRole("button", { name: /^Try it in use/ })).toBeDisabled();
  await expect(page.getByRole("region", { name: "What next" })).toHaveCount(0);
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("the bar scrolls with the open tab in sight, and what is on the stage is large enough to touch and clear of the rest", async ({ page }) => {
    const id = await seed(page, tank(`${DRAIN(9)}\n${STEP}`), "tabs");
    await page.goto(`/?session=${id}&tab=study:study_1`);
    await page.waitForFunction(() => (window as any).__viewport?.shown != null);
    const study = stageTab(page, /^Draining/);
    await expect(study).toHaveAttribute("aria-selected", "true");
    await expect.poll(async () => {
      const box = (await study.boundingBox())!;
      return box.x >= 0 && box.x + box.width <= 390;
    }).toBe(true);

    await stageTab(page, "Editor").click();
    const dock = page.getByTestId("stage-dock");
    await expect(dock).toBeVisible();
    const small = await page.evaluate(() =>
      [...document.querySelectorAll('[data-testid="stage-tabs"] button, [data-testid="stage-dock"] button, [aria-label="Viewport tools"] button')]
        .map((el) => ({ name: el.getAttribute("aria-label") ?? el.textContent, r: el.getBoundingClientRect() }))
        .filter(({ r }) => r.width && (r.width < 40 || r.height < 40))
        .map(({ name, r }) => `${name}: ${Math.round(r.width)} × ${Math.round(r.height)}`),
    );
    expect(small).toEqual([]);
    // The page itself does not scroll sideways.
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  });
});
