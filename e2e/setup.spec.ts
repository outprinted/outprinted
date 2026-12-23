import { expect, type Page } from "@playwright/test";
import { block, py } from "../src/cad/build123d/programs.testing";
import { BRAND, open, seed, test } from "./page";

const { id: ID } = BRAND;

/**
 * How the person makes their documents on the desktop app: the MCP door's
 * route answers what such a server answers (src/routes/api/mcp-door.ts),
 * kept here as the server keeps it, so the page is tested against the
 * answers and the server's own keeping in -mcp-door.test.ts. The page
 * opens on the Set up screen at its first start, a step at a time, and
 * Settings' General changes how they make them since: the agent in the app switched off takes the conversation away, and
 * on brings it back. Their own tools connect in MCP.
 */
async function desktopDoor(page: Page, runs?: { on: string; title: string; places: Array<{ id: string; title: string }> }, reports?: { on: boolean }, telemetry?: { on: boolean; told: boolean; held?: string }) {
  const state = { asked: false, agent: true, tools: false };
  const claude = { installed: true, connected: false };
  const posted: unknown[] = [];
  const answer = () => ({
    outside: state.tools,
    setup: { ...state },
    door: { address: "http://127.0.0.1:47123/api/mcp", tools: [{ id: "claude", name: "Claude Code", ...claude, file: "~/.claude.json" }] },
    ...(runs ? { runs } : {}),
    ...(reports ? { reports: reports.on } : {}),
    ...(telemetry ? { telemetry: { ...telemetry } } : {}),
  });
  await page.route("**/api/mcp-door", async (route) => {
    if (route.request().method() === "POST") {
      const body = route.request().postDataJSON() as { do: string; asked?: true; agent?: boolean; tools?: boolean; tool?: string };
      posted.push(body);
      if (body.do === "setup") Object.assign(state, { ...(body.asked ? { asked: true } : {}), ...(body.agent !== undefined ? { agent: body.agent } : {}), ...(body.tools !== undefined ? { tools: body.tools } : {}) });
      if (body.do === "runs" && runs) runs = { ...runs, on: String((body as { on?: string }).on) };
      if (body.do === "reports" && reports) reports.on = (body as { on?: boolean }).on === true;
      if (body.do === "telemetry" && telemetry) Object.assign(telemetry, { told: true }, "on" in body ? { on: body.on } : {});
      if (body.tool === "claude" && (body.do === "connect" || body.do === "disconnect")) claude.connected = body.do === "connect";
    }
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(answer()) });
  });
  return { posted, state, claude };
}

const PART = py(`show(${block(20)})`);

