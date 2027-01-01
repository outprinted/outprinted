import { expect, type Page } from "@playwright/test";
import type { AgentSetup } from "@platform/agent/protocol.ts";
import { block, broken, py } from "../src/cad/build123d/programs.testing";
import { mcp } from "./mcp";
import { BRAND, inspector, interceptEvents, models, open, PNG, program, seed, test, uiStream, write } from "./page";

/** The app's name as it shows, and its id. */
const { name: NAME, id: ID } = BRAND;

/**
 * A turn through the real page: what the model thought, what it said, the tools
 * it called and what it looked at, in the order it happened — and the same
 * transcript again after a reload. The turn is stubbed, so this is about the
 * rendering, not about any model.
 */

const PLATE = py(`show(${block("length", 40, 10)})`, "# A plate\nlength = 80  # [20:1:200]");

/** The program the stubbed turn writes, and the one it writes that does not build. */
const WRITTEN = py("show(Box(80, 40, 10))");
const UNBUILT = broken(py("show(Box(10, 10, 10))"));

const REPLY = [
  "## The plate\n\nIt has **four** holes and `M3` clearance. See the [docs](https://example.com/docs).\n\n",
  "- 80 × 40 × 10 mm\n- 5 mm rounds\n\n",
  "| part | count |\n| --- | --- |\n| plate | 1 |\n\n",
  '```python\ndef plate(w=80):\n    p = Box(w, 40, 10)  # the plate\n    p.color = Color("tomato")\n    return p\n```\n',
];

/**
 * The turn as the route writes it (uiStream), whose parts
 * arrive in the order they happened — the model thinks, says something, calls a
 * tool, gets a result, the app builds what it left, finishes.
 */
const TURN = uiStream([
  { type: "start" },
  { type: "message-metadata", messageMetadata: { turn: "turn-1", model: "test/model" } },
  { type: "reasoning-start", id: "r1" },
  { type: "reasoning-delta", id: "r1", delta: "The plate is 80 long. " },
  { type: "reasoning-delta", id: "r1", delta: "Four holes, inset 8 mm." },
  { type: "reasoning-end", id: "r1" },
  { type: "text-start", id: "t1" },
  ...REPLY.map((text) => ({ type: "text-delta", id: "t1", delta: text })),
  { type: "text-end", id: "t1" },
  { type: "tool-input-available", toolCallId: "c1", toolName: "write_file", input: { path: "main.py", content: WRITTEN } },
  { type: "tool-output-available", toolCallId: "c1", output: `Wrote ${WRITTEN.length} bytes to main.py` },
  { type: "data-build", data: { label: "write_file main.py", report: { ok: true, volume: 32000, volumeCm3: 32, triangles: 12, bodies: 1 } } },
  { type: "tool-input-available", toolCallId: "c2", toolName: "check_motion", input: {} },
  { type: "tool-output-available", toolCallId: "c2", output: { ok: false, text: "3 of the 24 positions are wrong\n- spin at 90: the arm and the base share 12 mm³\nnext: fix the ratio, then check again." } },
  { type: "finish" },
]);

async function stubTurn(page: Page, body = TURN) {
  await page.route("**/api/chat", (route) =>
    route.fulfill({
      status: 200,
      headers: { "content-type": "text/event-stream" },
      body,
    }),
  );
}

test("renders the model's Markdown reply, code blocks highlighted", async ({ page }) => {
  const id = await seed(page, PLATE);
  await stubTurn(page);
  await open(page, id);

  await page.getByPlaceholder(/Describe a part/).fill("a plate");
  await page.getByRole("button", { name: "Build", exact: true }).click();

  // Markdown, not its punctuation: a heading, bold, a list, a link, a table.
  await expect(page.getByRole("heading", { name: "The plate" })).toBeVisible();
  await expect(page.getByText("four", { exact: true })).toHaveCSS("font-weight", "600");
  await expect(page.getByRole("listitem").filter({ hasText: "5 mm rounds" })).toBeVisible();
  await expect(page.getByRole("link", { name: "docs" })).toHaveAttribute("href", "https://example.com/docs");
  await expect(page.getByRole("cell", { name: "plate" })).toBeVisible();
  await expect(page.locator("main").getByText("**", { exact: false })).toHaveCount(0);

  // The fenced program is colored: its keyword, string and comment differ.
  const fenced = page.locator("pre code").filter({ hasText: "def plate" });
  await expect(fenced).toBeVisible();
  // Shiki loads after first paint; the block is plain text until then.
  const colored = fenced.locator("span");
  await expect.poll(async () => new Set(await colored.evaluateAll((els) => els.map((el) => getComputedStyle(el).color))).size).toBeGreaterThan(2);
});

test("a turn shows its thinking, its tool calls and the build after a step", async ({ page }) => {
  const id = await seed(page, PLATE);
  await stubTurn(page);
  await open(page, id);

  await page.getByPlaceholder(/Describe a part/).fill("a plate");
  await page.getByRole("button", { name: "Build", exact: true }).click();

  // The thinking is there, folded away once it is done, and opens on a click.
  const thought = page.getByRole("button", { name: /Thought/ });
  await expect(thought).toBeVisible();
  await expect(page.getByText("Four holes, inset 8 mm.")).toBeHidden();
  await thought.click();
  await expect(page.getByText("Four holes, inset 8 mm.")).toBeVisible();

  // The tool call is a card that says what it did without being opened, and
  // carries the arguments and the result when it is.
  // Led by what it did in words; the tool's own name is there for whoever opens it.
  const tool = page.getByRole("button", { name: /Wrote a file/ });
  await expect(tool).toBeVisible();
  await tool.click();
  await expect(tool.getByText("write_file")).toBeVisible();
  await expect(page.getByText("Arguments")).toBeVisible();
  await expect(page.locator("pre").filter({ hasText: "Box(80, 40, 10)" })).toBeVisible();
  // The build that followed the step is a card of its own, with the numbers that matter.
  await expect(page.getByRole("button", { name: /Built the project/ })).toBeVisible();
  await expect(page.getByText(/32 cm³ · 12 tris/)).toBeVisible();

  // A check that failed says what failed on the closed card, in red.
  const check = page.getByRole("button", { name: /Checked the motion/ });
  await expect(check).toContainText("3 of the 24 positions are wrong");
  await expect(check.getByText("3 of the 24 positions are wrong")).toHaveClass(/text-destructive/);
});

test("a build that failed is a card that says it did not build, over the error", async ({ page }) => {
  const id = await seed(page, PLATE);
  await stubTurn(
    page,
    uiStream([
      { type: "start" },
      { type: "message-metadata", messageMetadata: { turn: "turn-1", model: "test/model" } },
      { type: "tool-input-available", toolCallId: "c1", toolName: "write_file", input: { path: "main.py", content: UNBUILT } },
      { type: "tool-output-available", toolCallId: "c1", output: `Wrote ${UNBUILT.length} bytes to main.py` },
      { type: "data-build", data: { label: "write_file main.py", report: { ok: false, error: "SyntaxError: '(' was never closed, at line 4" } } },
      { type: "finish" },
    ]),
  );
  await open(page, id);
  await page.getByPlaceholder(/Describe a part/).fill("a cube");
  await page.getByRole("button", { name: "Build", exact: true }).click();
  const log = page.getByRole("log", { name: "Conversation" });
  await expect(log.getByRole("button", { name: /The project did not build/ })).toContainText("SyntaxError: '(' was never closed, at line 4");
  await expect(log.getByRole("button", { name: /Built the project/ })).toHaveCount(0);
});

/**
 * Stored conversation fixture returned by `/api/session/<id>/messages` for
 * panel restore tests (server persistence is tested in `src/agent/acp/acp.test.ts`).
 */
const STORED = [
  { id: "u1", role: "user", parts: [{ type: "text", text: "a plate" }] },
  {
    id: "a1",
    role: "assistant",
    metadata: { turn: "turn-1" },
    parts: [
      { type: "reasoning", text: "The plate is 80 long. Four holes, inset 8 mm.", state: "done" },
      { type: "text", text: REPLY.join("") },
      {
        type: "tool-write_file",
        toolCallId: "c1",
        state: "output-available",
        input: { path: "main.py", content: WRITTEN },
        output: { ok: true, volume: 32000, volumeCm3: 32, triangles: 12, bodies: 1, lines: 3 },
      },
    ],
  },
];

test("reopening a document brings its conversation back from the server", async ({ page }) => {
  const id = await seed(page, PLATE);
  await stubTurn(page);
  await page.route(`**/api/session/${id}/messages`, (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ messages: STORED }) }),
  );
  await open(page, id);

  // The thread is fetched on open — no turn needed, and nothing in this
  // browser holds it.
  await expect(page.getByText("a plate", { exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "The plate" })).toBeVisible();
  await expect(page.getByRole("button", { name: /Thought/ })).toBeVisible();
  await expect(page.getByRole("button", { name: /Wrote a file/ })).toBeVisible();
  expect(await page.evaluate((key) => localStorage.getItem(key), `${ID}.chat.${id}`)).toBeNull();

  // And again after a reload, for the same reason.
  await page.reload();
  await page.waitForFunction(() => (window as any).__viewport?.shown != null);
  await expect(page.getByRole("button", { name: /Wrote a file/ })).toBeVisible();
});

test("words typed in the message box and not sent stay with their document in this browser until they are sent", async ({ page }) => {
  const id = await seed(page, PLATE);
  const other = await seed(page, PLATE);
  await stubTurn(page);
  await open(page, id);
  const box = page.getByPlaceholder(/Describe a part/);
  await box.fill("make it 5 mm thicker");
  await page.reload();
  await expect(box).toHaveValue("make it 5 mm thicker");
  // Another document's box is its own, and going back finds them.
  await open(page, other);
  await expect(box).toHaveValue("");
  await open(page, id);
  await expect(box).toHaveValue("make it 5 mm thicker");
  // Sent, they are kept nowhere in this browser: the conversation is the server's.
  await page.getByRole("button", { name: "Build", exact: true }).click();
  await expect(page.getByRole("heading", { name: "The plate" })).toBeVisible();
  await open(page, id);
  await expect(box).toHaveValue("");
  expect(await page.evaluate((keys) => keys.map((k) => localStorage.getItem(k)), [`${ID}.draft.${id}`, `${ID}.chat.${id}`])).toEqual([null, null]);
});

test("words sent with a file still on its way into the project are kept in this browser until the message goes, for a tab that dies meanwhile", async ({ page }) => {
  const id = await seed(page, PLATE);
  let sent = 0;
  await page.route("**/api/chat", (route) => (sent++, route.abort()));
  // The upload is under way, and never ends: a slow connection, a phone putting the tab away.
  await page.route(`**/api/session/${id}/files`, (route) => (route.request().method() === "POST" ? undefined : route.fallback()));
  await open(page, id);
  const panel = page.getByRole("complementary", { name: "Conversation" });
  const box = page.getByPlaceholder(/Describe a part/);
  await box.fill("a lid for this jar, 2 mm clearance");
  await panel.locator('input[type="file"]').setInputFiles({ name: "jar.step", mimeType: "application/step", buffer: Buffer.from("ISO-10303-21;") });
  await expect(box).toHaveValue("a lid for this jar, 2 mm clearance [File #1] ");
  await box.press("Enter");
  await expect(page.getByRole("log").getByText(/Adding to the project: \[File #1\] jar\.step/)).toBeVisible();
  await expect(box).toHaveValue("");
  // The tab is put away and runs nothing more, as a phone freezes it before it discards it; a reload would let the page take the message back as it goes.
  await (await page.context().newCDPSession(page)).send("Page.setWebLifecycleState", { state: "frozen" });
  const again = await page.context().newPage();
  await open(again, id);
  await expect(again.getByPlaceholder(/Describe a part/)).toHaveValue("a lid for this jar, 2 mm clearance [File #1] ");
  expect(sent).toBe(0);
});

test("a tool call left without a result in a finished turn reads as interrupted, not running", async ({ page }) => {
  const id = await seed(page, PLATE);
  const stored = [
    STORED[0],
    { ...STORED[1], parts: [{ type: "tool-write_file", toolCallId: "c9", state: "input-available", input: { path: "main.py", content: py(`show(${block(1)})`) } }] },
  ];
  await page.route(`**/api/session/${id}/messages`, (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ messages: stored }) }));
  await open(page, id);
  await expect(page.getByText(/Interrupted before it finished/)).toBeVisible();
  await expect(page.getByLabel("interrupted")).toBeVisible();
});

test("a report the agent drafted shows a scrubbed preview, asks before sending, and Dismiss removes it across reloads", async ({ page }) => {
  const id = await seed(page, PLATE);
  // The report as the reports API keeps it, drafted locally until the person clicks Send report.
  const filed = await page.request.post("/api/reports", {
    data: { kind: "bug", title: `A Hebrew label comes out reversed (${id})`, happened: "The letters read left to right.", said: '"the label reads backwards"', repro: 'text("שלום") one letter at a time.', door: "app", document: { id, version: 1 }, turn: "turn-1", by: { harness: NAME, model: "local-proxy/claude-opus-5-5", effort: "medium" } },
  });
  expect(filed.status()).toBe(201);
  const { report } = await filed.json();
  const stored = [STORED[0], { id: "a1", role: "assistant", metadata: { turn: "turn-1" }, parts: [{ type: "tool-report_issue", toolCallId: "r1", state: "output-available", input: {}, output: { ok: true, text: `Drafted report ${report.id}.`, report } }] }];
  await page.route(`**/api/session/${id}/messages`, (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ messages: stored }) }));
  await open(page, id);

  const card = page.getByRole("region", { name: `Report: ${report.title}` });
  await expect(card).toContainText(`Draft report: ${report.title}`);
  await expect(card).toContainText("Bug, saved locally — not sent until you click Send report.");
  await expect(card.getByText('"the label reads backwards"')).toBeVisible();
  await expect(card.getByText(`${NAME} · local-proxy/claude-opus-5-5 · medium`, { exact: false })).toBeVisible();
  await expect(card.getByText("via app", { exact: false })).toBeVisible();

  // A transient 503 from the desktop front restarting does NOT offer the public GitHub fallback.
  await page.route(`**/api/reports/${report.id}`, (route) =>
    route.request().method() === "POST"
      ? route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ updating: true }) })
      : route.continue(),
  );
  await card.getByRole("button", { name: "Send report", exact: true }).click();
  await expect(card).toContainText("Could not send report: the reports API answered 503");
  await expect(card.getByRole("link", { name: /Open public GitHub issue instead/ })).toHaveCount(0);
  await page.unroute(`**/api/reports/${report.id}`);

  // No desktop app started this server (503 with NO_RECEIVER): clicking Send report tells the person honestly and offers a public GitHub fallback without leaking the raw user quote.
  await card.getByRole("button", { name: "Send report", exact: true }).click();
  await expect(card).toContainText("Could not send report: This build has no report receiver configured.");
  const fallback = card.getByRole("link", { name: /Open public GitHub issue instead/ });
  await expect(fallback).toBeVisible();
  const fallbackHref = await fallback.getAttribute("href");
  expect(fallbackHref).toContain("/issues/new?");
  expect(fallbackHref).toContain("template=bug.yml");
  expect(fallbackHref).not.toContain("backwards");

  await card.getByRole("button", { name: "Dismiss", exact: true }).click();
  await expect(card.getByText(`Dismissed: ${report.title}`)).toBeVisible();
  await expect(card).toContainText("Dismissed: never sent.");
  expect((await page.request.get(`/api/reports/${report.id}`)).status()).toBe(404);

  await page.reload();
  await expect(card.getByText(`Dismissed: ${report.title}`)).toBeVisible();
  await expect(card.getByRole("button", { name: "Send report", exact: true })).toHaveCount(0);
  await expect(card.getByRole("button", { name: "Dismiss", exact: true })).toHaveCount(0);
});

