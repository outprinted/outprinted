import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, type Page } from "@playwright/test";
import { block, py } from "../src/cad/build123d/programs.testing";
import { mcp } from "./mcp";
import { newId, PNG, seed, test, uiStream } from "./page";

/**
 * The Files tab through the real page: a STEP added by Upload, placed in the
 * part with Use in part — built, with no model — and kept while the part
 * reads it, a file removed and brought back by Undo, a file and a photo added in the message box going into the
 * project with the message, sent at once and given back when it cannot go
 * in, and a file opened in place of the list, from it or from a link to it:
 * the program to read, sideways to its widest line, a note to edit, read again when the project changes
 * and only then.
 */
const STEP = readFileSync(join(import.meta.dirname, "..", "src", "engine", "fixtures", "bracket.step"));

async function open(page: Page): Promise<string> {
  const id = newId("e2e-files");
  await page.goto(`/?session=${id}`);
  await page.getByRole("tab", { name: "Files" }).click();
  return id;
}

const row = (page: Page, path: string) => page.locator(`[data-testid="file-row"][data-path="${path}"]`);

/** A plate, the program of most of these documents. */
const PLATE = py(`show(${block(80, 40, 10)})`);

test("a STEP file is added, used in the part as it is, kept while the part reads it, and a file removed is brought back", async ({ page }) => {
  const id = await open(page);
  await expect(page.getByText(/Nothing beside main\.py yet/)).toBeVisible();
  await page.getByTestId("files-input").setInputFiles({ name: "bracket.step", mimeType: "application/octet-stream", buffer: STEP });
  await expect(row(page, "assets/bracket.step")).toBeVisible();
  // A new document's first files wait for its first build, and the list says so.
  await expect(page.getByText("Unbuilt changes: these are the files the next build will have.")).toBeVisible();

  await row(page, "assets/bracket.step").getByRole("button", { name: "Use in part" }).click();
  // Built as the first version, with no model involved: the part is the file.
  await page.waitForFunction(() => (window as any).__viewport?.shown != null);
  await expect(row(page, "assets/bracket_step.py")).toBeVisible();
  // Placed once: the row says so, and offers no second placement.
  await expect(row(page, "assets/bracket.step").getByText("In part")).toBeVisible();
  await expect(row(page, "assets/bracket.step").getByRole("button", { name: "Use in part" })).toHaveCount(0);
  await expect(page.getByText("Unbuilt changes: these are the files the next build will have.")).toHaveCount(0);
  const files = (await (await page.request.get(`/api/session/${id}/files`)).json()) as { files: Array<{ path: string }> };
  expect(files.files.map((f) => f.path)).toEqual(expect.arrayContaining(["assets/bracket.step", "assets/bracket_step.py", "main.py"]));
  const main = await (await page.request.get(`/api/session/${id}/file?path=main.py`)).text();
  expect(main).toContain("from assets.bracket_step import *");
  expect(main).toContain("show_object(bracket_step())");

  // The STEP cannot go: the program reads it.
  await row(page, "assets/bracket.step").getByRole("button", { name: "More for bracket.step" }).click();
  await page.getByRole("menuitem", { name: "Remove" }).click();
  await page.getByRole("dialog", { name: "Remove file?" }).getByRole("button", { name: "Remove" }).click();
  await expect(page.getByRole("alert")).toContainText("the program did not build with that change (FileNotFoundError in importers.py: assets/bracket.step");
  await expect(row(page, "assets/bracket.step")).toBeVisible();
  // A file it does not read can: a version of its own, and Undo brings it back, by Ctrl+Z outside a text box (the browser tests' one press of it).
  expect((await (await page.request.put(`/api/session/${id}/file?path=notes/fit.md`, { data: { text: "# Fit\n", was: null } })).json()).ok).toBe(true);
  await row(page, "notes/fit.md").getByRole("button", { name: "More for fit.md" }).click();
  await page.getByRole("menuitem", { name: "Remove" }).click();
  await page.getByRole("dialog", { name: "Remove file?" }).getByRole("button", { name: "Remove" }).click();
  await expect(row(page, "notes/fit.md")).toHaveCount(0);
  await page.locator("body").click({ position: { x: 1, y: 1 } });
  await page.keyboard.press("Control+z");
  await expect(row(page, "notes/fit.md")).toBeVisible();
});