test("on the desktop's server the first start opens on Set up, a step at a time, nothing required: the switches of how parts are made, a tool found connected by its switch, Start; and Settings' General opens it again", async ({ page }) => {
  const { posted, state, claude } = await desktopDoor(page);
  await page.route("**/api/agent/coding-agents", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ agents: [] }) }));
  const id = await seed(page, PART);
  await open(page, id);
  const screen = page.getByRole("dialog", { name: /^Set up / });
  await expect(screen).toBeVisible();
  // Nothing goes on but by its buttons: no Escape.
  await page.keyboard.press("Escape");
  await expect(screen).toBeVisible();
  // Its steps are Settings' sections that apply: MCP is skipped while external MCP tools are off.
  await expect(screen.getByRole("tab")).toHaveText(["1General", "2Coding agents"]);
  await expect(screen.getByRole("tab", { name: "General" })).toHaveAttribute("aria-selected", "true");

  // How parts are made: my own coding agents over MCP on, the agent in the app off, which takes the conversation and Coding agents step away.
  await screen.getByRole("switch", { name: "My own coding agents over MCP" }).click();
  await screen.getByRole("switch", { name: "The agent in the app" }).click();
  await expect(screen.getByRole("switch", { name: "The agent in the app" })).toHaveAttribute("aria-checked", "false");
  expect(state).toMatchObject({ asked: false, agent: false, tools: true });

  // The tools found on this computer, a switch each: on connects it, off disconnects it.
  await screen.getByRole("button", { name: "Next" }).click();
  await expect(screen.getByRole("tab", { name: "MCP" })).toHaveAttribute("aria-selected", "true");
  const tool = screen.getByRole("switch", { name: "Claude Code" });
  await expect(tool).toHaveAttribute("aria-checked", "false");
  await tool.click();
  await expect(tool).toHaveAttribute("aria-checked", "true");
  expect(claude.connected).toBe(true);

  await expect(screen.getByRole("button", { name: "Next" })).toHaveCount(0);
  await screen.getByRole("button", { name: "Start" }).click();
  await expect(screen).toHaveCount(0);
  expect(posted.at(-1)).toEqual({ do: "setup", asked: true });
  await expect(page.getByRole("complementary", { name: "Conversation" })).toHaveCount(0);

  // Done: the page opened again opens on the part. Settings' General opens it again, closed with Close, which marks nothing.
  await page.reload();
  await expect(page.getByRole("button", { name: "Settings" })).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.getByRole("button", { name: "Settings" }).click();
  // It offers re-running the setup wizard.
  await expect(page.getByRole("dialog", { name: "Settings" })).toContainText("Run the setup wizard again.");
  await page.getByRole("dialog", { name: "Settings" }).getByRole("button", { name: "Set up again" }).click();
  await expect(screen).toBeVisible();
  const before = posted.length;
  await screen.getByRole("button", { name: "Close" }).click();
  await expect(screen).toHaveCount(0);
  expect(posted).toHaveLength(before);
  // The agent in the app switched on again in General brings the conversation back.
  await page.getByRole("button", { name: "Settings" }).click();
  await page.getByRole("dialog", { name: "Settings" }).getByRole("switch", { name: "The agent in the app" }).click();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("complementary", { name: "Conversation" })).toBeVisible();
});

test("where the desktop app sends reports, Set up and Settings' General have their opt-in switch; General has this browser's sound when a long job ends too, and lets the system's notices in from a click", async ({ page }) => {
  const reports = { on: true };
  const { posted } = await desktopDoor(page, undefined, reports);
  await page.addInitScript(() => {
    const w = window as unknown as Record<string, unknown>;
    w.Notification = class {
      static permission = "default";
      static requestPermission = async () => ((w.Notification as { permission: string }).permission = "granted");
    };
  });
  const id = await seed(page, PART);
  await open(page, id);
  const screen = page.getByRole("dialog", { name: /^Set up / });
  await expect(screen.getByRole("switch", { name: "Send anonymous crash reports" })).toHaveAttribute("aria-checked", "true");
  await screen.getByRole("button", { name: "Skip setup" }).click();

  await page.getByRole("button", { name: "Settings" }).click();
  const settings = page.getByRole("dialog", { name: "Settings" });
  const sends = settings.getByRole("switch", { name: "Send anonymous crash reports" });
  await expect(sends).toHaveAttribute("aria-checked", "true");
  await sends.click();
  await expect(sends).toHaveAttribute("aria-checked", "false");
  expect(posted).toContainEqual({ do: "reports", on: false });

  const sound = settings.getByRole("switch", { name: "Play a sound and show a notification" });
  await expect(sound).toHaveAttribute("aria-checked", "true");
  await settings.getByRole("button", { name: "Let this browser show notices" }).click();
  await expect(settings.getByRole("button", { name: "Let this browser show notices" })).toHaveCount(0);
  await sound.click();
  await expect(sound).toHaveAttribute("aria-checked", "false");
  expect(await page.evaluate((key) => localStorage.getItem(key), `${ID}.chime`)).toBe("false");
});