test("sending a drafted report privately shows its reference ID, copy feedback, and pre-filled GitHub follow-up in both the card and standalone page", async ({ page }) => {
  const id = await seed(page, PLATE);
  const report = {
    id: "11111111-2222-4333-8444-555555555555",
    at: Date.now(),
    kind: "bug",
    title: "Hebrew text comes out reversed",
    happened: "Letters read left to right instead of right to left.",
    said: '"my private project label reads backwards"',
    repro: 'text("שלום") on a plate; build.',
    door: "app",
    outgoing: "draft",
    by: { harness: NAME, model: "local-proxy/claude-opus-5-5", effort: "medium" },
  };
  const meta = { version: "0.4.2", system: "linux-x64" };
  const preview = {
    title: report.title,
    happened: report.happened,
    said: report.said,
    repro: report.repro,
    by: `${NAME} · local-proxy/claude-opus-5-5 · medium`,
  };
  const githubFor = (sent: boolean) => ({
    issues: "https://github.com/example/app/issues",
    issue: `https://github.com/example/app/issues/new?template=bug.yml&title=${encodeURIComponent(report.title)}&version=0.4.2&system=Linux&came=${encodeURIComponent(sent ? `${report.happened}\n\nPrivate report reference: ${report.id}` : report.happened)}`,
  });
  let state: "draft" | "sent" | "withdrawn" = "draft";

  await page.route(`**/api/reports/${report.id}`, async (route) => {
    const method = route.request().method();
    if (method === "GET") {
      if (state === "withdrawn") return route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ ok: false, error: "not found", state: "withdrawn" }) });
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, report: { ...report, outgoing: state }, meta, preview, github: githubFor(state === "sent") }) });
    }
    if (method === "POST") {
      state = "sent";
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, report: { ...report, outgoing: "sent" }, meta, preview, github: githubFor(true) }) });
    }
    if (method === "DELETE") {
      state = "withdrawn";
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true }) });
    }
    return route.continue();
  });

  const stored = [STORED[0], { id: "a1", role: "assistant", metadata: { turn: "turn-1" }, parts: [{ type: "tool-report_issue", toolCallId: "r1", state: "output-available", input: {}, output: { ok: true, text: `Drafted report ${report.id}.`, report } }] }];
  await page.route(`**/api/session/${id}/messages`, (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ messages: stored }) }));
  await open(page, id);

  const card = page.getByRole("region", { name: `Report: ${report.title}` });
  await card.getByRole("button", { name: "Send report", exact: true }).click();
  await expect(card).toContainText(`Sent: ${report.title}`);
  await expect(card).toContainText("Reference 11111111");
  await expect(card).toContainText("GitHub issues are public. Withdraw deletes only the private report.");

  // When clipboard access is blocked, CopyButton surfaces "Copy failed" instead of failing silently.
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: () => Promise.reject(new Error("blocked")) } });
    document.execCommand = () => false;
  });
  await card.getByRole("button", { name: "Copy ID", exact: true }).click();
  await expect(card.getByRole("button", { name: "Copy failed", exact: true })).toBeVisible();

  // When clipboard works, CopyButton copies the full UUID and announces "Copied".
  await page.evaluate(() => {
    const win = window as unknown as { __copied?: string };
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          win.__copied = text;
        },
      },
    });
  });
  await card.getByRole("button", { name: "Copy failed", exact: true }).click();
  await expect(card.getByRole("button", { name: "Copied", exact: true })).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as { __copied?: string }).__copied)).toBe(report.id);

  const githubLink = card.getByRole("link", { name: /Open on GitHub/ });
  await expect(githubLink).toBeVisible();
  const href = new URL((await githubLink.getAttribute("href"))!);
  expect(href.pathname).toMatch(/\/issues\/new$/);
  expect(href.searchParams.get("template")).toBe("bug.yml");
  expect(href.searchParams.get("title")).toBe(report.title);
  expect(href.searchParams.get("came")).toContain(`Private report reference: ${report.id}`);
  expect(href.searchParams.get("version")).toBe("0.4.2");
  expect(href.searchParams.get("system")).toBe("Linux");
  expect(href.toString()).not.toContain("my private project");

  // The standalone /reports/:id review page shows the same sent receipt, GitHub link, and Withdraw flow.
  await page.goto(`/reports/${report.id}`);
  await expect(page.getByText(`Sent: ${report.title}`)).toBeVisible();
  await expect(page.getByText("Reference 11111111")).toBeVisible();
  await expect(page.getByRole("link", { name: /Open on GitHub/ })).toHaveAttribute("href", githubFor(true).issue);
  await expect(page.getByRole("link", { name: "Browse issues", exact: true })).toHaveAttribute("href", githubFor(true).issues);

  await page.getByRole("button", { name: "Withdraw", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Withdrawn", exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: /Open on GitHub/ })).toHaveCount(0);
});

/**
 * Browser screenshot tool output with media hash (@platform/agent/media.ts) and
 * source page metadata.
 */
const SHOT = "5d".repeat(32);
const SCREENSHOT = {
  ok: true,
  result: "Took a screenshot of the current page's viewport.\n(1 image returned. The picture is shown to you as an image right after this step — look at it there, not here.)",
  pictures: [{ hash: SHOT, mediaType: "image/png" }],
  page: { url: "https://maker.example/m3", title: "M3 (ISO 4762) datasheet" },
};

test("what the browser saw is on the screenshot's card under the page's title and address, opens full size, and is there after a reload", async ({ page }) => {
  const id = await seed(page, PLATE);
  await page.route(`**/api/session/${id}/media/${SHOT}*`, (route) => route.fulfill({ status: 200, contentType: "image/png", body: PNG }));
  await page.route("**/api/chat", (route) =>
    route.fulfill({
      status: 200,
      headers: { "content-type": "text/event-stream" },
      body: uiStream([
        { type: "start" },
        { type: "message-metadata", messageMetadata: { turn: "turn-1", model: "test/model" } },
        { type: "tool-input-available", toolCallId: "s1", toolName: "chrome-devtools_take_screenshot", input: {} },
        { type: "tool-output-available", toolCallId: "s1", output: SCREENSHOT },
        { type: "text-start", id: "t1" },
        { type: "text-delta", id: "t1", delta: "The datasheet is behind a cookie wall." },
        { type: "text-end", id: "t1" },
        { type: "finish" },
      ]),
    }),
  );
  await open(page, id);
  await page.getByPlaceholder(/Describe a part/).fill("read the M3 datasheet");
  await page.getByRole("button", { name: "Build", exact: true }).click();

  const seen = async () => {
    // On the card, closed: the picture from the conversation's media, under the page it is of.
    const picture = page.getByRole("button", { name: "Open the picture full size: M3 (ISO 4762) datasheet" });
    await expect(picture.locator("img")).toHaveAttribute("src", `/api/session/${id}/media/${SHOT}?type=image%2Fpng`);
    await expect.poll(() => picture.locator("img").evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(1);
    await expect(page.getByText("M3 (ISO 4762) datasheet", { exact: true })).toBeVisible();
    await expect(page.getByRole("link", { name: "https://maker.example/m3" })).toHaveAttribute("href", "https://maker.example/m3");
    // Opened, the picture full size over the page; Escape closes it.
    await picture.click();
    const full = page.getByRole("dialog", { name: "M3 (ISO 4762) datasheet" });
    await expect(full.locator("img")).toHaveAttribute("src", `/api/session/${id}/media/${SHOT}?type=image%2Fpng`);
    await page.keyboard.press("Escape");
    await expect(full).toBeHidden();
  };
  await seen();

  // Read back from the document's thread after a reload, the same.
  const stored = [
    { id: "u1", role: "user", parts: [{ type: "text", text: "read the M3 datasheet" }] },
    { id: "a1", role: "assistant", metadata: { turn: "turn-1" }, parts: [{ type: "tool-chrome-devtools_take_screenshot", toolCallId: "s1", state: "output-available", input: {}, output: SCREENSHOT }, { type: "text", text: "The datasheet is behind a cookie wall." }] },
  ];
  await page.route(`**/api/session/${id}/messages`, (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ messages: stored }) }));
  await page.reload();
  await page.waitForFunction(() => (window as any).__viewport?.shown != null);
  await seen();
});

test("a coding agent's calls read plainly: the MCP server's own tools by what they did, its own by what they do, a check that failed in red, the picture a build returned, and the measuring sheet's card", async ({ page }) => {
  const id = await seed(page, PLATE);
  await page.route(`**/api/session/${id}/media/${SHOT}*`, (route) => route.fulfill({ status: 200, contentType: "image/png", body: PNG }));
  // A Claude Code turn as read back by @platform/agent/acp/history.ts: calls to the app's MCP server normalized to app tool names.
  const call = (toolCallId: string, toolName: string, input: object, output: object) => ({ type: "dynamic-tool", toolCallId, toolName, state: "output-available", input: { document: id, ...input }, output });
  const stored = [
    { id: "u1", role: "user", parts: [{ type: "text", text: "a rim gauge" }] },
    {
      id: "a1",
      role: "assistant",
      metadata: { turn: "turn-1" },
      parts: [
        call("c1", "open_document", {}, { ok: true, document: id, url: `http://localhost/?session=${id}`, title: "Rim gauge", lines: 3, rendered: true, versions: 2, report: { ok: true, build: "b1", volume: 32000 } }),
        call("c2", "set_title", { title: "Rim gauge" }, { ok: true, title: "Rim gauge" }),
        call("c3", "build_project", {}, { text: "built version 3 — ok\nvolume 32000 mm³ (32 cm³)", pictures: [{ hash: SHOT, mediaType: "image/png" }] }),
        call("c4", "check_print", {}, { text: "check_print: 2 faults\n- a wall 0.3 mm thin at (4, 0, 2)", ok: false }),
        call("c5", "measure", { title: "Rim", steps: [{ id: "rim", title: "Across the rim" }] }, { text: `Measuring sheet 1, "Rim", is open with 1 step: /measure/${id}?sheet=1`, ok: true, waits: true }),
        // Tools of the agent's own, as Antigravity and Codex say them (history.ts `described`): by a name or by what the call does alone, with its kind.
        { ...call("c6", "run_command", { CommandLine: "ls -la" }, { text: "Command exited with code 0.\n\nCommand output:\nmain.py" }), title: "ls -la", kind: "execute" },
        { ...call("c7", "write_file", { Path: "/w/main.py", Content: "show(Box(1, 1, 1))" }, { text: "" }), title: "main.py", kind: "edit" },
        { ...call("c8", "git status --short", {}, { text: " M main.py" }), title: "git status --short", kind: "execute" },
        { ...call("c9", 'jq -r ".a_b" in-file.json', {}, { text: "1" }), title: 'jq -r ".a_b" in-file.json' },
        { type: "dynamic-tool", toolCallId: "c10", toolName: "build_project", state: "output-error", input: { document: id }, errorText: "the build did not build\nerror: TypeError: sweep() got an unexpected keyword argument 'frenet'\nnext: fix the error above, then build_project." },
        call("c11", "check_params", {}, { text: "Swept 24 parameters in 88 renders; 3 problems:\n- embed changes nothing", ok: false }),
        call("c12", "library_docs", { query: "fit" }, { text: "fit(gap, moving=False) — function, build123d (from build123d import *)" }),
      ],
    },
  ];
  await page.route(`**/api/session/${id}/messages`, (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ messages: stored }) }));
  // The desktop app's launcher, which opens the phone's door the card asks for (apps/product/desktop/phone.ts), stood in for.
  const link = `http://192.168.1.23:50123/measure/${id}?key=${"k".repeat(24)}`;
  let door = false;
  await page.route(/\/api\/desktop\/phone\?/, (route) => {
    door ||= route.request().method() === "POST";
    return route.fulfill({ json: { open: door ? { address: "192.168.1.23", link, used: false, until: Date.now() + 900_000 } : null } });
  });
  await open(page, id);
  const log = page.getByRole("log", { name: "Conversation" });
  // Consecutive routine tool calls fold into compact step groups and expand to their individual cards on click.
  const firstGroup = log.getByRole("button", { name: /^2 steps/ });
  await expect(firstGroup).toContainText("Opened the document, Named the document");
  await expect(log.getByRole("button", { name: /^Opened the document/ })).toBeHidden();
  await firstGroup.click();
  await expect(log.getByRole("button", { name: /^Opened the document/ })).toContainText("“Rim gauge” · version 2");
  await expect(log.getByRole("button", { name: /^Named the document/ })).toContainText("“Rim gauge”");
  await expect(log).not.toContainText('{"ok"');
  // A check that found faults stays prominent and red.
  await expect(log.getByRole("button", { name: /Checked the print/ }).getByText("check_print: 2 faults")).toHaveClass(/text-destructive/);
  // The picture the build returned stays prominent on its card.
  await expect(log.getByRole("button", { name: /Built the project/ })).toContainText("built version 3 — ok");
  await expect(log.getByRole("button", { name: "Open the picture full size: What the tool returned" }).locator("img")).toHaveAttribute("src", `/api/session/${id}/media/${SHOT}?type=image%2Fpng`);
  // Its own routine tools fold into a 4-step group and reveal each command or file when opened.
  const secondGroup = log.getByRole("button", { name: /^4 steps/ });
  await expect(secondGroup).toContainText("Ran a command ×2");
  await secondGroup.click();
  await expect(log.getByRole("button", { name: /^Ran a command/ }).first()).toContainText("ls -la");
  await expect(log.getByRole("button", { name: /^Ran a command/ }).last()).toContainText("git status --short");
  await expect(log.getByRole("button", { name: /^Wrote a file/ })).toContainText("main.py");
  await expect(log.getByRole("button", { name: /^jq -r ".a_b" in-file\.json/ })).toBeVisible();
  // A build that failed says its error, not the line over it nor what the agent is told next; a check's line that opens a list has no colon left over; a lookup says what was looked up.
  const failed = log.getByRole("button", { name: /^The project did not build/ });
  await expect(failed).toContainText("TypeError: sweep() got an unexpected keyword argument 'frenet'");
  await expect(failed).not.toContainText(/the build did not build|next:/);
  await expect(log.getByRole("button", { name: /^Checked the parameter ranges/ })).toHaveText(/3 problems$/);
  await expect(log.getByRole("button", { name: /^Looked up a library/ })).toHaveText(/fit$/);
  // The sheet it opened is the measuring sheet's own card, with the way to it.
  const sheet = log.getByRole("region", { name: "A measuring sheet" });
  await expect(sheet).toContainText("Rim · 1 step");
  await expect(sheet.getByRole("button", { name: "Open the measuring sheet" })).toBeVisible();
  // And on the desktop app a way to it on the phone: the door's link drawn as a code, and written out.
  await sheet.getByRole("button", { name: "Open on my phone" }).click();
  const phone = sheet.getByRole("region", { name: "On your phone" });
  await expect(phone.getByRole("img", { name: "A code to scan with your phone" })).toBeVisible();
  await expect(phone).toContainText(link);
  await expect(phone).toContainText("Open at 192.168.1.23 until the sheet is done");
});

/**
 * A part's conversations as the server keeps them, stood in for here: each
 * one's messages, the one going on, the list the menu reads and what it
 * asks (new, open), and each turn the page sends, answered and kept in the
 * conversation going on as it was sent, as the harness keeps it, or refused
 * where it names one that no longer goes on. For every page given, as one
 * server answers every tab; a change of the one going on is told every tab
 * as the server tells it, by a write of the document, whose change event
 * each hears — but for one made with `quietly`, which no tab hears of.
 */
async function conversationsServer(pages: Page | Page[], id: string, first: object[]) {
  // A copy: the turns sent are kept in it, and `first` is other tests' too.
  const said: Record<string, Array<{ id: string; role: string; parts: Array<{ type: string; text?: string }>; metadata?: object }>> = { "": [...first] as never };
  const started: Record<string, number> = { "": Date.now() - 60_000 };
  let current = "";
  const sent: Array<{ conversation: string; text: string }> = [];
  const list = () =>
    Object.keys(said)
      .map((c) => {
        const asked = said[c]!.find((m) => m.role === "user")?.parts.find((p) => p.type === "text")?.text;
        return { id: c, current: c === current, startedAt: started[c]!, ...(asked ? { asked } : {}), turns: said[c]!.filter((m) => m.role === "user").length };
      })
      .sort((a, b) => b.startedAt - a.startedAt);
  const json = (body: object) => ({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  const all = Array.isArray(pages) ? pages : [pages];
  /** The one going on changed: a new one, or one gone back to. */
  const change = (asked: { do: string; id?: string }) => {
    if (asked.do === "new" && said[current]!.length) {
      current = `c${Object.keys(said).length}`;
      said[current] = [];
      started[current] = Date.now();
    } else if (asked.do === "open" && asked.id !== undefined) current = asked.id;
  };
  /** A write of the document, which every tab's change events tell it of. */
  const told = () => all[0]!.request.post(`/api/session/${id}/document`, { data: { op: "title", title: `Plate ${Object.keys(said).length}.${current}` } });
  for (const page of all) {
    await page.route(`**/api/session/${id}/messages`, (route) => route.fulfill(json({ messages: said[current], conversation: current })));
    await page.route(`**/api/session/${id}/conversations`, async (route) => {
      if (route.request().method() === "GET") return route.fulfill(json({ conversations: list() }));
      change(route.request().postDataJSON() as { do: string; id?: string });
      await told();
      return route.fulfill(json({ ok: true, conversations: list() }));
    });
    await page.route("**/api/chat", (route) => chat(route));
  }
  const chat = (route: Parameters<Parameters<Page["route"]>[1]>[0]) => {
    const body = route.request().postDataJSON() as { conversation?: string; messages: Array<{ id: string; role: string; parts: Array<{ type: string; text?: string }> }> };
    const text = body.messages.at(-1)!.parts.find((p) => p.type === "text")?.text ?? "";
    if (body.conversation !== undefined && body.conversation !== current)
      return route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "Not sent: another tab changed this part's conversation while you wrote. Your message is back in the box.", conversation: current }) });
    sent.push({ conversation: current, text });
    const answer = `Done: ${text}.`;
    said[current]!.push(body.messages.at(-1)!, { id: `a-${sent.length}`, role: "assistant", parts: [{ type: "text", text: answer }], metadata: { turn: `turn-${sent.length}` } });
    return route.fulfill({
      status: 200,
      headers: { "content-type": "text/event-stream" },
      body: uiStream([{ type: "start" }, { type: "message-metadata", messageMetadata: { turn: `turn-${sent.length}` } }, { type: "text-start", id: "t1" }, { type: "text-delta", id: "t1", delta: answer }, { type: "text-end", id: "t1" }, { type: "finish" }]),
    });
  };
  return { sent, now: () => current, quietly: change };
}

test("a part has several conversations: a new one starts with nothing said, the earlier one is kept in the header's menu to go back to, and a turn in each is that conversation's", async ({ page }) => {
  const id = await seed(page, PLATE);
  const server = await conversationsServer(page, id, STORED);
  await open(page, id);
  const log = page.getByRole("log", { name: "Conversation" });
  const box = page.getByRole("textbox", { name: "Message to the model" });
  const menu = () => page.getByRole("complementary", { name: "Conversation" }).getByRole("button", { name: "Conversation", exact: true });
  await expect(log.getByText("a plate", { exact: true })).toBeVisible();

  // A new one: nothing said in it, the plate's kept.
  await menu().click();
  // Offered once the list says something was said in this one.
  await expect(page.getByRole("menuitem", { name: "New conversation" })).toBeEnabled();
  await page.getByRole("menuitem", { name: "New conversation" }).click();
  await expect(log.getByText("a plate", { exact: true })).toBeHidden();
  await box.fill("a lid instead");
  await box.press("Enter");
  await expect(log.getByText("Done: a lid instead.")).toBeVisible();

  // The menu lists both by their first words, the one going on checked; going back reads the plate's back, without the lid's.
  await menu().click();
  await expect(page.getByRole("menuitem", { name: /a lid instead/ })).toHaveAttribute("aria-current", "true");
  await page.getByRole("menuitem", { name: /^a plate/ }).click();
  await expect(log.getByText("a plate", { exact: true })).toBeVisible();
  await expect(log.getByText("a lid instead")).toBeHidden();
  await box.fill("make it taller");
  await box.press("Enter");
  await expect(log.getByText("Done: make it taller.")).toBeVisible();
  expect(server.sent).toEqual([
    { conversation: "c1", text: "a lid instead" },
    { conversation: "", text: "make it taller" },
  ]);

  // Reopened, the page shows the one going on; and /clear starts a new one, sending nothing to the model.
  await page.reload();
  await expect(log.getByText("Done: make it taller.")).toBeVisible();
  await box.fill("/clea");
  await expect(page.getByRole("option", { name: /^\/clear/ })).toBeVisible();
  await box.press("Enter");
  await expect(log.getByText("Done: make it taller.")).toBeHidden();
  await expect(box).toHaveValue("");
  expect(server.now()).toBe("c2");
  expect(server.sent).toHaveLength(2);
  await menu().click();
  await expect(page.getByRole("menuitem", { name: "New conversation" })).toBeDisabled();
});