test("a file and a photo added in the message box go into the project with the message, each under a name of its own", async ({ page }) => {
  const id = await open(page);
  const sent: Array<{ added?: string[]; parts: string[] }> = [];
  await page.route("**/api/chat", (route) => {
    const body = route.request().postDataJSON() as { asked?: { added?: string[] }; messages: Array<{ role: string; parts: Array<{ type: string; text?: string; mediaType?: string }> }> };
    const message = [...body.messages].reverse().find((m) => m.role === "user")!;
    sent.push({ added: body.asked?.added, parts: message.parts.map((p) => p.text ?? p.mediaType ?? p.type) });
    return route.fulfill({ status: 200, headers: { "content-type": "text/event-stream" }, body: uiStream([{ type: "start" }, { type: "finish" }]) });
  });
  const paths = async () => ((await (await page.request.get(`/api/session/${id}/files`)).json()) as { files: Array<{ path: string }> }).files.map((f) => f.path);
  const box = page.getByLabel("Message to the model");
  // The + menu's picker, as the menu's Add item opens it.
  await page.getByLabel("Upload files").setInputFiles({ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("M3 holes, 8 mm in from the corners") });
  // A chip with its name, where a photo would show its picture.
  await expect(page.getByTitle("[File #1] notes.txt: added to the project's files when this is sent")).toBeVisible();
  // Named in the text as a picture is, so the words can point at it.
  await expect(box).toHaveValue("[File #1] ");
  await page.getByLabel("Upload files").setInputFiles({ name: "knob.png", mimeType: "image/png", buffer: PNG });
  await expect(box).toHaveValue("[File #1] [Image #1] ");
  await page.getByRole("button", { name: "Build", exact: true }).click();
  // In the project before the turn starts, the original photo file alongside the
  // JPEG preview the model is sent: the model sees it in the message and is told where each one is.
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0].added).toEqual(["[File #1] assets/notes.txt", "[Image #1] assets/knob.png"]);
  expect(sent[0].parts).toContain("image/jpeg");
  expect(await paths()).toEqual(expect.arrayContaining(["assets/notes.txt", "assets/knob.png"]));
  await expect(page.getByText("Added to the project: [File #1] assets/notes.txt, [Image #1] assets/knob.png")).toBeVisible();

  // A photo of the same name sent later is a file of its own, so the path the first message named keeps its photo.
  await page.getByLabel("Upload files").setInputFiles({ name: "knob.png", mimeType: "image/png", buffer: PNG });
  await page.getByRole("button", { name: "Build", exact: true }).click();
  await expect.poll(() => sent.length).toBe(2);
  expect(sent[1].added).toEqual(["[Image #1] assets/knob-2.png"]);
  expect(await paths()).toEqual(expect.arrayContaining(["assets/knob.png", "assets/knob-2.png"]));
});

test("the box empties and the message shows while its photo goes into the project; one that cannot go in comes back to the box with the reason", async ({ page }) => {
  const id = await open(page);
  let sent = 0;
  await page.route("**/api/chat", (route) => {
    sent++;
    return route.fulfill({ status: 200, headers: { "content-type": "text/event-stream" }, body: uiStream([{ type: "start" }, { type: "finish" }]) });
  });
  // The upload is held until the test lets it go, as a slow one would be.
  let release!: () => void;
  const held = new Promise<void>((done) => (release = done));
  await page.route(`**/api/session/${id}/files`, async (route) => {
    if (route.request().method() === "POST") await held;
    return route.fallback();
  });
  const box = page.getByLabel("Message to the model");
  await page.getByLabel("Upload files").setInputFiles({ name: "knob.png", mimeType: "image/png", buffer: PNG });
  await box.pressSequentially("like this");
  await page.getByRole("button", { name: "Build", exact: true }).click();
  await expect(box).toHaveValue("");
  await expect(page.getByTitle("remove [Image #1] knob.png")).toHaveCount(0);
  await expect(page.getByText("Adding to the project: [Image #1] knob.png")).toBeVisible();
  expect(sent).toBe(0);
  release();
  await expect(page.getByText("Added to the project: [Image #1] assets/knob.png")).toBeVisible();
  // The message goes once the photo is in, a moment after the page says so.
  await expect.poll(() => sent).toBe(1);

  await page.unroute(`**/api/session/${id}/files`);
  await page.route(`**/api/session/${id}/files`, (route) => (route.request().method() === "POST" ? route.fulfill({ status: 413, json: { ok: false, error: "12.0 MiB is more than a project may hold" } }) : route.fallback()));
  await page.getByLabel("Upload files").setInputFiles({ name: "big.png", mimeType: "image/png", buffer: PNG });
  // Attached, its name in the box, before the words: a picture still being read is named where the cursor is once it is ready.
  await expect(box).toHaveValue("[Image #1] ");
  await box.pressSequentially("this one");
  await page.getByRole("button", { name: "Build", exact: true }).click();
  await expect(page.getByText("Could not add big.png to the project: 12.0 MiB is more than a project may hold")).toBeVisible();
  // Nothing went to the model, nor stays in the transcript; the words and the photo, under its name, are back in the box.
  await expect(page.getByText("Adding to the project: [Image #1] big.png")).toHaveCount(0);
  await expect(box).toHaveValue("[Image #1] this one");
  await expect(page.getByTitle("remove [Image #1] big.png")).toBeVisible();
  expect(sent).toBe(1);
});