test("where the desktop app counts its use, Set up has the switch for it, and whoever set the app up before there were counts is told once, with the way to turn them off", async ({ page }) => {
  const telemetry: { on: boolean; told: boolean; held?: string } = { on: true, told: false };
  const { state, posted } = await desktopDoor(page, undefined, undefined, telemetry);
  const id = await seed(page, PART);
  await open(page, id);
  const screen = page.getByRole("dialog", { name: /^Set up / });
  await expect(screen.getByRole("switch", { name: "Share anonymous usage counts" })).toHaveAttribute("aria-checked", "true");
  const told = page.getByRole("status").filter({ hasText: "counts how often its tools are used" });
  await screen.getByRole("button", { name: "Skip setup" }).click();
  await expect(screen).toHaveCount(0);
  expect(posted.splice(0)).toEqual([{ do: "telemetry", told: true }, { do: "setup", asked: true }]);
  await expect(told).toHaveCount(0);

  // As an agent's tool leaves it that let itself in: past the screen, the person told nothing.
  telemetry.told = false;
  expect(state.asked).toBe(true);
  await page.reload();
  await expect(told).toBeVisible();
  await expect.poll(() => posted).toEqual([{ do: "telemetry", told: true }]);
  await told.getByRole("button", { name: "Turn it off" }).click();
  await expect(told).toHaveCount(0);
  expect(posted.at(-1)).toEqual({ do: "telemetry", on: false });

  // Told once, and Settings has it since.
  telemetry.on = true;
  await page.reload();
  await page.getByRole("button", { name: "Settings" }).click();
  const share = page.getByRole("dialog", { name: "Settings" }).getByRole("switch", { name: "Share anonymous usage counts" });
  await expect(share).toHaveAttribute("aria-checked", "true");
  await expect(told).toHaveCount(0);
  await share.click();
  await expect(share).toHaveAttribute("aria-checked", "false");
  Object.assign(telemetry, { on: false, held: "DO_NOT_TRACK" });
  await page.reload();
  await expect(share).toBeDisabled();
  await expect(page.getByRole("region", { name: "Privacy" })).toContainText("Off, as DO_NOT_TRACK is set where");
});

test("Skip setup ends the first start's Set up from its first step, leaving the switches as they were", async ({ page }) => {
  const { posted } = await desktopDoor(page);
  const id = await seed(page, PART);
  await open(page, id);
  const screen = page.getByRole("dialog", { name: /^Set up / });
  await screen.getByRole("button", { name: "Skip setup" }).click();
  await expect(screen).toHaveCount(0);
  await expect.poll(() => posted).toEqual([{ do: "setup", asked: true }]);
  await expect(page.getByRole("complementary", { name: "Conversation" })).toBeVisible();
});

test("on the person's own machine, Set up's coding agents show read-only status with copyable install and sign-in commands", async ({ page }) => {
  await desktopDoor(page);
  await page.route("**/api/agent/coding-agents", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ agents: [] }) }));
  const agents = [
    { id: "claude", name: "Claude Code", installed: false, version: null, signedIn: null, installCmd: "curl -fsSL https://claude.ai/install.sh | bash", loginCmd: "claude auth login" },
    { id: "codex", name: "Codex", installed: true, version: "0.98.0", signedIn: false, installCmd: "curl -fsSL https://chatgpt.com/codex/install.sh | sh", loginCmd: "codex login" },
    { id: "opencode", name: "opencode", installed: true, version: "1.2.0", signedIn: false, installCmd: "curl -fsSL https://opencode.ai/v2/install | bash", loginCmd: "opencode auth login --standalone", free: "Offers opencode's own free models with no sign-in." },
  ];
  await page.route("**/api/agent/setup*", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ agents }) }));
  const id = await seed(page, PART);
  await open(page, id);
  const screen = page.getByRole("dialog", { name: /^Set up / });
  await expect(screen.getByRole("tab")).toHaveText(["1General", "2Coding agents"]);
  // Every step in sight, none cut off at the column's edge.
  for (const step of await screen.getByRole("tab").all()) await expect(step).toBeInViewport({ ratio: 1 });
  await screen.getByRole("tab", { name: "Coding agents" }).click();
  const row = (name: string) => screen.getByRole("listitem", { name, exact: true });
  await expect(row("Claude Code").getByTestId("agent-state")).toHaveText("Not installed");
  await expect(row("Claude Code")).toContainText("curl -fsSL https://claude.ai/install.sh | bash");
  await expect(row("Codex").getByTestId("agent-state")).toHaveText("0.98.0 · Not signed in");
  await expect(row("Codex")).toContainText("codex login");
  await expect(row("opencode")).toContainText("Offers opencode's own free models with no sign-in.");
});