test("a change of the conversation in one tab is every tab's at once, and a message written in one that no longer goes on is refused and given back, not sent into another", async ({ page, context }) => {
  const id = await seed(page, PLATE);
  const other = await context.newPage();
  const server = await conversationsServer([page, other], id, STORED);
  await open(page, id);
  await open(other, id);
  const logOf = (p: Page) => p.getByRole("log", { name: "Conversation" });
  await expect(logOf(other).getByText("a plate", { exact: true })).toBeVisible();

  // A new one started in this tab: the other's transcript is it as it is made, nothing said.
  await page.getByRole("complementary", { name: "Conversation" }).getByRole("button", { name: "Conversation", exact: true }).click();
  await expect(page.getByRole("menuitem", { name: "New conversation" })).toBeEnabled();
  await page.getByRole("menuitem", { name: "New conversation" }).click();
  await expect(logOf(page).getByText("a plate", { exact: true })).toBeHidden();
  await expect(logOf(other).getByText("a plate", { exact: true })).toBeHidden();

  // Gone back to the plate's where no tab hears of it before the other sends: that message is refused, the other shows the plate's, and the words are back in its box.
  server.quietly({ do: "open", id: "" });
  const box = other.getByRole("textbox", { name: "Message to the model" });
  await box.fill("a lid instead");
  await box.press("Enter");
  await expect(logOf(other).getByText(/Not sent: another tab changed this part's conversation/)).toBeVisible();
  await expect(logOf(other).getByText("a plate", { exact: true })).toBeVisible();
  await expect(box).toHaveValue("a lid instead");
  await expect(other.getByRole("button", { name: "Resume the build" })).toHaveCount(0);
  expect(server.sent).toEqual([]);
  // Sent again, it is the plate's.
  await box.press("Enter");
  await expect(logOf(other).getByText("Done: a lid instead.")).toBeVisible();
  expect(server.sent).toEqual([{ conversation: "", text: "a lid instead" }]);
});

test("on a phone the Chat tab has the conversation's menu: a new conversation, and the earlier ones", async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 375, height: 667 }, isMobile: true, hasTouch: true });
  const page = await context.newPage();
  const id = await seed(page, PLATE);
  await conversationsServer(page, id, STORED);
  await open(page, id);
  await page.getByRole("navigation", { name: "Views" }).getByRole("tab", { name: "Chat" }).tap();
  const menu = page.getByRole("complementary", { name: "Conversation" }).getByRole("button", { name: "Conversation", exact: true });
  await menu.tap();
  await expect(page.getByRole("menuitem", { name: "New conversation" })).toBeEnabled();
  await page.getByRole("menuitem", { name: "New conversation" }).tap();
  const log = page.getByRole("log", { name: "Conversation" });
  await expect(log.getByText("a plate", { exact: true })).toBeHidden();
  await menu.tap();
  await page.getByRole("menuitem", { name: /^a plate/ }).tap();
  await expect(log.getByText("a plate", { exact: true })).toBeVisible();
  await page.unrouteAll({ behavior: "wait" });
  await context.close();
});

test("a command runs what its button does in place of a message, and /adversarial-review sends the words after it with the review", async ({ page }) => {
  const id = await seed(page, PLATE);
  const sent: Array<{ asked?: unknown; messages: Array<{ parts: Array<{ type: string; text?: string }> }> }> = [];
  await page.route("**/api/chat", (route) => {
    sent.push(route.request().postDataJSON());
    return route.fulfill({ status: 200, headers: { "content-type": "text/event-stream" }, body: uiStream([{ type: "start" }, { type: "finish" }]) });
  });
  await open(page, id);
  const box = page.getByRole("textbox", { name: "Message to the model" });
  const commands = page.getByRole("listbox", { name: "Commands" });

  // Offered while its button would do it: a built part exports, and one version has nothing to undo.
  await box.fill("/");
  await expect(commands.getByRole("option", { name: /^\/stl/ })).toBeVisible();
  await expect(commands.getByRole("option", { name: /^\/undo/ })).toHaveCount(0);

  // Tab completes the name, Enter runs it.
  await box.fill("/pr");
  await box.press("Tab");
  await expect(box).toHaveValue("/print");
  await box.press("Enter");
  await expect(inspector(page).getByRole("tab", { name: "Print" })).toHaveAttribute("aria-selected", "true");
  await expect(box).toHaveValue("");

  await box.fill("/stl");
  const download = page.waitForEvent("download");
  await box.press("Enter");
  expect((await download).suggestedFilename()).toMatch(/ v1\.stl$/);

  await box.fill("/adversarial-review the lid fit");
  await box.press("Enter");
  await expect.poll(() => sent.length).toBe(1);
  // The words go as the message; the server makes them the review's focus (agent.ts forModel).
  expect(sent[0].asked).toEqual({ review: true });
  expect(sent[0].messages.flatMap((m) => m.parts).filter((p) => p.type === "text").map((p) => p.text)).toEqual(["the lid fit"]);
  await expect(page.getByRole("log", { name: "Conversation" }).getByText("Adversarial review of version #1: the lid fit")).toBeVisible();
});

test("an answer is copied or kept in a note whole, as the Markdown it was written in, without the progress said on the way", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const id = await seed(page, PLATE);
  const [text, tool] = STORED[1].parts.slice(1);
  const stored = [STORED[0], { ...STORED[1], parts: [{ type: "text", text: "Writing the plate now." }, tool, text] }];
  await page.route(`**/api/session/${id}/messages`, (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ messages: stored }) }));
  await open(page, id);
  const written = REPLY.join("").trim();

  await page.getByRole("button", { name: "Copy", exact: true }).click();
  await expect(page.getByRole("button", { name: "Copied" })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(written);

  await page.getByTitle("Keep this answer in a note among the project's files").click();
  await page.getByRole("menuitem", { name: /^New note/ }).click();
  await expect(page.getByRole("status").filter({ hasText: "Saved to notes/the-plate-it-has-four-holes.md" })).toBeVisible();
  expect(await page.request.get(`/api/session/${id}/file?path=notes/the-plate-it-has-four-holes.md`).then((r) => r.text())).toMatch(new RegExp(`^${written.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\n\\n— agent, \\d+ \\w{3} \\d{4} \\d\\d:\\d\\d\\n$`));

  // Open shows it in Files, its table a table again.
  await page.getByRole("button", { name: "Open" }).click();
  await expect(page.getByTestId("file-view").locator("table")).toBeVisible();
});

/** A turn's record as /turns gives it, with what the server looks up of its model: its short name, window and list price. */
const RECORD = {
  turn: "turn-1",
  model: "anthropic/claude-sonnet-5",
  startedAt: Date.now() - 42_000,
  endedAt: Date.now() - 10_000,
  state: "completed",
  usage: { inputTokens: 45_200, outputTokens: 3_100, cacheReadTokens: 20_000, cacheWriteTokens: 0, reasoningTokens: 900 },
  renderMs: 1200,
  sweepMs: 800,
  name: "claude-sonnet-5",
  window: 1_000_000,
  price: { rows: [{ label: "Input", tokens: 25_200, usd: 0.0756 }, { label: "Cache read", tokens: 20_000, usd: 0.006 }, { label: "Output", tokens: 2_200, usd: 0.033 }, { label: "Reasoning", tokens: 900, usd: 0.0135 }], models: [{ name: "claude-sonnet-5", usd: 0.1281 }], usd: 0.1281 },
};

test("an answer carries a gauge of its turn's window and tokens, their list price, which a subscription paid, and each model's share where several ran it", async ({ page }) => {
  const id = await seed(page, PLATE);
  await page.route(`**/api/session/${id}/messages`, (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ messages: STORED }) }));
  await page.route(`**/api/session/${id}/turns`, (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ turns: [RECORD] }) }));
  await open(page, id);
  const gauge = page.getByTestId("usage-line");
  await expect(gauge).toHaveText(/%/);
  // Beside it, how long the turn took.
  await expect(page.getByTestId("turn-progress")).toHaveText("· 32 s");
  await gauge.hover();
  // The maker's price, marked as not what was paid.
  await expect(page.getByText("List price · paid by subscription")).toBeVisible();
  await expect(page.getByText("$0.128", { exact: true })).toBeVisible();
  // One model ran it: the line names it, and the card has no share of it.
  await expect(page.getByTestId("usage-card")).not.toContainText("claude-sonnet-5");
  // The document's total, under the composer in the conversation rail: a list price too.
  await page.getByTestId("usage-totals").click();
  await expect(page.getByText("1 turn · 45.2k tokens in · 3.1k out · $0.128 at list price · rendering 2 s")).toBeVisible();
  await page.keyboard.press("Escape");

  // A coding agent's turn that a subagent's model ran a part of: each model with its share.
  await page.unroute(`**/api/session/${id}/turns`);
  const shared = { ...RECORD.price, models: [{ name: "claude-opus-5-5", usd: 0.1201 }, { name: "claude-haiku-4-5", usd: 0.008 }] };
  await page.route(`**/api/session/${id}/turns`, (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ turns: [{ ...RECORD, model: "acp/claude/opus", agent: "Claude Code", name: "claude-opus-5-5", price: shared }] }) }),
  );
  await page.reload();
  await page.getByTestId("usage-line").hover();
  await expect(page.getByTestId("usage-card")).toContainText("claude-opus-5-5$0.120");
  await expect(page.getByTestId("usage-card")).toContainText("claude-haiku-4-5$0.008");

  // A model nobody prices: its tokens, and not a word about a price.
  await page.unroute(`**/api/session/${id}/turns`);
  await page.route(`**/api/session/${id}/turns`, (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ turns: [{ ...RECORD, model: "own/newlab/vision-1", name: "vision-1", price: undefined }] }) }),
  );
  await page.reload();
  await page.getByTestId("usage-line").hover();
  await expect(page.getByTestId("usage-card")).toContainText("Input45K");
  await expect(page.getByTestId("usage-card")).not.toContainText(/price|cost/i);
});

/**
 * Whether each of `locator`'s elements reads whole: no word cut by an
 * ellipsis or broken onto a line under the rest.
 */
const whole = (locator: ReturnType<Page["locator"]>) => locator.evaluateAll((els) => els.filter((el) => el.scrollWidth > el.clientWidth || el.scrollHeight > el.clientHeight).map((el) => el.textContent));

/** The model picker's rail, its tabs by name: the favorites, then each agent's. */
const railOf = (page: Page) =>
  page
    .getByRole("dialog", { name: "Model" })
    .getByRole("tablist", { name: "Agent" })
    .getByRole("tab")
    .evaluateAll((els) => els.map((el) => el.getAttribute("aria-label")));

/** The middle of an element's box, down the page: elements on one row share it. */
const middle = async (locator: ReturnType<Page["locator"]>) => locator.evaluate((el) => Math.round(el.getBoundingClientRect().top + el.getBoundingClientRect().height / 2));

test("at the conversation's default width and in a narrow window's Chat tab, the agent, model and effort, Build, a turn's line and the answer's controls each read whole on their lines", async ({ page }) => {
  const id = await seed(page, PLATE);
  // A turn of a coding agent that changed the document: Revert beside Copy and Save to note.
  await write(page, id, PLATE.replace("length = 80", "length = 90"), { label: "longer", turn: "turn-1" });
  const sonnet = { id: "acp/opencode/local-proxy/claude-sonnet-5-5", name: "anthropic/claude-sonnet-5-5", label: "Claude Sonnet 5.5", levels: ["low"] };
  await models(page, { agents: [{ id: "acp/opencode", name: "opencode", about: "opencode on this machine.", models: [sonnet] }] });
  // Its answer after its last call, which Copy and Save to note take.
  const [thought, said, wrote] = STORED[1].parts;
  const messages = [STORED[0], { ...STORED[1], parts: [thought, wrote, said] }];
  await page.route(`**/api/session/${id}/messages`, (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ messages }) }));
  const record = { ...RECORD, model: sonnet.id, agent: "opencode", name: "claude-sonnet-5-5", effort: "low", builds: 1, endedAt: RECORD.startedAt + 14_000 };
  await page.route(`**/api/session/${id}/turns`, (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ turns: [record] }) }));

  for (const [width, tab] of [[1280, false], [580, true]] as const) {
    await page.setViewportSize({ width, height: 720 });
    await open(page, id);
    if (tab) await page.getByRole("navigation", { name: "Views" }).getByRole("tab", { name: "Chat" }).click();
    const panel = page.getByRole("complementary", { name: "Conversation" });
    const picker = panel.getByLabel("Model", { exact: true });
    await expect(picker).toHaveText("Claude Sonnet 5.5 · Low");
    await expect(picker).toHaveAttribute("title", /^opencode · /);
    expect(await whole(picker.locator("span"))).toEqual([]);
    // Build at the end of the row of + and the model.
    const row = await middle(panel.getByRole("button", { name: "Add", exact: true }));
    expect(await middle(panel.getByRole("button", { name: "Build", exact: true }))).toBe(row);

    // The turn's line in whole pieces, and a line that starts with one, not with the dot that parts it from the last.
    await expect(panel.getByTestId("turn-model")).toHaveText("· claude-sonnet-5-5 · low");
    const pieces = await panel.getByTestId("turn-model").locator("xpath=..").evaluate((line) => {
      const box = line.parentElement!.getBoundingClientRect();
      return [...line.children].map((piece) => {
        const [dot] = piece.children;
        return { text: piece.textContent!.trim(), height: piece.getBoundingClientRect().height, first: dot.getBoundingClientRect().left < box.left, dotShown: dot.getBoundingClientRect().left >= box.left };
      });
    });
    expect(pieces.map((p) => p.text)).toEqual(["· claude-sonnet-5-5 · low", "· 14 s", "· 1 build"]);
    for (const p of pieces) expect(p.height).toBe(24);
    expect(pieces[0].first).toBe(true);
    for (const p of pieces) expect(p.dotShown).toBe(!p.first);
    // Revert, Copy and Save to note, each on one line.
    const note = panel.getByTitle("Keep this answer in a note among the project's files");
    await expect(note).toHaveText("Save to note");
    expect(await whole(panel.getByRole("button", { name: /^(revert this turn|Copy)$/ }).or(note))).toEqual([]);
  }
});

/** A turn's answer on `model`, in a few words. */
const answerOn = (model: string, words: string) => uiStream([{ type: "start" }, { type: "message-metadata", messageMetadata: { turn: `turn-${model}`, model } }, { type: "text-start", id: "t1" }, { type: "text-delta", id: "t1", delta: words }, { type: "text-end", id: "t1" }, { type: "finish" }]);

test("switching coding agents in a non-empty conversation asks to start a new conversation with the other agent", async ({ page }) => {
  const id = await seed(page, PLATE);
  const sonnet = { id: "acp/opencode/local-proxy/claude-sonnet-5-5", name: "anthropic/claude-sonnet-5-5", label: "Claude Sonnet 5.5", levels: ["low"] };
  const opus = { id: "acp/claude/opus", name: "anthropic/claude-opus-5-5", label: "Claude Opus 5.5", levels: ["low", "high"] };
  await models(page, {
    agents: [
      { id: "acp/opencode", name: "opencode", about: "opencode on this machine.", models: [sonnet] },
      { id: "acp/claude", name: "Claude Code", about: "Claude Code on this machine.", models: [opus] },
    ],
  });
  const sent: Array<{ model?: string }> = [];
  await page.route("**/api/chat", (route) => {
    const body = route.request().postDataJSON() as { model?: string };
    sent.push(body);
    return route.fulfill({ status: 200, headers: { "content-type": "text/event-stream" }, body: answerOn(body.model!, `Done on ${body.model}.`) });
  });
  await open(page, id);
  const panel = page.getByRole("complementary", { name: "Conversation" });
  const picker = panel.getByLabel("Model", { exact: true });
  const box = page.locator('textarea[aria-label="Message to the model"]');
  const build = panel.getByRole("button", { name: "Build", exact: true });

  await expect(picker).toHaveText("Claude Sonnet 5.5 · Low");
  await expect(picker).toHaveAttribute("title", /^opencode · /);
  await picker.click();
  const picking = page.getByRole("dialog", { name: "Model" });
  await expect.poll(() => railOf(page)).toEqual(["Favorites", "opencode", "Claude Code"]);
  await expect(picking.getByRole("tab", { name: "opencode" })).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Escape");

  await box.fill("a plate");
  await build.click();
  await expect(panel).toContainText(`Done on ${sonnet.id}.`);
  expect(sent.map((b) => b.model)).toEqual([sonnet.id]);

  await picker.click();
  await picking.getByRole("tab", { name: "Claude Code" }).click();
  await picking.getByRole("option", { name: /Claude Opus 5\.5/ }).click();
  await picking.getByRole("button", { name: "Start a new conversation with Claude Code" }).click();
  await expect(picker).toHaveText("Claude Opus 5.5 · High");
  await box.fill("longer");
  await build.click();
  await expect(panel).toContainText(`Done on ${opus.id}.`);
  expect(sent.map((b) => b.model)).toEqual([sonnet.id, opus.id]);
});