test("a file opens in place of the list: main.py highlighted to read, a note as Markdown to edit", async ({ page }) => {
  const id = await seed(page, py(`show(${block("length", 40, 10)})`, "# A plate\nlength = 80"), "e2e-files");
  const note = (text: string, was: string | null) => page.request.put(`/api/session/${id}/file?path=notes/fit.md`, { data: { text, was } }).then((r) => r.json());
  expect(await note("# Fit\n\nThe lid is **tight**.\n", null)).toMatchObject({ ok: true });
  // A new note where one is, or a write over text it was not read as, is refused rather than written over.
  expect(await note("x", null)).toMatchObject({ ok: false, error: "notes/fit.md is in the project already" });
  expect(await note("x", "# Fit\n")).toMatchObject({ ok: false, error: expect.stringMatching(/changed since it was read/) });

  await page.goto(`/?session=${id}`);
  await page.getByRole("tab", { name: "Files" }).click();
  const view = page.getByTestId("file-view");
  await row(page, "main.py").getByRole("button", { name: "main.py", exact: true }).click();
  await expect(view.locator("pre")).toContainText("Box(length, 40, 10,");
  // Shiki loads after first paint; the program is plain text until then.
  await expect.poll(async () => new Set(await view.locator("pre span").evaluateAll((els) => els.map((el) => getComputedStyle(el).color))).size).toBeGreaterThan(2);
  await expect(view.getByRole("button", { name: "Edit" })).toHaveCount(0);
  await view.getByRole("button", { name: "Back to the files" }).click();

  await row(page, "notes/fit.md").getByRole("button", { name: "fit.md", exact: true }).click();
  await expect(view.getByRole("heading", { name: "Fit" })).toBeVisible();
  await expect(view.locator("strong")).toHaveText("tight");
  await view.getByRole("button", { name: "Edit" }).click();
  await view.getByRole("textbox").fill("# Fit\n\nThe lid is **loose** now.\n");
  // A write moves the project, and the page reads the note and the list again once it has the document as it stands, which may be after
  // the note shows the new text: so each write's reading is waited for before the next, and none of it is counted below.
  const listed = () => page.waitForResponse((r) => new URL(r.url()).pathname === `/api/session/${id}/files`);
  const saved = listed();
  await view.getByRole("button", { name: "Save" }).click();
  await expect(view.locator("strong")).toHaveText("loose");
  await saved;
  expect(await (await page.request.get(`/api/session/${id}/file?path=notes/fit.md`)).text()).toBe("# Fit\n\nThe lid is **loose** now.\n");
  // Written elsewhere, by another tab or an agent, the open note shows it…
  const written = listed();
  expect(await note("# Fit\n\nThe lid is **just right**.\n", "# Fit\n\nThe lid is **loose** now.\n")).toMatchObject({ ok: true });
  await expect(view.locator("strong")).toHaveText("just right");
  await written;
  // …and a write that leaves the project as it is, a new name, reads neither the note nor the list again.
  const reads: string[] = [];
  page.on("request", (r) => void ([`/api/session/${id}/file`, `/api/session/${id}/files`].includes(new URL(r.url()).pathname) && reads.push(r.url())));
  const call = await mcp(page);
  await call("open_document", { id });
  await call("set_title", { title: "Plate with a note" });
  await expect(page).toHaveTitle(/^Plate with a note/);
  await page.waitForTimeout(500);
  expect(reads).toEqual([]);
  // Each write a version, which History can take back.
  await page.getByRole("tab", { name: /^History/ }).click();
  await expect(page.getByText("edit notes/fit.md")).toHaveCount(2);
});

