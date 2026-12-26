import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test as base, expect, type Locator, type Page, type PlaywrightWorkerArgs } from "@playwright/test";

/** The app's brand (apps/product/brand.json): its name as it shows, its id, its domain, its repository. */
export const BRAND = JSON.parse(readFileSync(join(import.meta.dirname, "..", "apps", "product", "brand.json"), "utf8")) as { name: string; id: string; domain: string; repo: string };

/**
 * Serializes spec files sharing the `own` dev server across Playwright workers
 * so toggling `setup.agent` in `without-agent.spec.ts` never races.
 */
export async function acquireOwnLock(): Promise<() => void> {
  const dir = join(tmpdir(), `cad-own-lock-${process.env.APP_E2E_OWN_PORT ?? "default"}`);
  for (;;) {
    try {
      mkdirSync(dir);
      return () => rmSync(dir, { recursive: true, force: true });
    } catch {
      await new Promise((r) => setTimeout(r, 50));
    }
  }
}

/** A fresh document id, unique across runs and the specs running beside each other. */
export const newId = (kind = "e2e") => `${kind}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

/**
 * `code` written into the document `id` through the document API: a hand
 * edit, or a turn's (`turn`), whose failing build `keep` holds for the model
 * to fix. What the API answered, `ok` where it built.
 */
export async function write(page: Page, id: string, code: string, { label = "write program", turn, keep }: { label?: string; turn?: string; keep?: boolean } = {}): Promise<{ ok?: boolean }> {
  const r = await page.request.post(`/api/session/${id}/document`, { data: { op: "edit", edits: [{ op: "source", code }], label, turn, keep } });
  return (await r.json()) as { ok?: boolean };
}

/** A new document holding `code`, written through the document API as a hand edit. */
export async function seed(page: Page, code: string, kind?: string): Promise<string> {
  const id = newId(kind);
  const answer = await write(page, id, code);
  expect(answer.ok, `the program was not written: ${JSON.stringify(answer).slice(0, 600)}`).toBe(true);
  return id;
}

/** The coding agents the page is given, in place of this machine's: what the server lists at /api/agent/coding-agents (src/agent/routes.ts), each installed and signed in at /api/agent/setup unless a test routes that after. */
export async function models(page: Page, { agents = [] }: { agents?: Array<{ id: string; name: string; [more: string]: unknown }> }) {
  const setup = agents.map(({ id, name }) => ({ id: id.replace(/^acp\//, ""), name, installed: true, version: "1.0.0", signedIn: true, installCmd: "", loginCmd: "" }));
  await page.route("**/api/agent/setup*", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ agents: setup }) }));
  await page.route("**/api/agent/coding-agents", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ agents }) }));
}

/** The coding agent a page offers where its test names none. */
const STAND_IN = {
  id: "acp/claude",
  name: "Claude Code",
  about: "Claude Code on this machine.",
  models: [{ id: "acp/claude/opus", name: "anthropic/claude-opus-5-5", label: "Claude Opus 5.5", levels: [] }],
};

/**
 * Each test's page, offering the stand-in agent until the test gives its own (`models`, routed later and so asked
 * first). Left to the dev server, the agents were this machine's, asked of their programs: a message waits on whether
 * its agent is signed in (Conversation.tsx `unsignedNow`), which with six workers asking at once ran past the 15 s a
 * test waits for it, and a machine with none installed had no model to send to.
 */
export const test = base.extend({
  page: async ({ page }, use) => {
    await models(page, { agents: [STAND_IN] });
    await use(page);
  },
});

/**
 * The page told it is on the desktop app's server, whose door says how the
 * person set it up (src/routes/api/mcp-door.ts): where its launcher's events
 * and its updates' quiet moment are listened for and told
 * (src/ui/workbench/NotRunning.tsx), as on no other server.
 */
export async function onTheDesktop(page: Page) {
  await page.route("**/api/mcp-door", (route) => (route.request().method() === "GET" ? route.fulfill({ json: { outside: false, setup: { asked: true, agent: true, tools: false } } }) : route.fallback()));
}

/** The page with Labs on, as the person has it from Settings: Try it and Stress test are among the tabs. */
export async function labsOn(page: Page) {
  await page.route("**/api/mcp-door", async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...((await response.json()) as object), labs: true } });
  });
}

/** main.py as the project has it now, unbuilt work included: what the Files tab opens. */
export const program = async (page: Page, id: string) => (await page.request.get(`/api/session/${id}/file?path=main.py`)).text();

/** The page on a document, once the viewport holds its mesh. */
export async function open(page: Page, id: string) {
  await page.goto(`/?session=${id}`);
  await page.waitForFunction(() => (window as any).__viewport?.shown != null);
}

/** The inspector, the rail of Parameters, Files, Print and History. */
export const inspector = (page: Page) => page.getByRole("complementary", { name: "Inspector" });

/** The Print tab, opened on `view` of it, or left on the one it shows, which is Slice in a browser that has picked none. */
export async function printTab(page: Page, view?: "Slice" | "Parts" | "Steps") {
  await inspector(page).getByRole("tab", { name: "Print" }).click();
  const tab = page.getByTestId("print");
  if (view) await tab.getByRole("radiogroup", { name: "The Print tab shows" }).getByRole("radio", { name: view }).check();
  return tab;
}

/** Screen position of a world point, in page pixels, through the viewport state the page exposes in development. */
export const screenAt = (page: Page, x: number, y: number, z: number) =>
  page.evaluate(
    ([x, y, z]) => {
      const st = (window as any).__viewport;
      const rect = (st.renderer.domElement as HTMLCanvasElement).getBoundingClientRect();
      const v = st.camera.position.clone().set(x, y, z).project(st.camera);
      return { x: rect.left + ((v.x + 1) / 2) * rect.width, y: rect.top + ((1 - v.y) / 2) * rect.height };
    },
    [x, y, z],
  );

/**
 * The viewport's toolbar, its More button, and the panel a toolbar's button
 * opens (a popover's dialog: More's, Move's); `rows`, how many rows its
 * controls take, one middle a row, as they sit centered on it.
 */
export function viewportTools(page: Page) {
  const toolbar = page.getByRole("toolbar", { name: "Viewport tools" });
  return {
    toolbar,
    more: toolbar.getByRole("button", { name: "More", exact: true }),
    panel: page.getByRole("dialog"),
    rows: () =>
      toolbar.evaluate(
        (el) =>
          new Set(
            [...el.children]
              .filter((c) => (c as HTMLElement).offsetWidth > 2)
              .map((c) => {
                const r = c.getBoundingClientRect();
                return Math.round(r.top + r.height / 2);
              }),
          ).size,
      ),
  };
}

/** The explode slider, which shows once the toolbar's Explode is on. */
export async function explodeSlider(page: Page) {
  const button = viewportTools(page).toolbar.getByRole("button", { name: "Explode", exact: true });
  if ((await button.getAttribute("aria-pressed")) !== "true") await button.click();
  return page.getByRole("slider", { name: "explode", exact: true });
}

/** Tab from where the focus is until `target` has it, as a person reaches a control with the keyboard alone. */
export async function tabTo(page: Page, target: Locator) {
  await expect(target).toBeVisible();
  for (let i = 0; i < 20 && !(await target.evaluate((el) => el === document.activeElement)); i++) await page.keyboard.press("Tab");
  await expect(target).toBeFocused();
}

/** A 1×1 PNG: small enough to inline, real enough to decode. */
export const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");

/** A turn as the chat route streams it: `chunks` framed as server-sent events, as @platform/agent/protocol.ts `streamResponse` frames them. */
export function uiStream(chunks: object[]): string {
  return chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";
}

/**
 * `use` handed a page of a Chromium of its own that gives pages no WebGL
 * at all, as a browser on a software renderer may, in place of the
 * project's, which draws
 * WebGL with SwiftShader; the browser closed after it.
 */
export async function withoutWebGL(playwright: PlaywrightWorkerArgs["playwright"], baseURL: string | undefined, use: (page: Page) => Promise<void>): Promise<void> {
  const browser = await playwright.chromium.launch({ args: ["--disable-3d-apis"] });
  try {
    await use(await browser.newPage({ baseURL, viewport: { width: 1280, height: 800 } }));
  } finally {
    await browser.close();
  }
}

/**
 * Intercepts `EventSource` on `/api/session/<id>/events` for E2E specs that
 * inject events or test disconnect/silence behavior. When `passthrough` is
 * true (default), streams real SSE frames from the server over `fetch`.
 */
export async function interceptEvents(
  page: Page,
  id: string,
  opts: { passthrough?: boolean; initial?: unknown[]; repeatMs?: number } = {},
) {
  const path = `/api/session/${id}/events`;
  await page.addInitScript(
    ({ targetPath, passthrough, initial, repeatMs }) => {
      const NativeEventSource = window.EventSource;
      interface Handle {
        closed: boolean;
        deliver: (type: string, data: string) => void;
        drop: () => void;
      }
      const state = {
        down: false,
        deaf: false,
        messages: 0,
        pings: 0,
        handles: [] as Handle[],
      };
      (window as unknown as Record<string, unknown>).__sseCtrl = state;

      class BridgedEventSource extends EventTarget {
        static readonly CONNECTING = 0;
        static readonly OPEN = 1;
        static readonly CLOSED = 2;
        readonly CONNECTING = 0;
        readonly OPEN = 1;
        readonly CLOSED = 2;
        readonly url!: string;
        readonly withCredentials = false;
        readyState = 0;
        onopen: ((ev: Event) => void) | null = null;
        onmessage: ((ev: MessageEvent) => void) | null = null;
        onerror: ((ev: Event) => void) | null = null;
        private abort = new AbortController();
        private timer: ReturnType<typeof setInterval> | undefined;
        private handle!: Handle;

        constructor(url: string | URL, init?: EventSourceInit) {
          const href = String(url);
          const pathname = new URL(href, location.href).pathname;
          if (pathname !== targetPath) {
            return new NativeEventSource(url, init) as unknown as BridgedEventSource;
          }
          super();
          this.url = href;
          this.handle = {
            closed: false,
            deliver: (type, data) => this.emit(type, data),
            drop: () => this.fail(),
          };
          if (state.down) {
            queueMicrotask(() => this.fail());
            return;
          }
          state.handles.push(this.handle);
          if (!passthrough) {
            queueMicrotask(() => {
              if (this.handle.closed) return;
              this.readyState = 1;
              this.onopen?.(new Event("open"));
              for (const item of initial) this.emit("message", JSON.stringify(item));
              if (repeatMs && initial.length) {
                this.timer = setInterval(() => {
                  if (this.handle.closed) return;
                  for (const item of initial) this.emit("message", JSON.stringify(item));
                }, repeatMs);
              }
            });
            return;
          }
          void (async () => {
            try {
              const res = await fetch(href, { signal: this.abort.signal, headers: { accept: "text/event-stream" } });
              if (!res.ok || !res.body) return this.fail();
              if (this.handle.closed) return;
              this.readyState = 1;
              this.onopen?.(new Event("open"));
              const reader = res.body.getReader();
              const dec = new TextDecoder();
              let buf = "";
              for (;;) {
                const { done, value } = await reader.read();
                if (done || this.handle.closed) break;
                buf += dec.decode(value, { stream: true });
                let cut: number;
                while ((cut = buf.indexOf("\n\n")) !== -1) {
                  const block = buf.slice(0, cut);
                  buf = buf.slice(cut + 2);
                  let event = "message";
                  const lines: string[] = [];
                  for (const line of block.split(/\r?\n/)) {
                    if (line.startsWith("event:")) event = line.slice(6).trim();
                    else if (line.startsWith("data:")) lines.push(line.slice(5).trimStart());
                  }
                  if (lines.length || event !== "message") this.emit(event, lines.join("\n"));
                }
              }
              if (!this.handle.closed) this.fail();
            } catch {
              if (!this.handle.closed) this.fail();
            }
          })();
        }

        private emit(type: string, data: string) {
          if (this.handle.closed || state.deaf) return;
          if (type === "ping") state.pings += 1;
          else state.messages += 1;
          const ev = new MessageEvent(type, { data });
          if (type === "message") this.onmessage?.(ev);
          this.dispatchEvent(ev);
        }

        private fail() {
          if (this.handle.closed) return;
          this.handle.closed = true;
          this.readyState = 2;
          if (this.timer) clearInterval(this.timer);
          this.abort.abort();
          this.onerror?.(new Event("error"));
        }

        close() {
          if (this.handle.closed) return;
          this.handle.closed = true;
          this.readyState = 2;
          if (this.timer) clearInterval(this.timer);
          this.abort.abort();
        }
      }

      window.EventSource = BridgedEventSource as unknown as typeof EventSource;
    },
    { targetPath: path, passthrough: opts.passthrough ?? true, initial: opts.initial ?? [], repeatMs: opts.repeatMs ?? 0 },
  );

  const read = () =>
    page.evaluate(() => {
      const c = (window as unknown as { __sseCtrl?: { handles: Array<{ closed: boolean }>; messages: number; pings: number } }).__sseCtrl;
      return {
        handles: c?.handles.map((h) => ({ closed: h.closed })) ?? [],
        messages: c?.messages ?? 0,
        pings: c?.pings ?? 0,
      };
    });

  return {
    read,
    setDown: (down: boolean) => page.evaluate((v) => void (((window as unknown as { __sseCtrl: { down: boolean } }).__sseCtrl).down = v), down),
    setDeaf: (deaf: boolean) => page.evaluate((v) => void (((window as unknown as { __sseCtrl: { deaf: boolean } }).__sseCtrl).deaf = v), deaf),
    send: (payload: unknown) =>
      page.evaluate((data) => {
        const c = (window as unknown as { __sseCtrl: { handles: Array<{ closed: boolean; deliver: (t: string, d: string) => void }> } }).__sseCtrl;
        const active = [...c.handles].reverse().find((h) => !h.closed);
        active?.deliver("message", data);
      }, JSON.stringify(payload)),
    ping: () =>
      page.evaluate(() => {
        const c = (window as unknown as { __sseCtrl: { handles: Array<{ closed: boolean; deliver: (t: string, d: string) => void }> } }).__sseCtrl;
        const active = [...c.handles].reverse().find((h) => !h.closed);
        active?.deliver("ping", "");
      }),
    drop: () =>
      page.evaluate(() => {
        const c = (window as unknown as { __sseCtrl: { handles: Array<{ closed: boolean; drop: () => void }> } }).__sseCtrl;
        const active = [...c.handles].reverse().find((h) => !h.closed);
        active?.drop();
      }),
  };
}