test("with no coding agent found, a notice points to Settings' Coding agents, and Check again offers one once it is there, or says why one installed cannot be used", async ({ page }) => {
  const id = await seed(page, PLATE);
  await models(page, { agents: [] });
  await open(page, id);
  const panel = page.getByRole("complementary", { name: "Conversation" });
  const notice = panel.getByRole("note").filter({ hasText: "No AI coding agent connected yet" });
  await expect(notice).toContainText("Install or sign in to a coding agent — Claude Code, Codex, opencode, Antigravity or Hermes — on your own subscription in Settings' Coding agents.");
  await expect(panel.getByRole("note")).toHaveCount(1);
  // With nothing to offer the model button does not open, so it cannot be what looks again.
  await expect(panel.getByLabel("Model", { exact: true })).toBeDisabled();
  // Expanded by default so newcomers see instructions immediately, with a direct setup button.
  await expect(notice.getByRole("button", { name: "Set up coding agent" })).toBeVisible();
  await expect(page.locator("summary :is(button, a[href], input, select, textarea)")).toHaveCount(0);
  await expect(notice.getByText(/Install or sign in to a coding agent/)).toBeVisible();
  await notice.getByRole("button", { name: "Set up coding agent" }).click();
  await expect(page.getByRole("dialog", { name: "Settings" }).getByRole("tab", { name: /^Coding agents/ })).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Escape");
  await notice.getByRole("button", { name: "No AI coding agent connected yet" }).click();
  await expect(notice.getByText(/Install or sign in to a coding agent/)).toBeHidden();
  await notice.getByRole("button", { name: "No AI coding agent connected yet" }).click();
  await expect(notice.getByText(/Install or sign in to a coding agent/)).toBeVisible();
  await notice.getByRole("button", { name: "Check again" }).click();
  await expect(notice.getByRole("status")).toHaveText("None found yet.");

  const agents = (list: unknown[]) => page.route("**/api/agent/coding-agents", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ agents: list }) }));
  // Codex installed, whose sign-in the app cannot share: what stands in its way, in its words.
  const why = "Codex cannot use your sign-in from this app: your Codex folder (D:\\codex) is on another drive than the app's, and Windows shares a file between two folders only on one drive.";
  const codex = { id: "acp/codex", name: "Codex", about: "Codex on this machine.", models: [], problem: why };
  await page.unroute("**/api/agent/coding-agents");
  await agents([codex]);
  await notice.getByRole("button", { name: "Check again" }).click();
  await expect(notice).toContainText(why);

  // opencode installed and signed in meanwhile: the next look finds it, and Codex's tab says why it offers nothing.
  const sonnet = { id: "acp/opencode/local-proxy/claude-sonnet-5-5", name: "anthropic/claude-sonnet-5-5", label: "Claude Sonnet 5.5", levels: ["low"] };
  await page.unroute("**/api/agent/coding-agents");
  await agents([{ id: "acp/opencode", name: "opencode", about: "opencode on this machine.", models: [sonnet] }, codex]);
  await notice.getByRole("button", { name: "Check again" }).click();
  const picker = panel.getByLabel("Model", { exact: true });
  await expect(picker).toHaveText("Claude Sonnet 5.5 · Low");
  await expect(notice).toHaveCount(0);
  await picker.click();
  await page.getByRole("dialog").getByRole("tab", { name: "Codex" }).click();
  await expect(page.getByRole("dialog").getByRole("note")).toHaveText(why);
  await expect(page.getByRole("dialog").getByRole("option")).toHaveCount(0);
});

test("a turn the server lost offers Resume after a reload, and a turn running elsewhere blocks a second one", async ({ page }) => {
  const id = await seed(page, PLATE);
  await page.route(`**/api/session/${id}/messages`, (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ messages: STORED }) }));
  let turns: object[] = [{ ...RECORD, state: "interrupted", error: "The server stopped before this turn finished." }];
  await page.route(`**/api/session/${id}/turns`, (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ turns }) }));
  await open(page, id);
  await expect(page.getByRole("button", { name: "Resume the build" })).toBeVisible();

  // Another tab's turn is running: no Resume, no second send.
  turns = [{ ...RECORD, turn: "turn-2", state: "running", endedAt: undefined }];
  await page.reload();
  await page.waitForFunction(() => (window as any).__viewport?.shown != null);
  await expect(page.getByText(/The model is working on this document from another tab or window/)).toBeVisible();
  await page.getByPlaceholder(/Describe a part/).fill("another change");
  await expect(page.getByRole("button", { name: "Build", exact: true })).toBeDisabled();
  await expect(page.getByRole("button", { name: "Resume the build" })).toHaveCount(0);
});

test("a turn running on the document is followed from its live stream, and Stop from this tab stops it on the server", async ({ page }) => {
  const id = await seed(page, PLATE);
  await page.route(`**/api/session/${id}/messages`, (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ messages: STORED }) }));
  const live = { ...RECORD, turn: "turn-2", state: "running", endedAt: undefined };
  await page.route(`**/api/session/${id}/turns`, (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ turns: [RECORD, live] }) }));
  // The turn so far, as the server replays it to a tab that opens the document mid-turn; it goes on.
  await streamTurn(page, `/api/session/${id}/stream`);
  let stopped = 0;
  await page.route(`**/api/session/${id}/stop`, (route) => {
    stopped++;
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, stopped: "turn" }) });
  });
  await open(page, id);
  await page.waitForFunction(() => (window as any).__chat != null);
  await page.evaluate(() => {
    const chat = (window as any).__chat;
    chat.send({ type: "start", messageMetadata: { turn: "turn-2" } });
    chat.send({ type: "text-start", id: "t" });
    chat.send({ type: "text-delta", id: "t", delta: "Thickening the plate from another tab." });
  });
  const panel = page.getByRole("complementary", { name: "Conversation" });
  await expect(panel.getByText("Thickening the plate from another tab.")).toBeVisible();
  await expect(page.getByText(/from another tab or window/)).toHaveCount(0);
  await panel.getByRole("button", { name: "Stop" }).click();
  await expect.poll(() => stopped).toBe(1);
  await expect(page.getByText("Stopped here.", { exact: false })).toBeVisible();
});

test("Stop reads the turn to its end: the button waits, the stopped command's result and the server's word arrive, and the page adds none of its own", async ({ page }) => {
  const id = await seed(page, PLATE);
  await streamTurn(page);
  // The server answers Stop once the turn has ended, which is not at once: a command is ended and its files read first.
  let answer = () => {};
  const ended = new Promise<void>((resolve) => (answer = resolve));
  await page.route(`**/api/session/${id}/stop`, async (route) => {
    await ended;
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, stopped: "turn" }) });
  });
  await open(page, id);
  const panel = page.getByRole("complementary", { name: "Conversation" });
  await startTurn(page, "turn-s");
  await page.evaluate(() => (window as any).__chat.send({ type: "tool-input-available", toolCallId: "c1", toolName: "Bash", input: { command: "sleep 60" } }));
  await expect(panel.getByRole("button", { name: /Running a command/ })).toBeVisible();

  await panel.getByRole("button", { name: "Stop" }).click();
  // Still the turn's, until the server says it is over: the button waits, the card runs, and nothing reads as stopped.
  await expect(panel.getByRole("button", { name: "Stopping" })).toBeDisabled();
  await expect(panel.getByRole("button", { name: /Running a command/ })).toBeVisible();
  await expect(panel.getByText(/Stopped here|Interrupted/)).toHaveCount(0);

  await page.evaluate(() => {
    const chat = (window as any).__chat;
    chat.send({ type: "tool-output-available", toolCallId: "c1", output: "started\n\nThe command was stopped before it finished: the turn was stopped.\n\n(What it had written in the project by then is kept, and is not built yet.)" });
    chat.send({ type: "data-notice", data: { level: "stopped", text: "Stopped here. What was built stays in the document, and any unfinished work is kept in the workspace; Resume carries on from it." } });
    chat.send({ type: "finish" });
    chat.close();
  });
  answer();
  await expect(panel.getByRole("button", { name: /Ran a command/ })).toContainText("The command was stopped before it finished: the turn was stopped.");
  await expect(panel.getByRole("button", { name: "Build", exact: true })).toBeVisible();
  await expect(panel.getByText(/Stopped here/)).toHaveCount(1);
});

test("a Stop the server finds nothing running for marks no answer as stopped", async ({ page }) => {
  const id = await seed(page, PLATE);
  await streamTurn(page);
  await page.route(`**/api/session/${id}/stop`, (route) => route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ error: "no turn is running on this document" }) }));
  await open(page, id);
  const panel = page.getByRole("complementary", { name: "Conversation" });
  await startTurn(page, "turn-n");
  await panel.getByRole("button", { name: "Stop" }).click();
  await expect(panel.getByRole("button", { name: "Build", exact: true })).toBeVisible();
  await expect(panel.getByText(/Stopped here/)).toHaveCount(0);
});

test("Stop while the server is still admitting a message gives the message back to the box, and marks nothing", async ({ page }) => {
  const id = await seed(page, PLATE);
  // The server answers the message once the Stop has reached it, as one it stopped before its turn started.
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/api/chat", async (route) => {
    await held;
    await route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "Stopped before the turn started: nothing was done.", stopped: true }) });
  });
  await page.route(`**/api/session/${id}/stop`, (route) => (release(), route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, stopped: "admission", queued: [] }) })));
  await open(page, id);
  const panel = page.getByRole("complementary", { name: "Conversation" });
  const box = page.getByPlaceholder(/Describe a part/);
  await box.fill("a plate with four holes");
  await box.press("Enter");
  await expect(box).toHaveValue("");
  await panel.getByRole("button", { name: "Stop" }).click();
  await expect(box).toHaveValue("a plate with four holes");
  await expect(page.getByRole("log", { name: "Conversation" }).getByText("a plate with four holes")).toHaveCount(0);
  await expect(panel.getByText(/Stopped here|Stopped before/)).toHaveCount(0);
});

test("a message taken back while its photo is on its way into the project adds no version, and keeps the photo in the box", async ({ page }) => {
  const id = await seed(page, PLATE);
  let posted = 0;
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route(`**/api/session/${id}/files`, async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    posted++;
    await held;
    // Called off by then: there is nothing left to send on.
    await route.continue().catch(() => undefined);
  });
  await open(page, id);
  const versions = async () => ((await (await page.request.get(`/api/session/${id}/document`)).json()) as { view: { history: unknown[] } }).view.history.length;
  const before = await versions();
  const panel = page.getByRole("complementary", { name: "Conversation" });
  const box = page.getByPlaceholder(/Describe a part/);
  await panel.locator('input[type="file"]').setInputFiles({ name: "ref.png", mimeType: "image/png", buffer: PNG });
  // In the box before the message goes: sent ahead of its photo, a message is its words alone, and posts nothing.
  await expect(panel.locator('img[alt="ref.png"]')).toBeVisible();
  await box.fill("a plate like this");
  await box.press("Enter");
  await expect.poll(() => posted).toBe(1);
  await panel.getByRole("button", { name: "Stop" }).click();
  await expect(box).toHaveValue(/a plate like this/);
  await expect(panel.locator('img[alt="ref.png"]')).toBeVisible();
  release();
  // Long enough for an upload that went on to have made its version.
  await page.waitForTimeout(1500);
  expect(await versions()).toBe(before);
});