test("a line wider than the panel scrolls sideways to its end instead of being cut off", async ({ page }) => {
  const id = await seed(page, py(`show(${block("length", 40, 10)})`, `length = 80  # ${"a comment wider than the panel, ".repeat(8)}its end`), "e2e-files");
  await page.goto(`/?session=${id}`);
  await page.getByRole("tab", { name: "Files" }).click();
  const view = page.getByTestId("file-view");
  await row(page, "main.py").getByRole("button", { name: "main.py", exact: true }).click();
  const pre = view.locator("pre");
  await expect(pre).toContainText("its end");
  // The block clips what is drawn past its own edge (content-visibility), so it must be as wide as the line and the panel the one that scrolls.
  const widths = await pre.evaluate((el) => ({ clipped: el.scrollWidth - el.clientWidth, scrolls: el.parentElement!.scrollWidth - el.parentElement!.clientWidth }));
  expect(widths.clipped).toBe(0);
  expect(widths.scrolls).toBeGreaterThan(0);
});

test("a file a reply links to opens in Files, and a note links to files and shows pictures from its own folder", async ({ page }) => {
  const id = await seed(page, PLATE, "e2e-files");
  const add = (dir: string, name: string, mimeType: string, buffer: Buffer) => page.request.post(`/api/session/${id}/files`, { multipart: { dir, file: { name, mimeType, buffer } } }).then((r) => r.json());
  expect(await add("docs/images", "fit.png", "image/png", PNG)).toMatchObject({ ok: true });
  expect(await add("docs", "gerbers.zip", "application/zip", Buffer.from("PK"))).toMatchObject({ ok: true });
  const note = "# Fit\n\n![The fit](images/fit.png)\n\nMade by [the program](../main.py).\n";
  expect(await (await page.request.put(`/api/session/${id}/file?path=docs/fit.md`, { data: { text: note, was: null } })).json()).toMatchObject({ ok: true });

  // As an agent links what it wrote: each file where it is on the server's disk.
  const at = `file:///home/me/documents/workspaces/${id}`;
  const reply = `Written up in [fit.md](${at}/docs/fit.md), the board in [gerbers.zip](${at}/docs/gerbers.zip), after [their guide](file:///home/me/guide.md).`;
  await page.route("**/api/chat", (route) =>
    route.fulfill({ status: 200, headers: { "content-type": "text/event-stream" }, body: uiStream([{ type: "start" }, { type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: reply }, { type: "text-end", id: "t" }, { type: "finish" }]) }),
  );
  await page.goto(`/?session=${id}`);
  await page.getByLabel("Message to the model").fill("write it up");
  await page.getByRole("button", { name: "Build", exact: true }).click();
  await expect(page.getByText("after their guide.")).toBeVisible();
  await expect(page.getByRole("link", { name: "their guide" })).toHaveCount(0);

  await page.getByRole("link", { name: "fit.md" }).click();
  const view = page.getByTestId("file-view");
  await expect(view.getByRole("heading", { name: "Fit" })).toBeVisible();
  await expect.poll(() => view.getByRole("img", { name: "The fit" }).evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(1);
  await view.getByRole("link", { name: "the program" }).click();
  await expect(view.locator("pre")).toContainText("Box(80, 40, 10,");

  // One the page cannot show is saved.
  const saved = page.waitForEvent("download");
  await page.getByRole("link", { name: "gerbers.zip" }).click();
  expect((await saved).suggestedFilename()).toBe("gerbers.zip");
});

test("a file dropped on Files while the agent works is added once it has finished, not let go of", async ({ page }) => {
  await open(page);
  // A turn held open: the agent works until the test lets it end.
  let release = () => {};
  const held = new Promise<void>((r) => (release = r));
  await page.route("**/api/chat", async (route) => {
    await held;
    await route.fulfill({ status: 200, headers: { "content-type": "text/event-stream" }, body: uiStream([{ type: "start" }, { type: "finish" }]) });
  });
  await page.getByLabel("Message to the model").fill("a plate");
  await page.getByRole("button", { name: "Build", exact: true }).click();
  await expect(page.getByTestId("files")).toContainText("The agent is working");
  await page.evaluate((b64) => {
    const data = new DataTransfer();
    data.items.add(new File([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], "ref.png", { type: "image/png" }));
    const target = document.querySelector('[data-testid="files"]')!;
    target.dispatchEvent(new DragEvent("dragover", { dataTransfer: data, bubbles: true, cancelable: true }));
    target.dispatchEvent(new DragEvent("drop", { dataTransfer: data, bubbles: true, cancelable: true }));
  }, PNG.toString("base64"));
  await expect(page.getByTestId("files")).toContainText("ref.png will be added when the agent has finished.");
  release();
  await expect(row(page, "assets/ref.png")).toBeVisible();
});

test("a note saved after it changed elsewhere is not refused for good: told so, a second Save writes it", async ({ page }) => {
  const id = await seed(page, PLATE, "e2e-files");
  const note = (text: string, was: string | null) => page.request.put(`/api/session/${id}/file?path=notes/fit.md`, { data: { text, was } }).then((r) => r.json());
  await note("# Fit\n", null);
  await page.goto(`/?session=${id}`);
  await page.getByRole("tab", { name: "Files" }).click();
  const view = page.getByTestId("file-view");
  await row(page, "notes/fit.md").getByRole("button", { name: "fit.md", exact: true }).click();
  await view.getByRole("button", { name: "Edit" }).click();
  await view.getByRole("textbox").fill("# Fit\n\nMine.\n");
  // Written meanwhile, as the agent or another tab would.
  expect(await note("# Fit\n\nTheirs.\n", "# Fit\n")).toMatchObject({ ok: true });
  await view.getByRole("button", { name: "Save" }).click();
  await expect(view.getByRole("alert")).toHaveText("fit.md changed since you opened it. Save writes yours over it; Cancel shows it as it is now.");
  await view.getByRole("button", { name: "Save" }).click();
  await expect(view.getByRole("button", { name: "Edit" })).toBeVisible();
  expect(await (await page.request.get(`/api/session/${id}/file?path=notes/fit.md`)).text()).toBe("# Fit\n\nMine.\n");
});

test("a note being edited keeps its words while another tab is looked at", async ({ page }) => {
  const id = await seed(page, PLATE, "e2e-files");
  await page.request.put(`/api/session/${id}/file?path=notes/fit.md`, { data: { text: "# Fit\n", was: null } });
  await page.goto(`/?session=${id}`);
  await page.getByRole("tab", { name: "Files" }).click();
  const view = page.getByTestId("file-view");
  await row(page, "notes/fit.md").getByRole("button", { name: "fit.md", exact: true }).click();
  await view.getByRole("button", { name: "Edit" }).click();
  await view.getByRole("textbox").fill("# Fit\n\nNot saved yet.\n");
  await page.getByRole("tab", { name: "Parameters" }).click();
  await page.getByRole("tab", { name: "Files" }).click();
  await expect(view.getByRole("textbox")).toHaveValue("# Fit\n\nNot saved yet.\n");
});

test("a new note being written keeps its words while a note saved from the conversation is opened over it and closed", async ({ page }) => {
  const id = await seed(page, PLATE, "e2e-files");
  const stored = [
    { id: "u1", role: "user", parts: [{ type: "text", text: "how tight is the lid" }] },
    { id: "a1", role: "assistant", metadata: { turn: "turn-1" }, parts: [{ type: "text", text: "The lid fits with 0.2 mm to spare." }] },
  ];
  await page.route(`**/api/session/${id}/messages`, (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ messages: stored }) }));
  await page.goto(`/?session=${id}`);
  await page.getByRole("tab", { name: "Files" }).click();
  const view = page.getByTestId("file-view");
  await page.getByRole("button", { name: "New note" }).click();
  const words = view.getByRole("textbox", { name: "Text of the new note" });
  await words.fill("# Lid\n\nNot saved yet.\n");
  // The answer kept in a note of its own, which Open shows in Files in place of the one being written.
  await page.getByTitle("Keep this answer in a note among the project's files").click();
  await page.getByRole("menuitem", { name: /^New note/ }).click();
  await page.getByRole("status").filter({ hasText: /^Saved to notes\// }).getByRole("button", { name: "Open" }).click();
  await expect(view.getByRole("button", { name: "Edit" })).toBeVisible();
  await view.getByRole("button", { name: "Back to the files" }).click();
  await expect(words).toHaveValue("# Lid\n\nNot saved yet.\n");
});