test("Coding agents stays stable in Set up while agents load, and a chosen step stays selected as loading completes", async ({ page }) => {
  await desktopDoor(page);
  // Delay the coding agents response as a desktop server starting up may: Coding agents is already in the stepper so steps never jump.
  let answer = () => {};
  const late = new Promise<void>((r) => (answer = r));
  await page.route("**/api/agent/coding-agents", async (route) => {
    await late;
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ agents: [] }) });
  });
  await page.route("**/api/agent/setup*", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ agents: [] }) }));
  const id = await seed(page, PART);
  await open(page, id);
  const screen = page.getByRole("dialog", { name: /^Set up / });
  await expect(screen.getByRole("tab")).toHaveText(["1General", "2Coding agents"]);
  await screen.getByRole("switch", { name: "My own coding agents over MCP" }).click();
  await expect(screen.getByRole("tab")).toHaveText(["1General", "2Coding agents", "3MCP"]);
  await screen.getByRole("tab", { name: "MCP" }).click();
  await expect(screen.getByRole("tabpanel")).toHaveAttribute("data-step", "connect");
  answer();
  await expect(screen.getByRole("tab")).toHaveCount(3);
  await expect(screen.getByRole("tab", { name: "MCP" })).toHaveAttribute("aria-selected", "true");
  await expect(screen.getByRole("tabpanel")).toHaveAttribute("data-step", "connect");
});

test("where the desktop app runs on another side too, Connect says the side its tools are looked for and written on", async ({ page }) => {
  const { state, claude } = await desktopDoor(page, { on: "wsl:Ubuntu", title: "WSL (Ubuntu)", places: [{ id: "here", title: "Windows" }, { id: "wsl:Ubuntu", title: "WSL (Ubuntu)" }] });
  Object.assign(state, { asked: true, tools: true });
  claude.installed = false;
  const id = await seed(page, PART);
  await open(page, id);
  const settings = page.getByRole("dialog", { name: "Settings" });
  await page.getByRole("button", { name: "Settings" }).click();
  await settings.getByRole("tab", { name: "MCP" }).click();
  const tools = settings.getByRole("region", { name: "Your coding agents" });
  await expect(tools.getByRole("heading", { name: "On WSL (Ubuntu)", exact: true })).toBeVisible();
  await expect(tools.getByRole("listitem", { name: "Claude Code" })).toContainText("Not installed on WSL (Ubuntu)");
});

test("Settings, opened again, finds a tool installed since the page opened, and connects it", async ({ page }) => {
  const { state, claude } = await desktopDoor(page);
  Object.assign(state, { asked: true, tools: true });
  claude.installed = false;
  const id = await seed(page, PART);
  await open(page, id);
  const settings = page.getByRole("dialog", { name: "Settings" });
  const tool = settings.getByRole("listitem", { name: "Claude Code" });
  await page.getByRole("button", { name: "Settings" }).click();
  await settings.getByRole("tab", { name: "MCP" }).click();
  await expect(tool).toContainText("Not installed on this computer");
  await page.keyboard.press("Escape");

  // Installed meanwhile, as the person does in a terminal with the page open.
  claude.installed = true;
  await page.getByRole("button", { name: "Settings" }).click();
  await settings.getByRole("tab", { name: "MCP" }).click();
  await expect(tool.getByRole("button", { name: "Connect" })).toBeVisible();
  await expect(tool).toContainText("Installed · Connect writes ~/.claude.json");
  // Its × closes it, as Escape does.
  await settings.getByRole("button", { name: "Close" }).click();
  await expect(settings).toHaveCount(0);
});