test("a turn whose stream the browser drops is followed again, and brought in whole once it has ended", async ({ page }) => {
  const id = await seed(page, PLATE);
  const answer = { id: "a2", role: "assistant", metadata: { turn: "turn-2" }, parts: [{ type: "text", text: "Thickening the plate. Done: 12 mm." }] };
  let stored: object[] = STORED;
  await page.route(`**/api/session/${id}/messages`, (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ messages: stored }) }));
  let turns: object[] = [RECORD, { ...RECORD, turn: "turn-2", state: "running", endedAt: undefined }];
  await page.route(`**/api/session/${id}/turns`, (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ turns }) }));
  // Each follow opens a stream of its own; a phone locking drops it with Safari's network error, and once the turn has ended there is none.
  await page.addInitScript((path) => {
    const real = window.fetch.bind(window);
    (window as any).__follows = 0;
    window.fetch = (input: any, init?: any) => {
      const url = typeof input === "string" ? input : input instanceof Request ? input.url : String(input);
      if (!url.includes(path)) return real(input, init);
      (window as any).__follows++;
      if ((window as any).__ended) return Promise.resolve(new Response(null, { status: 204 }));
      const stream = new ReadableStream({
        start(controller) {
          (window as any).__chat = {
            send: (frame: object) => controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(frame)}\n\n`)),
            drop: () => controller.error(new TypeError("Load failed")),
          };
        },
      });
      return Promise.resolve(new Response(stream, { headers: { "content-type": "text/event-stream" } }));
    };
  }, `/api/session/${id}/stream`);
  await open(page, id);
  const panel = page.getByRole("complementary", { name: "Conversation" });
  const say = (text: string) =>
    page.evaluate((text) => {
      const chat = (window as any).__chat;
      chat.send({ type: "start", messageMetadata: { turn: "turn-2" } });
      chat.send({ type: "text-start", id: "t" });
      chat.send({ type: "text-delta", id: "t", delta: text });
    }, text);
  await page.waitForFunction(() => (window as any).__chat != null);
  await say("Thickening the plate.");
  await expect(panel.getByText("Thickening the plate.")).toBeVisible();

  // Dropped: no error and no Resume, since the turn runs on; the page says so and follows it again.
  await page.evaluate(() => (window as any).__chat.drop());
  await expect(page.getByText(/The connection to the model's answer dropped/)).toBeVisible();
  await expect(panel.getByText("Load failed")).toHaveCount(0);
  await expect(panel.getByRole("button", { name: "Resume the build" })).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => (window as any).__follows)).toBe(2);
  // The server replays the turn from its start: said once, not twice.
  await say("Thickening the plate. Still going.");
  await expect(panel.getByText("Thickening the plate. Still going.")).toBeVisible();
  await expect(panel.getByText(/Thickening the plate/)).toHaveCount(1);

  // Dropped again, and the turn ends before the page is back: the whole answer, from the thread.
  stored = [...STORED, { id: "u2", role: "user", parts: [{ type: "text", text: "thicker" }] }, answer];
  turns = [RECORD, { ...RECORD, turn: "turn-2" }];
  await page.evaluate(() => {
    (window as any).__ended = true;
    (window as any).__chat.drop();
  });
  await expect(panel.getByText("Thickening the plate. Done: 12 mm.")).toBeVisible();
  await expect(panel.getByText("Load failed")).toHaveCount(0);
  await expect(panel.getByRole("button", { name: "Resume the build" })).toHaveCount(0);
  await expect(page.getByText(/The connection to the model's answer dropped/)).toHaveCount(0);
});

test("a running turn's line moves while it runs — its clock, builds and window — in another tab and beside the message box", async ({ page }) => {
  const id = await seed(page, PLATE);
  await page.route(`**/api/session/${id}/messages`, (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ messages: STORED }) }));
  const startedAt = Date.now() - 65_000;
  let live: object = { ...RECORD, turn: "turn-2", state: "running", startedAt, endedAt: undefined, context: { last: 20_500, peak: 20_500 } };
  await page.route(`**/api/session/${id}/turns`, (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ turns: [RECORD, live] }) }));
  // The document's events as the server sends them while a turn runs, one per write.
  await interceptEvents(page, id, { passthrough: false, initial: [{ rev: 1, running: "turn-2" }], repeatMs: 200 });
  await open(page, id);
  const line = page.getByTestId("turn-running");
  await expect(line).toContainText(/· 1 min \d+ s$/);
  await expect(page.getByTestId("context-now")).toHaveText(/^20\.5k \(2\.1%\)$/);
  // The clock counts from the record's start, not from when the page drew it.
  const before = await page.getByTestId("turn-progress").last().textContent();
  await expect.poll(() => page.getByTestId("turn-progress").last().textContent()).not.toBe(before);

  // A model call and a build later, the record has moved, and so has the page.
  live = { ...live, builds: 1, context: { last: 31_200, peak: 31_200 } };
  await expect(line).toContainText(/ s · 1 build$/);
  await expect(page.getByTestId("context-now")).toHaveText(/^31\.2k \(3\.1%\)$/);
});

test("unfinished work left in the workspace is said, with Continue, until an edit in the panel drops it", async ({ page }) => {
  const id = await seed(page, PLATE);
  // Written and not built: the workspace watcher checkpoints it as the document's draft.
  const call = await mcp(page);
  await call("open_document", { id });
  call.write("main.py", PLATE.replace("length = 80", "length = 90"));
  await expect.poll(() => program(page, id)).toContain("length = 90");
  await page.route(`**/api/session/${id}/messages`, (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ messages: STORED }) }));
  await open(page, id);
  const notice = page.getByText(/The last turn left unfinished work/);
  await expect(notice).toBeVisible();
  await expect(page.getByRole("button", { name: "Continue", exact: true })).toBeVisible();

  // A slider turned by hand drops the draft: the edit is what comes next.
  const slider = inspector(page).locator('input[type="range"]').first();
  await slider.fill("100");
  await slider.dispatchEvent("pointerup");
  await expect(notice).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Continue", exact: true })).toHaveCount(0);
});

test("a measuring sheet out is what the conversation waits for: no Continue for the draft, a way to the sheet instead", async ({ page }) => {
  const id = await seed(page, PLATE);
  // A sheet's answers saved before the part's first build make a draft, and the next sheet goes out (prod document 619b092f).
  const call = await mcp(page);
  await call("open_document", { id });
  call.write("main.py", PLATE.replace("length = 80", "length = 90"));
  await expect.poll(() => program(page, id)).toContain("length = 90");
  await call("measure", { title: "Thread pitch check", steps: [{ id: "pitch", title: "Pipe: ridges along the thread", how: "Count the ridges from the open end.", unit: "ridges" }] });
  await page.route(`**/api/session/${id}/messages`, (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ messages: STORED }) }));
  await open(page, id);
  await expect(page.getByText('Waiting for measuring sheet 1, "Thread pitch check": 0 of 1 steps answered.')).toBeVisible();
  // Continue, or Resume, would carry on without the answers.
  await expect(page.getByText(/The last turn left unfinished work/)).toHaveCount(0);
  await expect(page.getByRole("button", { name: /^(Continue|Resume the build)$/ })).toHaveCount(0);
  await page.getByRole("log", { name: "Conversation" }).getByRole("button", { name: "Open the measuring sheet" }).click();
  await expect(page).toHaveURL(new RegExp(`/measure/${id}$`));
});

test("dismissing a waiting measuring sheet in the conversation clears the notice and app-bar button and restores Continue", async ({ page }) => {
  const id = await seed(page, PLATE);
  const call = await mcp(page);
  await call("open_document", { id });
  call.write("main.py", PLATE.replace("length = 80", "length = 90"));
  await expect.poll(() => program(page, id)).toContain("length = 90");
  await call("measure", { title: "Thread pitch check", steps: [{ id: "pitch", title: "Pipe: ridges along the thread", how: "Count the ridges from the open end.", unit: "ridges" }] });
  await page.route(`**/api/session/${id}/messages`, (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ messages: STORED }) }));
  await open(page, id);
  await expect(page.getByText('Waiting for measuring sheet 1, "Thread pitch check": 0 of 1 steps answered.')).toBeVisible();
  await expect(page.getByRole("button", { name: "Measuring sheet, 0 of 1 answered" })).toBeVisible();
  await page.getByRole("log", { name: "Conversation" }).getByRole("button", { name: "Dismiss" }).click();
  await expect(page.getByText('Waiting for measuring sheet 1, "Thread pitch check"')).toHaveCount(0);
  await expect(page.getByRole("button", { name: /Measuring sheet/ })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Continue", exact: true })).toBeVisible();
});

test("Fix asks for every problem the checks flag in one turn, which the server words", async ({ page }) => {
  // Two warnings of the program's own.
  const id = await seed(page, py(`echo("WARNING: the lid is loose")\necho("WARNING: the hinge is weak")\nshow(${block(10)})`));
  const sent: Array<{ asked?: unknown; messages: Array<{ parts: Array<{ type: string; text?: string }> }> }> = [];
  await page.route("**/api/chat", (route) => {
    sent.push(route.request().postDataJSON());
    return route.fulfill({ status: 200, headers: { "content-type": "text/event-stream" }, body: uiStream([{ type: "start" }, { type: "finish" }]) });
  });
  await open(page, id);
  const status = page.getByRole("region", { name: "Build status" });
  await expect(status.getByText("2 things to look at")).toBeVisible();

  // The report offers it beside the problems too.
  await status.getByText("2 things to look at").click();
  await expect(page.getByRole("button", { name: "Fix all 2 problems" })).toBeVisible();
  await page.keyboard.press("Escape");

  await status.getByRole("button", { name: "Fix all 2" }).click();
  await expect.poll(() => sent.length).toBe(1);
  // No words of the page's: the server reads the problems off the document (agent.ts prepare).
  expect(sent[0].asked).toEqual({ fix: true });
  expect(sent[0].messages.flatMap((m) => m.parts).filter((p) => p.type === "text" && p.text)).toEqual([]);
  await expect(page.getByRole("log", { name: "Conversation" }).getByText("Fix all 2 problems the checks flag on version #1")).toBeVisible();
});

test("the model picker has a mark per agent on its rail and a row per model, reached through the account on its right, and narrows the tab open as you type", async ({ page }) => {
  const id = await seed(page, PLATE);
  const model = (id: string, name: string, label: string, group?: string) => ({ id, name, label, levels: [], group });
  // opencode lists models across several accounts (Claude Opus 5 from two accounts), beside Claude Code on this machine.
  await models(page, {
    agents: [
      {
        id: "acp/opencode",
        name: "opencode",
        about: "opencode on this machine.",
        models: [
          model("acp/opencode/gemini-3.8-flash", "google/gemini-3.8-flash", "Gemini 3.8 Flash", "Antigravity"),
          model("acp/opencode/gpt-5.10", "openai/gpt-5.10", "GPT-5.10", "Codex"),
          model("acp/opencode/gpt-5.9", "openai/gpt-5.9", "GPT-5.9", "Codex"),
          model("acp/opencode/local-proxy/claude-opus-5", "anthropic/claude-opus-5", "Claude Opus 5", "Claude Code"),
          model("acp/opencode/local-proxy/claude-sonnet-5", "anthropic/claude-sonnet-5", "Claude Sonnet 5", "Claude Code"),
          model("acp/opencode/openrouter/anthropic/claude-opus-5", "anthropic/claude-opus-5", "Claude Opus 5", "OpenRouter"),
        ],
      },
      { id: "acp/claude", name: "Claude Code", about: "Claude Code on this machine, on your own sign-in.", models: [model("acp/claude/opus", "anthropic/claude-opus-5", "Claude Opus 5")] },
    ],
  });
  await open(page, id);

  const picker = page.getByRole("complementary", { name: "Conversation" }).getByLabel("Model", { exact: true });
  await picker.click();
  const search = page.getByRole("combobox", { name: "Search models" });
  await expect(search).toBeFocused();
  const tab = (name: string) => page.getByRole("tablist", { name: "Agent" }).getByRole("tab", { name, exact: true });
  const item = (label: string) => page.getByRole("option", { name: new RegExp(`^${label.replace(/[.]/g, "\\.")}(?![.\\d])`) });
  const account = (where: string) => page.getByRole("option", { name: new RegExp(`^${where}`) });
  const list = page.getByRole("listbox");
  // The favorites, then each coding agent, with what it is as its mark's title.
  await expect.poll(() => railOf(page)).toEqual(["Favorites", "opencode", "Claude Code"]);
  await expect(tab("opencode")).toHaveAttribute("aria-selected", "true");
  await expect(tab("opencode")).toHaveAttribute("title", "opencode on this machine.");
  // A row per model, by name, GPT-5.9 before GPT-5.10, each with the account it is reached through; Claude Opus 5 once, by the first account's name.
  await expect(list).toHaveText(/Claude Opus 5\s*Claude Code\s*Claude Sonnet 5\s*Claude Code\s*Gemini 3\.8 Flash\s*Antigravity\s*GPT-5\.9\s*Codex\s*GPT-5\.10\s*Codex/);
  await expect(item("Claude Opus 5")).toHaveCount(1);

  // Its account opens the row onto every account, each with the id it is served by; one is picked from there.
  await item("Claude Opus 5").locator("button[aria-expanded]").click();
  await expect(account("Claude Code\\s*opencode/local-proxy/claude-opus-5")).toBeVisible();
  await account("OpenRouter\\s*opencode/openrouter/anthropic/claude-opus-5").click();
  await expect(page).toHaveURL(/model=acp(%2F|\/)opencode(%2F|\/)openrouter(%2F|\/)anthropic(%2F|\/)claude-opus-5/);
  // A click keeps the palette open, for the effort; the row then says the account chosen, closed again.
  await expect(page.getByRole("dialog", { name: "Model" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(picker).toHaveText("Claude Opus 5");
  await picker.click();
  await expect(item("Claude Opus 5")).toHaveText(/Claude Opus 5\s*OpenRouter/);
  await expect(account("OpenRouter")).toHaveCount(0);

  // Another coding agent's tab: what a turn on it means and its models.
  await tab("Claude Code").click();
  await expect(tab("Claude Code")).toHaveAttribute("title", "Claude Code on this machine, on your own sign-in.");
  await expect(list).toHaveText(/^\s*Claude Opus 5\s*$/);
  // The keys stay with the search box, and Enter takes the tab's first model.
  await page.keyboard.press("Enter");
  // The button shows the agent's mark with the model, its title naming the agent, and the picker opens on its tab.
  await expect(picker).toHaveText("Claude Opus 5");
  await expect(picker).toHaveAttribute("title", /^Claude Code · /);
  await expect(page).toHaveURL(/model=acp(%2F|\/)claude(%2F|\/)opus/);
  await picker.click();
  await expect(tab("Claude Code")).toHaveAttribute("aria-selected", "true");

  // Typing narrows the tab open: Claude Sonnet 5 is opencode's, not Claude Code's.
  await search.fill("sonnet");
  await expect(page.getByText("No models match")).toBeVisible();
  // What is typed stays when another tab opens, to look there.
  await tab("opencode").click();
  await expect(search).toHaveValue("sonnet");
  await expect(item("Claude Sonnet 5")).toBeVisible();
  // By name, whatever the case: opencode's Claude Opus 5 alone.
  await search.fill("OPUS");
  await expect(item("Claude Opus 5")).toHaveCount(1);
  await expect(item("Claude Sonnet 5")).toHaveCount(0);
  // The right arrow opens the highlighted row onto its accounts, the left one closes it.
  await search.press("ArrowRight");
  await expect(account("OpenRouter")).toBeVisible();
  await search.press("ArrowLeft");
  await expect(account("OpenRouter")).toHaveCount(0);
  // By id, where the name does not say it.
  await search.fill("claude-sonnet");
  await expect(item("Claude Sonnet 5")).toBeVisible();
  await expect(item("Claude Opus 5")).toHaveCount(0);
  // By account: its models only.
  await search.fill("antigravity");
  await expect(item("Gemini 3.8 Flash")).toBeVisible();
  await expect(item("GPT-5.9")).toHaveCount(0);
  // By group: all of its models.
  await search.fill("openrouter");
  await expect(item("Claude Opus 5")).toHaveCount(1);
  await expect(item("Gemini 3.8 Flash")).toHaveCount(0);
  await search.fill("llama");
  await expect(page.getByText("No models match")).toBeVisible();

  // Escape closes and forgets the query.
  await page.keyboard.press("Escape");
  await expect(search).toBeHidden();
  await picker.click();
  await expect(search).toHaveValue("");
  await expect(search).toBeFocused();

  // Enter takes the first match of the tab open, here the one opened with what was typed; the query is gone next time.
  await expect(tab("Claude Code")).toHaveAttribute("aria-selected", "true");
  await search.fill("sonnet");
  await tab("opencode").click();
  await page.keyboard.press("Enter");
  await expect(picker).toHaveText("Claude Sonnet 5");
  await picker.click();
  await expect(search).toHaveValue("");
  await expect(tab("opencode")).toHaveAttribute("aria-selected", "true");
});

test("the picker's effort column offers the chosen model's levels, the button says the one chosen, it rides with the turn, and any model takes a video", async ({ page }) => {
  const id = await seed(page, PLATE);
  await models(page, {
    agents: [
      {
        id: "acp/opencode",
        name: "opencode",
        about: "opencode on this machine.",
        models: [
          { id: "acp/opencode/gemini-3.8-flash-high", name: "google/gemini-3.8-flash", label: "Gemini 3.8 Flash", levels: ["low", "medium", "high"] },
          { id: "acp/opencode/claude-opus-5", name: "anthropic/claude-opus-5", label: "Claude Opus 5", levels: ["low", "medium", "high", "xhigh", "max"] },
          { id: "acp/opencode/my-finetune-7b", name: "my-finetune-7b", label: "my-finetune-7b", levels: ["low", "medium", "high"] },
        ],
      },
    ],
  });
  let asked: { model?: string; effort?: string } = {};
  await page.route("**/api/chat", (route) => {
    asked = route.request().postDataJSON();
    return route.fulfill({ status: 200, headers: { "content-type": "text/event-stream" }, body: TURN });
  });
  await open(page, id);
  const panel = page.getByRole("complementary", { name: "Conversation" });
  const picker = panel.getByLabel("Model", { exact: true });
  const efforts = page.getByRole("dialog", { name: "Model" }).getByRole("radiogroup", { name: "Effort" });
  const level = (name: string) => efforts.getByRole("radio", { name, exact: true });

  // Gemini takes low, medium and high, and starts high; the button says so.
  await expect(picker).toHaveText("Gemini 3.8 Flash · High");
  await picker.click();
  await expect(efforts.getByRole("radio")).toHaveText(["Low", "Medium", "High"]);
  await expect(level("High")).toHaveAttribute("aria-checked", "true");
  // Picked by keys from the column, which keeps the palette open.
  await level("High").focus();
  await page.keyboard.press("ArrowUp");
  await expect(level("Medium")).toHaveAttribute("aria-checked", "true");
  await expect(level("Medium")).toBeFocused();
  await expect(page).toHaveURL(/effort=medium/);
  await page.keyboard.press("Escape");
  await expect(picker).toHaveText("Gemini 3.8 Flash · Medium");
  await page.getByPlaceholder(/Describe a part/).fill("make it thicker");
  await page.getByRole("button", { name: "Build", exact: true }).click();
  await expect.poll(() => asked.effort).toBe("medium");

  // Claude goes up to max and keeps the level it shares; each model takes the levels the list gives it.
  await picker.click();
  await page.getByRole("option", { name: /^Claude Opus 5/ }).click();
  // The click keeps the palette open, its effort column now the new model's, at the level it shares.
  await expect(efforts.getByRole("radio")).toHaveText(["Low", "Medium", "High", "Extra high", "Max"]);
  await expect(level("Medium")).toHaveAttribute("aria-checked", "true");
  await level("Max").click();
  await expect(level("Max")).toHaveAttribute("aria-checked", "true");
  await page.keyboard.press("Escape");
  await expect(picker).toHaveText("Claude Opus 5 · Max");

  // Video attachments work uniformly across every model (keyframes extracted in the browser + raw video saved in workspace).
  await expect(panel.locator('input[type="file"]')).not.toHaveAttribute("accept");
  await panel.locator('input[type="file"]').setInputFiles("e2e/fixtures/turn.webm");
  await expect(panel.getByText("▶ #1")).toBeVisible();

  // A model without the level chosen shows its highest.
  await picker.click();
  await page.getByRole("option", { name: /^my-finetune-7b/ }).click();
  await page.keyboard.press("Escape");
  await expect(picker).toHaveText("my-finetune-7b · High");
});

test("a model starred in the picker is among the favorites, the star's tab, where Ctrl+1 to 9 picks it, in every tab of the browser after", async ({ page }) => {
  const id = await seed(page, PLATE);
  const model = (id: string, name: string, label: string) => ({ id, name, label, levels: ["low", "high"] });
  await models(page, {
    agents: [
      { id: "acp/opencode", name: "opencode", about: "opencode on this machine.", models: [model("acp/opencode/gemini-3.8-flash", "google/gemini-3.8-flash", "Gemini 3.8 Flash"), model("acp/opencode/gpt-5.10", "openai/gpt-5.10", "GPT-5.10")] },
      { id: "acp/claude", name: "Claude Code", about: "Claude Code on this machine, on your own sign-in.", models: [model("acp/claude/opus", "anthropic/claude-opus-5-5", "Claude Opus 5.5")] },
    ],
  });
  await open(page, id);
  const picker = page.getByRole("complementary", { name: "Conversation" }).getByLabel("Model", { exact: true });
  const dialog = page.getByRole("dialog", { name: "Model" });
  const tab = (name: string) => dialog.getByRole("tablist", { name: "Agent" }).getByRole("tab", { name, exact: true });
  const search = dialog.getByRole("combobox", { name: "Search models" });

  // None yet: the star's tab says how to keep one.
  await picker.click();
  await tab("Favorites").click();
  await expect(dialog.getByText(/No favorites yet/)).toBeVisible();
  // GPT-5.10 starred by its star, Claude Opus 5.5 by Ctrl+D on its highlighted row.
  await tab("opencode").click();
  await dialog.getByRole("option", { name: /^GPT-5\.10/ }).hover();
  await dialog.getByRole("option", { name: /^GPT-5\.10/ }).getByRole("button", { name: "Star" }).click();
  await tab("Claude Code").click();
  await search.press("Control+d");
  await expect(dialog.getByRole("option", { name: /^Claude Opus 5\.5/ }).getByRole("button", { name: "Unstar" })).toBeVisible();
  // The star's tab lists them in the order they were starred, each with its agent and its key.
  await tab("Favorites").click();
  await expect(dialog.getByRole("option")).toHaveText([/^GPT-5\.10\s*opencode\s*Ctrl\+1/, /^Claude Opus 5\.5\s*Claude Code\s*Ctrl\+2/]);
  // Ctrl+2 picks the second, and closes the palette.
  await search.press("Control+2");
  await expect(dialog).toBeHidden();
  await expect(picker).toHaveText("Claude Opus 5.5 · High");
  await expect(picker).toHaveAttribute("title", /^Claude Code · /);

  // Kept in this browser: a reload opens on the star's tab, the chosen model being one of them.
  await page.reload();
  await picker.click();
  await expect(tab("Favorites")).toHaveAttribute("aria-selected", "true");
  // The rail is walked with the arrow keys once it has the focus, and Ctrl+1 picks from any tab.
  await tab("Favorites").focus();
  await page.keyboard.press("ArrowDown");
  await expect(tab("opencode")).toBeFocused();
  await expect(tab("opencode")).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Control+1");
  await expect(picker).toHaveText("GPT-5.10 · High");
});

test("a coding agent not installed is on the picker's rail, dimmed, its tab saying so with Install, which opens Settings on the coding agents", async ({ page }) => {
  const id = await seed(page, PLATE);
  const opus = { id: "acp/claude/opus", name: "anthropic/claude-opus-5-5", label: "Claude Opus 5.5", levels: ["low", "high"] };
  await models(page, { agents: [{ id: "acp/claude", name: "Claude Code", about: "Claude Code on this machine.", models: [opus] }] });
  const setup: AgentSetup[] = [
    { id: "claude", name: "Claude Code", installed: true, version: "2.1.300", signedIn: true, installCmd: "curl -fsSL https://claude.ai/install.sh | bash", loginCmd: "claude auth login" },
    { id: "codex", name: "Codex", installed: false, version: null, signedIn: null, installCmd: "curl -fsSL https://chatgpt.com/codex/install.sh | sh", loginCmd: "codex login" },
  ];
  await page.route("**/api/agent/setup*", (route) => (route.request().method() === "GET" ? route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ agents: setup }) }) : route.fallback()));
  await open(page, id);
  await page.getByRole("complementary", { name: "Conversation" }).getByLabel("Model", { exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Model" });
  await expect.poll(() => railOf(page)).toEqual(["Favorites", "Claude Code", "Codex"]);
  await dialog.getByRole("tab", { name: "Codex" }).click();
  await expect(dialog.getByRole("note")).toHaveText(/Codex is not installed on this computer\.\s*Install/);
  await dialog.getByRole("button", { name: "Install", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "Settings" }).getByRole("tab", { name: /^Coding agents/ })).toHaveAttribute("aria-selected", "true");
});

/**
 * Scrolling back down by hand during a live turn. The transcript follows the
 * stream, lets go when the reader scrolls up — and has to take the lock back
 * when the reader scrolls to the bottom again, without them having to hit
 * "Latest". Growth has to be real for this, so the turn is streamed frame by
 * frame from the test rather than fulfilled in one body.
 */
async function streamTurn(page: Page, path = "/api/chat") {
  await page.addInitScript((path) => {
    const real = window.fetch.bind(window);
    window.fetch = (input: any, init?: any) => {
      const url = typeof input === "string" ? input : input instanceof Request ? input.url : String(input);
      if (!url.includes(path)) return real(input, init);
      const stream = new ReadableStream({
        start(controller) {
          (window as any).__chat = {
            send: (frame: object) => controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(frame)}\n\n`)),
            close: () => controller.close(),
          };
        },
      });
      return Promise.resolve(new Response(stream, { headers: { "content-type": "text/event-stream" } }));
    };
  }, path);
}