test("the list says there are unbuilt changes for as long as there are: a build of those same files ends it in the open tab", async ({ page }) => {
  const id = await seed(page, PLATE, "e2e-files-draft");
  await page.goto(`/?session=${id}`);
  await page.getByRole("tab", { name: "Files" }).click();
  const unbuilt = page.getByText("Unbuilt changes: these are the files the next build will have.");
  await expect(row(page, "main.py")).toBeVisible();
  await expect(unbuilt).toHaveCount(0);
  // Written and not built, as a stopped turn leaves the workspace; then built as it stands, as the next turn does: the files are the same before and after.
  const call = await mcp(page);
  await call("open_document", { id });
  call.write("main.py", py(`show(${block(90, 40, 10)})`));
  await expect(unbuilt).toBeVisible();
  await call("build_project", {});
  await expect(page.getByRole("tab", { name: /^History/ })).toContainText("2");
  await expect(unbuilt).toHaveCount(0);
});

test("New note in Files writes one of the user's own, named after its first line or as the user names it, and renamed later", async ({ page }) => {
  const id = await seed(page, PLATE, "e2e-new-note");
  const text = (path: string) => page.request.get(`/api/session/${id}/file?path=${encodeURIComponent(path)}`).then((r) => (r.ok() ? r.text() : null));
  await page.goto(`/?session=${id}`);
  await page.getByRole("tab", { name: "Files" }).click();
  const view = page.getByTestId("file-view");
  const name = view.getByRole("textbox", { name: "Name of the new note" });

  await page.getByRole("button", { name: "New note" }).click();
  await view.getByRole("textbox", { name: "Text of the new note" }).fill("# Print settings\n\nPETG, 0.2 mm layers.\n");
  await expect(name).toHaveValue("notes/print-settings.md");
  await view.getByRole("button", { name: "Save" }).click();
  // Shown as the note it now is.
  await expect(view.getByRole("heading", { name: "Print settings" })).toBeVisible();
  expect(await text("notes/print-settings.md")).toBe("# Print settings\n\nPETG, 0.2 mm layers.\n");

  // A name of the user's own, which no longer follows the first line; the extension is added.
  await view.getByRole("button", { name: "Back to the files" }).click();
  await page.getByRole("button", { name: "New note" }).click();
  await name.fill("notes/lid");
  await view.getByRole("textbox", { name: "Text of the new note" }).fill("Lid is tight.\n");
  await expect(name).toHaveValue("notes/lid");
  await view.getByRole("button", { name: "Save" }).click();
  await expect(view.getByRole("button", { name: "Edit" })).toBeVisible();
  expect(await text("notes/lid.md")).toBe("Lid is tight.\n");

  // Renamed where it is open: the name, not its folder or extension, is what is selected to type over.
  await view.getByRole("button", { name: "Rename lid.md" }).click();
  await expect(view.getByRole("textbox", { name: "New name for notes/lid.md" })).toBeFocused();
  await page.keyboard.type("fit");
  await page.keyboard.press("Enter");
  await expect(view.getByText("notes/fit.md", { exact: true })).toBeVisible();
  expect([await text("notes/fit.md"), await text("notes/lid.md")]).toEqual(["Lid is tight.\n", null]);

  // And from the list; a name another file has is refused, and Escape leaves it as it was.
  await view.getByRole("button", { name: "Back to the files" }).click();
  await row(page, "notes/fit.md").getByRole("button", { name: "More for fit.md" }).click();
  await page.getByRole("menuitem", { name: "Rename" }).click();
  const field = row(page, "notes/fit.md").getByRole("textbox", { name: "New name for notes/fit.md" });
  await expect(field).toBeFocused();
  await field.fill("notes/print-settings.md");
  await field.press("Enter");
  await expect(row(page, "notes/fit.md").getByRole("alert")).toHaveText("notes/print-settings.md is in the project already");
  await field.press("Escape");
  await row(page, "notes/fit.md").getByRole("button", { name: "More for fit.md" }).click();
  await page.getByRole("menuitem", { name: "Rename" }).click();
  await field.fill("lid notes");
  await field.press("Enter");
  await expect(row(page, "lid notes.md")).toBeVisible();
  expect(await text("lid notes.md")).toBe("Lid is tight.\n");
  // Each a version, which History can take back.
  await page.getByRole("tab", { name: /^History/ }).click();
  await expect(page.getByText("rename notes/fit.md to lid notes.md")).toBeVisible();
});