test("a page opened with the agent switched off draws no conversation, not even for a moment", async ({ page }) => {
  // Answered after the conversation's code has loaded, as a busy server may: the page waits for it all the same.
  await page.route("**/api/mcp-door", async (route) => (await new Promise((r) => setTimeout(r, 2000)), route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ outside: false, setup: { asked: true, agent: false, tools: false }, door: { address: "", tools: [] } }) })));
  const id = await seed(page, PART);
  let conversation = false;
  await page.exposeFunction("sawConversation", () => (conversation = true));
  await page.addInitScript(() => new MutationObserver(() => document.querySelector('[aria-label="Conversation"]') && (window as unknown as { sawConversation: () => void }).sawConversation()).observe(document, { childList: true, subtree: true }));
  await open(page, id);
  await expect(page.getByRole("button", { name: "Settings" })).toBeVisible();
  expect(conversation).toBe(false);
});

test("anywhere but the desktop's server there is no Set up, and Settings has no General", async ({ page }) => {
  const id = await seed(page, PART);
  await open(page, id);
  await expect(page.getByRole("complementary", { name: "Conversation" })).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.getByRole("button", { name: "Settings" }).click();
  const settings = page.getByRole("dialog", { name: "Settings" });
  await expect(settings.getByRole("tab").last()).toHaveText("About");
  await expect(settings.getByRole("tab", { name: "General" })).toHaveCount(0);
});

/**
 * The desktop app moving its server between Windows and WSL, asked in
 * Settings: its launcher tells the page at the app's address, step by step
 * (@platform/desktop/front.ts), which the page says over everything from
 * that moment (src/ui/workbench/NotRunning.tsx); once moved, it opens the
 * same part on the other side, Settings open again.
 */
test("on the desktop app a move between Windows and WSL asked in Settings is said over the page step by step from that moment, and once moved the page opens the same part there with Settings open again on its section", async ({ page }) => {
  const places = [
    { id: "here", title: "Windows" },
    { id: "wsl:Ubuntu", title: "WSL (Ubuntu)" },
  ];
  const { posted, state } = await desktopDoor(page, { on: "here", title: "Windows", places });
  state.asked = true;
  let told: unknown[] = [];
  await page.route("**/api/desktop/events", (route) => {
    const body = `retry: 100\n\n${told.map((t) => `data: ${JSON.stringify(t)}\n\n`).join("")}`;
    // A move done is told once, to the pages listening then.
    if (told.some((t) => (t as { moved?: unknown }).moved)) told = [];
    return route.fulfill({ status: 200, headers: { "content-type": "text/event-stream", "cache-control": "no-store" }, body });
  });
  const id = await seed(page, PART);
  await open(page, id);
  await page.getByRole("button", { name: "Settings" }).click();
  const settings = page.getByRole("dialog", { name: "Settings" });
  await expect(settings.getByRole("radio", { name: "Windows" })).toBeChecked();
  // Settings' section is the page's address while it is open (src/ui/account/settingsOpen.ts).
  const section = new URL(page.url()).searchParams.get("settings");
  expect(section).not.toBeNull();
  await settings.getByRole("radio", { name: "WSL (Ubuntu)" }).click();
  await expect.poll(() => posted).toContainEqual({ do: "runs", on: "wsl:Ubuntu" });

  told = [{ moving: { to: "wsl:Ubuntu", title: "WSL (Ubuntu)", step: "Downloading the engine", percent: 40 } }];
  const moving = page.getByRole("alertdialog");
  await expect(moving).toContainText("Moving to WSL (Ubuntu)…");
  await expect(moving).toContainText("Downloading the engine");
  await expect(moving.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "40");

  await page.evaluate(() => ((window as unknown as { before: boolean }).before = true));
  told = [{ moved: { to: "wsl:Ubuntu", title: "WSL (Ubuntu)" } }];
  // Asked while it navigates, the page answers nothing: still the page before, as far as this knows.
  await expect.poll(() => page.evaluate(() => (window as unknown as { before?: boolean }).before ?? false).catch(() => true), { timeout: 15_000 }).toBe(false);
  await expect(settings).toBeVisible();
  await expect(moving).toHaveCount(0);
  expect(new URL(page.url()).searchParams.get("session")).toBe(id);
  expect(new URL(page.url()).searchParams.get("settings")).toBe(section);
});