test("scrolling back down during a live turn follows the stream again", async ({ page }) => {
  const id = await seed(page, PLATE);
  await streamTurn(page);
  await open(page, id);

  await page.getByPlaceholder(/Describe a part/).fill("a plate");
  await page.getByRole("button", { name: "Build", exact: true }).click();
  await page.waitForFunction(() => (window as any).__chat != null);

  // The turn talks the whole time this test runs: the reader is scrolling
  // against content that keeps growing, which is the case that went wrong.
  await page.evaluate(() => {
    const chat = (window as any).__chat;
    chat.send({ type: "start" });
    chat.send({ type: "message-metadata", messageMetadata: { turn: "turn-1", model: "test/model" } });
    chat.send({ type: "text-start", id: "t1" });
    let n = 0;
    (window as any).__saying = setInterval(() => {
      chat.send({ type: "text-delta", id: "t1", delta: `${n++}. ${"The plate is milled from one billet, and every hole is reamed after the pocket is cut. ".repeat(4)}\n\n` });
    }, 80);
  });

  const log = page.locator('[role="log"] > div').first();
  const distance = () => log.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);

  // Once there is more than a screenful, it is following the stream on its own.
  await expect.poll(() => log.evaluate((el) => el.scrollHeight / el.clientHeight)).toBeGreaterThan(4);
  await expect.poll(distance).toBeLessThan(80);

  // The reader scrolls up: the stream is let go of, and Latest appears.
  await log.hover();
  await page.mouse.wheel(0, -1500);
  await expect(page.getByRole("button", { name: "Latest" })).toBeVisible();
  await expect.poll(distance).toBeGreaterThan(300);

  // And scrolls back down by hand: from there on the transcript follows the
  // stream again, with no press of Latest. The turn is held quiet for the
  // scrolling itself — against a stream at full tilt the bottom moves faster
  // than a wheel can descend on a slow machine, which says nothing about
  // whether the stream is followed afterwards — and then talks again, which
  // is what the following is tested on.
  await page.evaluate(() => clearInterval((window as any).__saying));
  for (let i = 0; i < 60 && (await distance()) > 80; i++) {
    await page.mouse.wheel(0, 1200);
    await page.waitForTimeout(30);
  }
  await expect.poll(distance).toBeLessThan(80);
  await expect(page.getByRole("button", { name: "Latest" })).toBeHidden();

  // Talking again, and the transcript keeps up by itself.
  await page.evaluate(() => {
    const chat = (window as any).__chat;
    let n = 1000;
    (window as any).__saying = setInterval(() => {
      chat.send({ type: "text-delta", id: "t1", delta: `${n++}. ${"And the pocket is finished with a smaller cutter. ".repeat(4)}\n\n` });
    }, 80);
  });
  await expect.poll(distance).toBeLessThan(80);
  await expect(page.getByRole("button", { name: "Latest" })).toBeHidden();

  await page.evaluate(() => {
    clearInterval((window as any).__saying);
    (window as any).__chat.send({ type: "text-end", id: "t1" });
    (window as any).__chat.send({ type: "finish" });
    (window as any).__chat.close();
  });
});

test("thinking can be scrolled up to its start while it streams, and follows again from the bottom", async ({ page }) => {
  const id = await seed(page, PLATE);
  await streamTurn(page);
  await open(page, id);

  await page.getByPlaceholder(/Describe a part/).fill("a plate");
  await page.getByRole("button", { name: "Build", exact: true }).click();
  await page.waitForFunction(() => (window as any).__chat != null);
  const think = (from: number, lines: number) =>
    page.evaluate(([from, lines]) => {
      const chat = (window as any).__chat;
      for (let n = from; n < from + lines; n++) chat.send({ type: "reasoning-delta", id: "r1", delta: `Thought ${n}: the holes sit 8 mm in from each edge.\n\n` });
    }, [from, lines]);
  await page.evaluate(() => {
    const chat = (window as any).__chat;
    chat.send({ type: "start" });
    chat.send({ type: "message-metadata", messageMetadata: { turn: "turn-1", model: "test/model" } });
    chat.send({ type: "reasoning-start", id: "r1" });
  });
  await think(0, 40);

  const box = page.getByRole("button", { name: /Thinking/ }).locator("xpath=..").locator(".overflow-y-auto");
  const distance = () => box.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
  // Drawn as Markdown, a thought to a paragraph. Until the page has loaded
  // its Markdown, the first time it shows any (kit's Response.tsx), the text
  // is shown as written, taller; a box that shrinks under a reader at its end
  // follows again, and a scroll up as it shrinks went unheard.
  await expect(box.locator("p").first()).toHaveText("Thought 0: the holes sit 8 mm in from each edge.");
  await expect.poll(() => box.evaluate((el) => el.scrollHeight / el.clientHeight)).toBeGreaterThan(2);
  await expect.poll(distance).toBeLessThan(8);

  // Scrolled up to the start, it stays there while the thinking goes on.
  await box.hover();
  await page.mouse.wheel(0, -5000);
  await expect.poll(() => box.evaluate((el) => el.scrollTop)).toBe(0);
  await think(40, 10);
  await expect(box.getByText("Thought 49:")).toBeAttached();
  await page.waitForTimeout(200);
  expect(await box.evaluate((el) => el.scrollTop)).toBe(0);

  // Back at the bottom, it follows the newest line again.
  await page.mouse.wheel(0, 5000);
  await expect.poll(distance).toBeLessThan(8);
  await think(50, 10);
  await expect(box.getByText("Thought 59:")).toBeAttached();
  await expect.poll(distance).toBeLessThan(8);

  await page.evaluate(() => {
    (window as any).__chat.send({ type: "reasoning-end", id: "r1" });
    (window as any).__chat.send({ type: "finish" });
    (window as any).__chat.close();
  });
});

test("the composer's permission mode defaults to full-access, switches cleanly, and rides with each turn", async ({ page }) => {
  const id = await seed(page, PLATE);
  const opus = { id: "acp/claude/opus", name: "anthropic/claude-opus-5-5", label: "Claude Opus 5.5", levels: [] };
  await models(page, { agents: [{ id: "acp/claude", name: "Claude Code", about: "Claude Code on this machine.", models: [opus] }] });
  const bodies: Array<Record<string, unknown>> = [];
  await page.route("**/api/chat", (route) => {
    bodies.push(route.request().postDataJSON());
    return route.fulfill({ status: 200, headers: { "content-type": "text/event-stream" }, body: TURN });
  });
  await open(page, id);
  const panel = page.getByRole("complementary", { name: "Conversation" });
  const perms = panel.getByRole("button", { name: /^Permission mode:/ });
  await expect(perms).toHaveText("Full access");
  await perms.click();
  await page.getByRole("menuitem", { name: /^Ask/ }).click();
  await expect(perms).toHaveText("Ask");

  await page.getByPlaceholder(/Describe a part/).fill("a plate");
  await page.getByRole("button", { name: "Build", exact: true }).click();
  await expect.poll(() => bodies.length).toBe(1);
  expect(bodies[0]).toMatchObject({ permissionMode: "ask" });
});




/**
 * The message box as it is used: the keys that send or do not, Stop, and the
 * three ways a picture arrives — pasted anywhere, dropped anywhere, picked
 * from the + menu — each attaching it once.
 */
test("the message box sends on Enter, stops a running turn, and takes a picture pasted, dropped or picked", async ({ page }) => {
  const id = await seed(page, PLATE);
  await streamTurn(page);
  // The stubbed turn never reaches the network, so the page counts what it sends.
  await page.addInitScript(() => {
    const stubbed = window.fetch;
    (window as any).__sent = 0;
    window.fetch = (input: any, init?: any) => {
      if (String(input instanceof Request ? input.url : input).includes("/api/chat")) (window as any).__sent++;
      return stubbed(input, init);
    };
  });
  const sent = () => page.evaluate(() => (window as any).__sent as number);
  // The stubbed turn runs on the page alone: Stop is answered as the server answers it for a turn it ran.
  await page.route(`**/api/session/${id}/stop`, (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, stopped: "turn", queued: [] }) }));
  await open(page, id);
  const panel = page.getByRole("complementary", { name: "Conversation" });
  const box = page.getByPlaceholder(/Describe a part/);
  // Located on the page, not the panel: an open menu hides the rest of the page from roles.
  const thumbnails = page.locator('form img[title$=".png"]');

  // Shift+Enter starts a new line; with nothing to send, Enter does nothing.
  await box.click();
  await page.keyboard.type("one");
  await page.keyboard.press("Shift+Enter");
  await page.keyboard.type("two");
  await expect(box).toHaveValue("one\ntwo");
  await box.fill("");
  await page.keyboard.press("Enter");
  await expect(box).toHaveValue("");
  expect(await sent()).toBe(0);

  // A picture pasted on the page, outside the box, is attached once; so is one pasted into the box.
  const paste = (selector: string) =>
    page.evaluate(
      ([selector, b64]) => {
        const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
        const data = new DataTransfer();
        data.items.add(new File([bytes], "pasted.png", { type: "image/png" }));
        document.querySelector(selector)!.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
      },
      [selector, PNG.toString("base64")] as const,
    );
  await paste("canvas");
  await expect(thumbnails).toHaveCount(1);
  await paste("textarea");
  await expect(thumbnails).toHaveCount(2);

  // A file dropped on the viewport is attached once, and the browser keeps the page.
  const opened = await page.evaluate((b64) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const data = new DataTransfer();
    data.items.add(new File([bytes], "dropped.png", { type: "image/png" }));
    const target = document.querySelector("canvas")!;
    const over = target.dispatchEvent(new DragEvent("dragover", { dataTransfer: data, bubbles: true, cancelable: true }));
    const drop = target.dispatchEvent(new DragEvent("drop", { dataTransfer: data, bubbles: true, cancelable: true }));
    // dispatchEvent is false when a handler prevented the default: the browser's own opening of the file.
    return { over, drop };
  }, PNG.toString("base64"));
  expect(opened).toEqual({ over: false, drop: false });
  await expect(thumbnails).toHaveCount(3);
  await expect(page.locator('form img[title="dropped.png"]')).toHaveCount(1);

  // + → Add photos opens the file picker, and what is picked is attached.
  const chooser = page.waitForEvent("filechooser");
  await panel.getByRole("button", { name: "Add", exact: true }).click();
  await page.getByRole("menuitem", { name: /Add photos/ }).click();
  await (await chooser).setFiles({ name: "picked.png", mimeType: "image/png", buffer: PNG });
  await expect(page.locator('form img[title="picked.png"]')).toHaveCount(1);
  await expect(thumbnails).toHaveCount(4);
  await page.keyboard.press("Escape");

  // Enter sends.
  await box.fill("a plate");
  await box.press("Enter");
  await expect.poll(sent).toBe(1);
  await page.waitForFunction(() => (window as any).__chat != null);
  await page.evaluate(() => {
    const chat = (window as any).__chat;
    chat.send({ type: "start" });
    chat.send({ type: "text-start", id: "t1" });
    chat.send({ type: "text-delta", id: "t1", delta: "Working on it." });
  });

  // While the model works the button is Stop (Enter queues then: see the queue's own tests), and Stop ends the turn, keeping what is written.
  await expect(panel.getByRole("button", { name: "Stop" })).toBeVisible();
  await box.fill("and thicker");
  await panel.getByRole("button", { name: "Stop" }).click();
  await expect(page.getByText("Stopped here.", { exact: false })).toBeVisible();
  await expect(panel.getByRole("button", { name: "Build", exact: true })).toBeVisible();
  await expect(box).toHaveValue("and thicker");
  expect(await sent()).toBe(1);

  // With nothing running, Ctrl+Enter sends as Enter does.
  await box.press("Control+Enter");
  await expect.poll(sent).toBe(2);
});

/** A turn the page is reading, as the route streams it, that goes on until the test says more: the model has said something and is still working. */
async function startTurn(page: Page, turn: string) {
  const box = page.getByPlaceholder(/Describe a part/);
  await box.fill("a plate");
  await box.press("Enter");
  await page.waitForFunction(() => (window as any).__chat != null);
  await page.evaluate((turn) => {
    const chat = (window as any).__chat;
    chat.send({ type: "start", messageMetadata: { turn } });
    chat.send({ type: "text-start", id: "t1" });
    chat.send({ type: "text-delta", id: "t1", delta: "Building the plate." });
    chat.send({ type: "text-end", id: "t1" });
  }, turn);
  await expect(page.getByRole("button", { name: "Stop" })).toBeVisible();
}

/** Each queuing of a message on the server, answered with the message as queued. */
const queuedOn = (page: Page, id: string) => page.waitForResponse((r) => r.url().includes(`/api/session/${id}/queue`) && r.request().method() === "POST");

/**
 * Writing while the model works, as in Claude Code: Enter queues the message
 * on the server, which the page shows above the box, in order, each to take
 * back into the box or drop until a step hands it over — and again after a
 * reload. A step handing one over is the server taking it off the queue and
 * the turn's stream saying where (as the harness does); the transcript shows
 * it there, in the answer.
 */
test("Enter while the model works queues the message: shown above the box, taken back or dropped, shown where the model read it, and kept over a reload", async ({ page }) => {
  const id = await seed(page, PLATE);
  await streamTurn(page);
  await open(page, id);
  const panel = page.getByRole("complementary", { name: "Conversation" });
  const box = page.getByPlaceholder(/Describe a part/);
  const queue = panel.getByRole("region", { name: "Queued messages" });
  await startTurn(page, "turn-q");

  // Enter queues it, and the box is free again; the button beside Stop queues too.
  await box.fill("make it red");
  await box.press("Enter");
  await expect(box).toHaveValue("");
  await expect(queue.getByRole("listitem")).toHaveText(["make it red"]);
  await box.fill("and 5 mm thicker");
  await panel.getByRole("button", { name: "Queue", exact: true }).click();
  await expect(queue.getByRole("listitem")).toHaveText(["make it red", "and 5 mm thicker"]);
  await expect(queue).toContainText("the model reads these after its current step");

  // Dropped; and ↑ in the empty box takes the last one back to edit, off the queue.
  await queue.getByRole("listitem").filter({ hasText: "and 5 mm thicker" }).getByRole("button", { name: "Remove queued message" }).click();
  await expect(queue.getByRole("listitem")).toHaveText(["make it red"]);
  await box.press("ArrowUp");
  await expect(box).toHaveValue("make it red");
  await expect(queue).toHaveCount(0);
  const blue = queuedOn(page, id);
  await box.fill("make it blue");
  await box.press("Enter");
  const { queued } = (await (await blue).json()) as { queued: { id: string } };
  await box.fill("add a 2 mm fillet");
  await box.press("Enter");
  await expect(queue.getByRole("listitem")).toHaveText(["make it blue", "add a 2 mm fillet"]);

  // Words only: with a picture in the box it says to send it now instead; a command that cannot run now is refused, not queued as words.
  await box.fill("like this");
  await page.evaluate((b64) => {
    const data = new DataTransfer();
    data.items.add(new File([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], "pasted.png", { type: "image/png" }));
    document.querySelector("textarea")!.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  }, PNG.toString("base64"));
  await expect(panel.getByText(/A queued message is words only/)).toBeVisible();
  await expect(panel.getByRole("button", { name: "Queue", exact: true })).toBeDisabled();
  await panel.getByTitle("remove [Image #1] pasted.png").click();
  await box.fill("/undo");
  await box.press("Enter");
  await expect(panel.getByText("/undo can't run while the model works; it isn't sent as a message.")).toBeVisible();
  await expect(box).toHaveValue("/undo");
  await box.fill("");
  await expect(queue.getByRole("listitem")).toHaveCount(2);

  // The next step hands the first one over: off the queue, and in the answer after what came before it.
  expect((await page.request.delete(`/api/session/${id}/queue?message=${queued.id}`)).ok()).toBe(true);
  await page.evaluate(() => {
    const chat = (window as any).__chat;
    chat.send({ type: "data-queued", data: { text: "make it blue" } });
    chat.send({ type: "text-start", id: "t2" });
    chat.send({ type: "text-delta", id: "t2", delta: "Blue it is." });
    chat.send({ type: "text-end", id: "t2" });
  });
  const transcript = page.getByRole("log");
  await expect(transcript.locator('[data-role="queued"]')).toContainText("make it blue");
  const said = await transcript.innerText();
  expect(said.indexOf("Building the plate.")).toBeLessThan(said.indexOf("make it blue"));
  expect(said.indexOf("make it blue")).toBeLessThan(said.indexOf("Blue it is."));
  await expect(queue.getByRole("listitem")).toHaveText(["add a 2 mm fillet"]);

  // The queue is the document's, on the server: a reload shows what is left, for the next message.
  await page.reload();
  await page.waitForFunction(() => (window as any).__viewport?.shown != null);
  await expect(queue.getByRole("listitem")).toHaveText(["add a 2 mm fillet"]);
  await expect(queue).toContainText("they go with your next message");
});

test("Ctrl+Enter while the model works stops it and sends the box, after what is still queued, as the next turn", async ({ page }) => {
  const id = await seed(page, PLATE);
  await streamTurn(page);
  // The stubbed turns never reach the network, so the page keeps what it sends.
  await page.addInitScript(() => {
    const stubbed = window.fetch;
    (window as any).__bodies = [];
    window.fetch = (input: any, init?: any) => {
      if (String(input instanceof Request ? input.url : input).includes("/api/chat")) (window as any).__bodies.push(JSON.parse(init?.body ?? "null"));
      return stubbed(input, init);
    };
  });
  let stopped = 0;
  await page.route(`**/api/session/${id}/stop`, (route) => {
    stopped++;
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, stopped: "turn" }) });
  });
  await open(page, id);
  const panel = page.getByRole("complementary", { name: "Conversation" });
  const box = page.getByPlaceholder(/Describe a part/);
  await startTurn(page, "turn-c");
  const red = queuedOn(page, id);
  await box.fill("make it red");
  await box.press("Enter");
  const { queued } = (await (await red).json()) as { queued: { id: string } };
  await expect(panel.getByRole("region", { name: "Queued messages" }).getByRole("listitem")).toHaveText(["make it red"]);

  await box.fill("and 5 mm thicker");
  await box.press("Control+Enter");
  await expect.poll(() => stopped).toBe(1);
  await expect(page.getByText("Stopped here.", { exact: false })).toBeVisible();
  await expect.poll(() => page.evaluate(() => (window as any).__bodies.length)).toBe(2);
  const body = (await page.evaluate(() => (window as any).__bodies[1])) as { queued: string[]; messages: Array<{ role: string; parts: Array<{ text?: string }> }> };
  expect(body.messages.at(-1)!.parts[0].text).toBe("make it red\n\nand 5 mm thicker");
  expect(body.queued).toEqual([queued.id]);
  await expect(box).toHaveValue("");
  await expect(page.getByRole("log").locator('[data-role="user"]').last()).toHaveText("make it red\n\nand 5 mm thicker");
});

test.describe("on a phone", () => {
  // An iPhone SE's width, and a finger for a pointer: (pointer: coarse) matches, as on the real phone.
  test.use({ viewport: { width: 375, height: 667 }, isMobile: true, hasTouch: true });

  test("the model picker fits the phone, preserves touch scrolling, and opens search on demand", async ({ page }) => {
    const id = await seed(page, PLATE);
    const opus = { id: "acp/claude/opus", name: "anthropic/claude-opus-5-5", label: "Claude Opus 5.5", levels: ["low", "medium", "high", "xhigh", "max"] };
    const sonnet = { ...opus, id: "acp/claude/sonnet", name: "anthropic/claude-sonnet-5-5", label: "Claude Sonnet 5.5" };
    const codex = { ...opus, id: "acp/codex/gpt", name: "gpt-5.6", label: "GPT-5.6" };
    await models(page, { agents: [
      { id: "acp/claude", name: "Claude Code", models: [opus, sonnet] },
      { id: "acp/codex", name: "Codex", models: [codex] },
    ] });
    await open(page, id);
    await page.getByRole("navigation", { name: "Views" }).getByRole("tab", { name: "Chat" }).tap();
    const trigger = page.getByRole("complementary", { name: "Conversation" }).getByLabel("Model", { exact: true });
    await trigger.tap();
    const dialog = page.getByRole("dialog", { name: "Model" });
    const search = dialog.getByRole("combobox", { name: "Search models" });
    await expect(search).not.toBeFocused();
    const tabs = dialog.getByRole("tablist", { name: "Agent" });
    await expect(tabs).toHaveAttribute("aria-orientation", "horizontal");
    await tabs.getByRole("tab", { name: "Codex" }).tap();
    await expect(dialog.getByRole("option", { name: codex.label })).toBeVisible();
    await expect(search).not.toBeFocused();
    await tabs.getByRole("tab", { name: "Claude Code" }).tap();
    await dialog.getByRole("option", { name: sonnet.label }).dispatchEvent("pointermove", { pointerType: "touch" });
    await expect(dialog.getByRole("option", { name: opus.label })).toHaveAttribute("aria-selected", "true");

    const levels = dialog.getByRole("radiogroup", { name: "Effort" }).getByRole("radio");
    await expect(levels).toHaveText(["Low", "Medium", "High", "Extra high", "Max"]);
    const screen = page.viewportSize()!.width;
    for (const box of await levels.evaluateAll((els) => els.map((el) => el.getBoundingClientRect().toJSON() as DOMRect))) expect(box.right).toBeLessThanOrEqual(screen);
    const list = (await dialog.getByRole("listbox").boundingBox())!;
    expect((await levels.first().boundingBox())!.y).toBeGreaterThan(list.y + list.height - 1);
    await levels.first().tap();
    await expect(levels.first()).toHaveAttribute("aria-checked", "true");

    await search.tap();
    await expect(search).toBeFocused();
    // Chromium's touch emulation has no OS keyboard. Simulate the smaller visual viewport it leaves.
    await page.evaluate(() => {
      const viewport = window.visualViewport!;
      Object.defineProperty(viewport, "height", { configurable: true, value: 350 });
      viewport.dispatchEvent(new Event("resize"));
    });
    await expect.poll(async () => (await dialog.boundingBox())!.y + (await dialog.boundingBox())!.height).toBeLessThanOrEqual(350);
    await search.fill("Sonnet");
    await expect(dialog.getByRole("option")).toHaveCount(1);
    await dialog.getByRole("option", { name: sonnet.label }).tap();
    await expect(search).not.toBeFocused();
    await page.evaluate(() => {
      const viewport = window.visualViewport!;
      Reflect.deleteProperty(viewport, "height");
      viewport.dispatchEvent(new Event("resize"));
    });
    await dialog.getByRole("button", { name: "Close", exact: true }).tap();
    await expect(dialog).toBeHidden();
    await expect(trigger).toContainText(sonnet.label);
  });

  // A phone's keyboard has no Shift+Enter, so its return key starts a line and the button sends.
  test("Enter in the message box starts a line, and the button sends", async ({ page }) => {
    const id = await seed(page, PLATE);
    let sent = 0;
    await page.route("**/api/chat", (route) => {
      sent++;
      return route.fulfill({ status: 200, headers: { "content-type": "text/event-stream" }, body: uiStream([{ type: "start" }, { type: "finish" }]) });
    });
    await open(page, id);
    await page.getByRole("navigation", { name: "Views" }).getByRole("tab", { name: "Chat" }).tap();
    const box = page.getByPlaceholder(/Describe a part/);
    await box.tap();
    await page.keyboard.type("one");
    await page.keyboard.press("Enter");
    await page.keyboard.type("two");
    await expect(box).toHaveValue("one\ntwo");
    expect(sent).toBe(0);
    await page.getByRole("button", { name: "Build", exact: true }).tap();
    await expect.poll(() => sent).toBe(1);
  });

  // So while the model works, a button beside Stop queues what is written.
  test("while the model works, the button beside Stop queues what is written", async ({ page }) => {
    const id = await seed(page, PLATE);
    await streamTurn(page);
    await open(page, id);
    await page.getByRole("navigation", { name: "Views" }).getByRole("tab", { name: "Chat" }).tap();
    const box = page.getByPlaceholder(/Describe a part/);
    await box.tap();
    await page.keyboard.type("a plate");
    await page.getByRole("button", { name: "Build", exact: true }).tap();
    await page.waitForFunction(() => (window as any).__chat != null);
    await page.evaluate(() => (window as any).__chat.send({ type: "start", messageMetadata: { turn: "turn-p" } }));
    await expect(page.getByRole("button", { name: "Stop" })).toBeVisible();
    await box.tap();
    await page.keyboard.type("make it red");
    await page.keyboard.press("Enter");
    await expect(box).toHaveValue("make it red\n");
    await page.getByRole("button", { name: "Queue", exact: true }).tap();
    await expect(page.getByRole("region", { name: "Queued messages" }).getByRole("listitem")).toHaveText(["make it red"]);
    await expect(box).toHaveValue("");
  });
});

/**
 * Pictures are named as Claude Code names them: a number on each thumbnail,
 * its name put in the text at the cursor, taken out again with the picture,
 * never given twice in one message, and sent with each picture after its
 * name, which the transcript shows on the picture.
 */
test("attached pictures are numbered, named in the text, and sent under those names", async ({ page }) => {
  const id = await seed(page, PLATE);
  let body: { messages: Array<{ role: string; parts: Array<{ type: string; text?: string; mediaType?: string }> }> } | undefined;
  await page.route("**/api/chat", (route) => {
    body = route.request().postDataJSON();
    return route.fulfill({ status: 200, headers: { "content-type": "text/event-stream" }, body: uiStream([{ type: "start" }, { type: "finish" }]) });
  });
  await open(page, id);
  const box = page.getByPlaceholder(/Describe a part/);
  const form = page.locator("form").filter({ has: box });
  const paste = () =>
    page.evaluate((b64) => {
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      const data = new DataTransfer();
      data.items.add(new File([bytes], "pasted.png", { type: "image/png" }));
      document.querySelector("textarea")!.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
    }, PNG.toString("base64"));

  await box.click();
  await page.keyboard.type("a knob like");
  await paste();
  await expect(box).toHaveValue("a knob like [Image #1] ");
  await page.keyboard.type("on a plate like");
  await paste();
  await expect(box).toHaveValue("a knob like [Image #1] on a plate like [Image #2] ");
  await expect(form.getByText("#1", { exact: true })).toBeVisible();
  await expect(form.getByText("#2", { exact: true })).toBeVisible();

  // Removing the first takes its name out of the text; the next picture is #3, not #1 again.
  await form.getByTitle("remove [Image #1] pasted.png").click();
  await expect(box).toHaveValue("a knob like on a plate like [Image #2] ");
  await expect(form.getByText("#1", { exact: true })).toHaveCount(0);
  await paste();
  await expect(box).toHaveValue("a knob like on a plate like [Image #2] [Image #3] ");
  await expect(form.getByText("#3", { exact: true })).toBeVisible();

  await page.getByRole("button", { name: "Build", exact: true }).click();
  await expect.poll(() => body).toBeTruthy();
  const sent = [...body!.messages].reverse().find((m) => m.role === "user")!;
  expect(sent.parts.map((p) => p.text ?? p.mediaType)).toEqual(["a knob like on a plate like [Image #2] [Image #3]", "[Image #2]", "image/jpeg", "[Image #3]", "image/jpeg"]);
  // The transcript shows the pictures under the same names; the box starts again from #1.
  const transcript = page.getByRole("log");
  await expect(transcript.getByText("[Image #2]", { exact: true })).toBeVisible();
  await expect(transcript.getByText("[Image #3]", { exact: true })).toBeVisible();
  await paste();
  await expect(box).toHaveValue("[Image #1] ");
});

/**
 * Files picked together are read each on its own: one the browser cannot
 * read as a picture — a HEIC, which Chromium does not decode — is named in
 * the transcript with why, and the others are attached.
 */
test("a picture the browser cannot read is refused by name, and the files picked with it are attached", async ({ page }) => {
  const id = await seed(page, PLATE);
  await open(page, id);
  const panel = page.getByRole("complementary", { name: "Conversation" });
  const box = page.getByPlaceholder(/Describe a part/);
  const form = page.locator("form").filter({ has: box });
  await panel.locator('input[type="file"]').setInputFiles([
    { name: "front.png", mimeType: "image/png", buffer: PNG },
    { name: "IMG_0412.HEIC", mimeType: "image/heic", buffer: Buffer.from("not a picture") },
    { name: "side.png", mimeType: "image/png", buffer: PNG },
  ]);
  await expect(form.locator("img[title]")).toHaveCount(2);
  await expect(form.locator('img[title="front.png"]')).toHaveCount(1);
  await expect(form.locator('img[title="side.png"]')).toHaveCount(1);
  await expect(box).toHaveValue("[Image #1] [Image #2] ");
  await expect(page.getByRole("log").getByText("Could not attach IMG_0412.HEIC: this browser could not read the picture")).toBeVisible();
});

/**
 * A picture takes a moment to be made ready (downscaled in the browser), a
 * phone's longer: a message sent meanwhile waits for it, with a tile saying
 * so, rather than going without it and leaving it in the box as the next
 * message's.
 */
test("a message waits for a picture still being read, and goes with it", async ({ page }) => {
  const id = await seed(page, PLATE);
  const bodies: Array<{ messages: Array<{ role: string; parts: Array<{ type: string; text?: string; mediaType?: string }> }> }> = [];
  await page.route("**/api/chat", (route) => {
    bodies.push(route.request().postDataJSON());
    return route.fulfill({ status: 200, headers: { "content-type": "text/event-stream" }, body: uiStream([{ type: "start" }, { type: "finish" }]) });
  });
  // A picture attached is read until the test lets it go; the viewport's own pictures are not held.
  await page.addInitScript(() => {
    const real = window.createImageBitmap.bind(window) as (...a: unknown[]) => Promise<ImageBitmap>;
    const held = new Promise<void>((release) => ((window as any).__release = release));
    window.createImageBitmap = (async (...args: unknown[]) => {
      if (args[0] instanceof File) await held;
      return real(...args);
    }) as typeof createImageBitmap;
  });
  await open(page, id);
  const panel = page.getByRole("complementary", { name: "Conversation" });
  const box = page.getByPlaceholder(/Describe a part/);
  const form = page.locator("form").filter({ has: box });
  await box.fill("a knob like this");
  await panel.locator('input[type="file"]').setInputFiles({ name: "knob.png", mimeType: "image/png", buffer: PNG });
  await expect(form.getByRole("status", { name: "Reading what was attached" })).toBeVisible();
  await box.press("Enter");
  await expect(page.getByRole("button", { name: "Build", exact: true })).toBeDisabled();
  await page.evaluate(() => (window as any).__release());
  await expect(form.locator('img[title="knob.png"]')).toHaveCount(1);
  await expect(box).toHaveValue("a knob like this [Image #1] ");
  await box.press("Enter");
  await expect.poll(() => bodies.length).toBeGreaterThan(0);
  const sent = bodies.map((b) => [...b.messages].reverse().find((m) => m.role === "user")!.parts.map((p) => p.text ?? p.mediaType));
  expect(sent).toEqual([["a knob like this [Image #1]", "[Image #1]", "image/jpeg"]]);
});

/** A file copied where files are kept and pasted is attached as a dropped or picked one is: for the project, named [File #1]. */
test("a file pasted is attached for the project, as one dropped or picked", async ({ page }) => {
  const id = await seed(page, PLATE);
  await open(page, id);
  const box = page.getByPlaceholder(/Describe a part/);
  const form = page.locator("form").filter({ has: box });
  await box.click();
  await page.evaluate(() => {
    const data = new DataTransfer();
    data.items.add(new File(["%PDF-1.7"], "bracket drawing.pdf", { type: "application/pdf" }));
    document.querySelector("textarea")!.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  });
  await expect(form.getByTitle(/^\[File #1\] bracket drawing\.pdf: added to the project's files/)).toBeVisible();
  await expect(box).toHaveValue("[File #1] ");
});


/** The coding agents as Settings' Coding agents is told of them (/api/agent/setup): each not installed, unless said otherwise. */
const setupOf = (over: Record<string, Partial<AgentSetup>> = {}): AgentSetup[] =>
  (
    [
      { id: "claude", name: "Claude Code", installCmd: "curl -fsSL https://claude.ai/install.sh | bash", loginCmd: "claude auth login" },
      { id: "codex", name: "Codex", installCmd: "curl -fsSL https://chatgpt.com/codex/install.sh | sh", loginCmd: "codex login" },
      { id: "opencode", name: "opencode", installCmd: "curl -fsSL https://opencode.ai/v2/install | bash", loginCmd: "opencode auth login --standalone", free: "Offers opencode's own free models with no sign-in." },
    ] as const
  ).map((a) => ({ installed: false, version: null, signedIn: null, ...a, ...over[a.id] }));

test("on the person's own machine Settings' Coding agents reports read-only status with copyable CLI commands, refreshes with Check again, and opens from the notice, Settings button and model picker", async ({ page }) => {
  const id = await seed(page, PLATE);
  await models(page, { agents: [] });
  let agents = setupOf();
  await page.route("**/api/agent/setup*", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ agents }) }));
  await open(page, id);
  const panel = page.getByRole("complementary", { name: "Conversation" });
  const settings = page.getByRole("dialog", { name: "Settings" });
  const window = settings.getByRole("tabpanel", { name: /^Coding agents/ });
  const row = (name: string) => window.getByRole("listitem", { name, exact: true });

  // From the notice of nothing to build with.
  await panel.getByRole("note").getByRole("button", { name: "Set up coding agent" }).click();
  for (const name of ["Claude Code", "Codex", "opencode"]) {
    await expect(row(name).getByTestId("agent-state")).toHaveText("Not installed");
  }
  await expect(row("Claude Code")).toContainText("curl -fsSL https://claude.ai/install.sh | bash");
  await expect(row("Codex")).toContainText("curl -fsSL https://chatgpt.com/codex/install.sh | sh");
  await expect(row("opencode")).toContainText("Free models included — no paid plan needed");

  // Installed externally, then refreshed with Check again: shows version and copyable sign-in command.
  agents = setupOf({ claude: { installed: true, version: "2.1.332", signedIn: false } });
  const listed = page.waitForRequest("**/api/agent/coding-agents");
  await window.getByRole("button", { name: "Check again" }).click();
  await expect(row("Claude Code").getByTestId("agent-state")).toHaveText("2.1.332 · Not signed in");
  await expect(row("Claude Code")).toContainText("claude auth login");
  await listed;

  // From Settings' button, which nothing to build with dots and opens on it; and from the model button, once it has something to offer. Its × closes it, as Escape does.
  await settings.getByRole("button", { name: "Close" }).click();
  await expect(settings).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Settings" })).toHaveAttribute("title", "Settings: Coding agents — setup needed");
  await page.getByRole("button", { name: "Settings" }).click();
  await expect(row("Claude Code").getByTestId("agent-state")).toHaveText("2.1.332 · Not signed in");
  await page.keyboard.press("Escape");
  const sonnet = { id: "acp/opencode/opencode/big-pickle", name: "opencode/big-pickle", label: "Big Pickle", levels: [] };
  await page.unroute("**/api/agent/coding-agents");
  await page.route("**/api/agent/coding-agents", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ agents: [{ id: "acp/opencode", name: "opencode", about: "opencode on this machine.", models: [sonnet] }] }) }));
  await panel.getByRole("note").getByRole("button", { name: "Check again" }).click();
  await panel.getByLabel("Model", { exact: true }).click();
  await page.getByRole("dialog", { name: "Model" }).getByRole("button", { name: "Coding agents…" }).click();
  await expect(window).toBeVisible();
  // Something to build with: neither waits on the person now.
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: "Settings" })).toHaveAttribute("title", "Settings");
});

test("a coding agent too old to run here says so in its row with the update command and no sign-in command", async ({ page }) => {
  const id = await seed(page, PLATE);
  await models(page, { agents: [] });
  const tooOld = "Antigravity 1.1.24 is too old to run here: run the install command to update it.";
  const agents = [...setupOf(), { id: "agy", name: "Antigravity", installed: true, version: "1.1.24", signedIn: null, tooOld, installCmd: "curl -fsSL https://antigravity.google/cli/install.sh | bash", loginCmd: "agy acp --login" } as AgentSetup];
  await page.route("**/api/agent/setup*", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ agents }) }));
  await page.goto(`/?session=${id}&settings=agents`);
  const row = page.getByRole("dialog", { name: "Settings" }).getByRole("listitem", { name: "Antigravity", exact: true });
  await expect(row.getByTestId("agent-state")).toHaveText(tooOld);
  await expect(row).toContainText("curl -fsSL https://antigravity.google/cli/install.sh | bash");
  await expect(row).not.toContainText("agy acp --login");
});

test("a message to a coding agent that is not signed in on the person's machine is not sent: the note above the box says so, the message stays, and its Sign in opens Settings' Coding agents showing the CLI login command", async ({ page }) => {
  const id = await seed(page, PLATE);
  const opus = { id: "acp/claude/opus", name: "anthropic/claude-opus-5-5", label: "Claude Opus 5.5", levels: ["low", "high"] };
  await models(page, { agents: [{ id: "acp/claude", name: "Claude Code", about: "Claude Code on this machine.", models: [opus] }] });
  const agents = setupOf({ claude: { installed: true, version: "2.1.332", signedIn: false } });
  const posts: unknown[] = [];
  await page.route("**/api/agent/setup*", (route) => {
    if (route.request().method() === "POST") posts.push(route.request().postDataJSON());
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ agents }) });
  });
  const sent: unknown[] = [];
  await page.route("**/api/chat", (route) => (sent.push(route.request().postDataJSON()), route.fulfill({ status: 500 })));
  await open(page, id);
  const panel = page.getByRole("complementary", { name: "Conversation" });
  await expect(panel.getByLabel("Model", { exact: true })).toHaveText("Claude Opus 5.5 · High");
  const box = page.locator('textarea[aria-label="Message to the model"]');
  await box.fill("a plate");
  await panel.getByRole("button", { name: "Build", exact: true }).click();
  const note = panel.getByRole("note").filter({ hasText: "Claude Code is not signed in on this computer." });
  await expect(note).toContainText("Sign in once, then Build again: your message is still here.");
  await expect(box).toHaveValue("a plate");
  expect(sent).toEqual([]);

  await note.getByRole("button", { name: "Sign in" }).click();
  const row = page.getByRole("dialog", { name: "Settings" }).getByRole("tabpanel", { name: /^Coding agents/ }).getByRole("listitem", { name: "Claude Code", exact: true });
  await expect(row).toContainText("claude auth login");
  expect(posts).toEqual([]);
  await expect(note).toHaveCount(0);
});

test("on the person's own machine the page starts on a coding agent that can answer: one installed and not signed in is passed over for one on its own free models", async ({ page }) => {
  const id = await seed(page, PLATE);
  const opus = { id: "acp/claude/opus", name: "anthropic/claude-opus-5-5", label: "Claude Opus 5.5", levels: ["low", "high"] };
  const pickle = { id: "acp/opencode/opencode/big-pickle", name: "opencode/big-pickle", label: "Big Pickle", levels: [] };
  await models(page, { agents: [{ id: "acp/claude", name: "Claude Code", about: "Claude Code on this machine.", models: [opus] }, { id: "acp/opencode", name: "opencode", about: "opencode on this machine.", models: [pickle] }] });
  const agents = setupOf({ claude: { installed: true, version: "2.1.332", signedIn: false }, opencode: { installed: true, version: "1.2.0", signedIn: false } });
  await page.route("**/api/agent/setup*", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ agents }) }));
  await open(page, id);
  await expect(page.getByRole("complementary", { name: "Conversation" }).getByLabel("Model", { exact: true })).toHaveText("Big Pickle");
});

test("a message to a coding agent sent before the page knows whether it is signed in waits to know: not signed in, it is not sent", async ({ page }) => {
  const id = await seed(page, PLATE);
  const opus = { id: "acp/claude/opus", name: "anthropic/claude-opus-5-5", label: "Claude Opus 5.5", levels: ["low", "high"] };
  await models(page, { agents: [{ id: "acp/claude", name: "Claude Code", about: "Claude Code on this machine.", models: [opus] }] });
  // The agents' status late, as `claude auth status` is a second or two after the page opens.
  let answer = () => {};
  const late = new Promise<void>((r) => (answer = r));
  await page.route("**/api/agent/setup*", async (route) => {
    await late;
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ agents: setupOf({ claude: { installed: true, version: "2.1.332", signedIn: false } }) }) });
  });
  const sent: unknown[] = [];
  await page.route("**/api/chat", (route) => (sent.push(route.request().postDataJSON()), route.fulfill({ status: 500 })));
  await open(page, id);
  const panel = page.getByRole("complementary", { name: "Conversation" });
  await expect(panel.getByLabel("Model", { exact: true })).toHaveText("Claude Opus 5.5 · High");
  await page.locator('textarea[aria-label="Message to the model"]').fill("a plate");
  await panel.getByRole("button", { name: "Build", exact: true }).click();
  answer();
  await expect(panel.getByRole("note").filter({ hasText: "Claude Code is not signed in on this computer." })).toBeVisible();
  await expect(page.locator('textarea[aria-label="Message to the model"]')).toHaveValue("a plate");
  expect(sent).toEqual([]);
});

test("a new part is named by the address once a turn on it has ended, though the turn built nothing yet, its message sent, so a reload opens it", async ({ page }) => {
  const sent: string[] = [];
  await page.route("**/api/chat", (route) => {
    sent.push((route.request().postDataJSON() as { sessionId: string }).sessionId);
    return route.fulfill({
      status: 200,
      headers: { "content-type": "text/event-stream" },
      body: uiStream([{ type: "start" }, { type: "text-start", id: "t1" }, { type: "text-delta", id: "t1", delta: "How wide is the shelf?" }, { type: "text-end", id: "t1" }, { type: "finish" }]),
    });
  });
  await page.goto("/");
  await expect(page).not.toHaveURL(/[?&]session=/);
  await page.locator('textarea[aria-label="Message to the model"]').fill("a shelf bracket");
  await page.getByRole("complementary", { name: "Conversation" }).getByRole("button", { name: "Build", exact: true }).click();
  await expect(page).toHaveURL(/[?&]session=/);
  expect(sent).toEqual([new URL(page.url()).searchParams.get("session")]);
});

test("a new part is named by the address as the server answers its first message, the turn still running, so a reload while a coding agent thinks opens it", async ({ page }) => {
  await streamTurn(page);
  const documents = new Set<string>();
  page.on("request", (r) => {
    const of = /\/api\/session\/([^/]+)\//.exec(new URL(r.url()).pathname);
    if (of) documents.add(of[1]);
  });
  await page.goto("/");
  const panel = page.getByRole("complementary", { name: "Conversation" });
  await page.locator('textarea[aria-label="Message to the model"]').fill("a shelf bracket");
  await expect(page).not.toHaveURL(/[?&]session=/);
  await panel.getByRole("button", { name: "Build", exact: true }).click();
  await page.waitForFunction(() => (window as any).__chat != null);
  await page.evaluate(() => {
    const chat = (window as any).__chat;
    chat.send({ type: "start" });
    chat.send({ type: "reasoning-start", id: "r1" });
    chat.send({ type: "reasoning-delta", id: "r1", delta: "A bracket carries the shelf on a cantilever." });
  });
  await expect(page).toHaveURL(/[?&]session=/);
  // The page is the one it was: the message stands, and the answer goes on arriving.
  await expect(panel.getByText("a shelf bracket")).toBeVisible();
  await page.evaluate(() => {
    const chat = (window as any).__chat;
    chat.send({ type: "reasoning-end", id: "r1" });
    chat.send({ type: "text-start", id: "t1" });
    chat.send({ type: "text-delta", id: "t1", delta: "How wide is the shelf?" });
  });
  await expect(panel.getByText("How wide is the shelf?")).toBeVisible();
  await expect(panel.getByRole("button", { name: "Stop" })).toBeVisible();
  // One document all along: the step the address named was no other one on the way.
  expect([...documents]).toEqual([new URL(page.url()).searchParams.get("session")]);
});

test("every field of a part's page has a name, as a browser's autofill asks: DevTools lists a field with neither a name nor an id as an issue", async ({ page }) => {
  const id = await seed(page, py(`show(${block(20)})`));
  await open(page, id);
  // The message box, the picker its + opens, and the program panel's search.
  await expect(page.locator('textarea[aria-label="Message to the model"]')).toBeVisible();
  await expect(page.locator('input[aria-label="Upload files"]')).toBeAttached();
  await expect(page.locator('input[aria-label="Search parameters"]')).toBeAttached();
  const unnamed = await page.evaluate(() => [...document.querySelectorAll("input, textarea, select")].filter((field) => !field.id && !field.getAttribute("name")).map((field) => field.getAttribute("aria-label") ?? field.outerHTML.slice(0, 80)));
  expect(unnamed).toEqual([]);
});

/**
 * Today at noon, which the page's clock is held at where a window's reset is said: an hour on is today's ("at 13:00")
 * whenever the tests run, where the clock's own time an hour before midnight made it tomorrow's ("Sun at 00:10").
 */
const noon = () => new Date(new Date().setHours(12, 0, 0, 0));

/** Claude Code subscription rate-limit windows (@platform/agent/acp/limits.ts): 5-hour window nearly used, weekly a third. */
const WINDOWS = (now: number, five: "near" | "reached" = "near") => [
  { id: "five_hour", label: "5-hour", used: five === "near" ? 0.91 : 1, resetsAt: now + 60 * 60_000, state: five, at: now },
  { id: "seven_day", label: "Weekly", used: 0.34, resetsAt: now + 3 * 86_400_000, state: "ok", at: now },
];

test("a coding agent's subscription windows, as it said them, show under its tab in the picker, and above the message box where the next message runs into one used up or nearly", async ({ page }) => {
  const id = await seed(page, PLATE);
  const opus = { id: "acp/claude/opus", name: "anthropic/claude-opus-5-5", label: "Claude Opus 5.5", levels: ["low", "high"] };
  const now = noon();
  await page.clock.setFixedTime(now);
  const claude = (five: "near" | "reached") => ({ id: "acp/claude", name: "Claude Code", about: "Claude Code on this machine.", models: [opus], limits: WINDOWS(now.getTime(), five) });
  await models(page, { agents: [claude("near")] });
  await open(page, id);
  const panel = page.getByRole("complementary", { name: "Conversation" });
  const note = panel.getByRole("note", { name: "Usage limit" });
  await expect(note).toHaveText(/^91% of your Claude Code 5-hour limit is used; it resets at \d\d:\d\d( [AP]M)?\. A long turn may stop when it runs out\.$/);
  await panel.getByLabel("Model", { exact: true }).click();
  const limits = page.getByRole("dialog").getByRole("list", { name: "Usage limits" });
  await expect(limits.getByRole("listitem")).toHaveText([/^5-hour91% used, resets at /, /^Weekly34% used, resets \w{3} at /]);
  await page.keyboard.press("Escape");

  // Used up: a message now would be refused, and the page says so before it is sent.
  await page.unroute("**/api/agent/coding-agents");
  await page.route("**/api/agent/coding-agents", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ agents: [claude("reached")] }) }));
  await page.reload();
  await expect(note).toHaveText(/^Claude Code's 5-hour limit is used up until it resets at \d\d:\d\d( [AP]M)?: a message to it now would be refused\. Choose another model, or send then\.$/);
});

test("a coding agent's running turn says beside its line how much of each subscription window its agent says is used", async ({ page }) => {
  const id = await seed(page, PLATE);
  await page.route(`**/api/session/${id}/messages`, (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ messages: STORED }) }));
  const now = noon();
  await page.clock.setFixedTime(now);
  const live = { ...RECORD, turn: "turn-2", agent: "Claude Code", state: "running", startedAt: now.getTime() - 5_000, endedAt: undefined, limits: WINDOWS(now.getTime()) };
  await page.route(`**/api/session/${id}/turns`, (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ turns: [RECORD, live] }) }));
  await interceptEvents(page, id, { passthrough: false, initial: [{ rev: 1, running: "turn-2" }] });
  await open(page, id);
  await expect(page.getByTestId("turn-limits")).toHaveText("5-hour 91% · Weekly 34%");
  await expect(page.getByTestId("turn-limits")).toHaveAttribute("title", /^5-hour: 91% used, resets at .+\nWeekly: 34% used, resets \w{3} at /);
});

/**
 * A part left lets go of its conversation: what the rail asks the server of
 * the document is made apart from the rail's render (Conversation.tsx
 * `readOf`), so the queries react-query keeps for minutes after hold no
 * stage, and through it no page of the part left. Chromium's count of the
 * page's nodes, once collected, is then about the nodes on screen.
 *
 * The page is React's development build, which keeps for its DevTools each
 * fiber that scheduled an update in a lane not yet rendered (its root's
 * `pendingUpdatersLaneMap`, kept where a DevTools hook is, which the
 * dev server's fast refresh installs), and lets go of them only when that
 * lane renders. On a loaded machine the conversation's scroll, which sets
 * state at scroll priority as it sticks to the bottom, was still waiting
 * when the click that leaves deleted it: the lane went with it unrendered,
 * and its fibers held the part left's whole page (2,887 or 3,287 nodes) until
 * an update at that priority came, in a third of loaded checks. A
 * production build keeps none, so it is let go of before the count.
 */
test("a part left lets go of its conversation's page: the nodes the browser holds are about those on screen", async ({ page }) => {
  const [left, other] = [await seed(page, PLATE), await seed(page, PLATE)];
  expect((await page.request.post(`/api/session/${other}/document`, { data: { op: "title", title: `Another plate ${other}` } })).ok()).toBe(true);
  const said = (t: number) => [
    { id: `u${t}`, role: "user", parts: [{ type: "text", text: `make it ${t} mm longer` }] },
    { id: `a${t}`, role: "assistant", metadata: { turn: `turn-${t}` }, parts: [{ type: "text", text: `Done: **version ${t}**, ${t} mm longer.` }] },
  ];
  const stored = Array.from({ length: 100 }, (_, t) => said(t)).flat();
  await page.route(`**/api/session/${left}/messages`, (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ messages: stored }) }));
  await open(page, left);
  await expect(page.getByRole("log", { name: "Conversation" }).getByText("make it 99 mm longer")).toBeVisible();
  // The other part, from the menu, as a person goes.
  await page.getByTitle(/^Switch or rename/).click();
  await page.getByRole("dialog").getByRole("button", { name: new RegExp(`^Another plate ${other}`) }).click();
  await expect(page).toHaveURL((url) => url.searchParams.get("session") === other);
  await page.waitForFunction(() => (window as any).__viewport?.shown != null);
  await expect(page.getByRole("log", { name: "Conversation" }).getByText("make it 99 mm longer")).toHaveCount(0);
  await page.evaluate(() => {
    const root = document.getElementById("app") ?? document;
    const container = Object.entries(root).find(([k]) => k.startsWith("__reactContainer$"))?.[1] as { stateNode: { pendingUpdatersLaneMap?: Array<Set<unknown>> } };
    for (const lane of container.stateNode.pendingUpdatersLaneMap ?? []) lane.clear();
  });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Performance.enable");
  await cdp.send("HeapProfiler.collectGarbage");
  const held = (await cdp.send("Performance.getMetrics")).metrics.find((m) => m.name === "Nodes")!.value;
  const shown = await page.evaluate(() => document.getElementsByTagName("*").length);
  expect(held, `${held} nodes held, ${shown} on screen`).toBeLessThan(shown * 2 + 500);
});
