import { writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { block, py } from "../../../cad/build123d/programs.testing";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import type { CallToolResult } from "@modelcontextprotocol/client";
import { createMcpServer } from "../../../mcp/server";
import type { Filed, ReportGithubLinks, ReportMeta, ReportPreview } from "@platform/shared/report.ts";
import { DOCS } from "../../../store/store";
import { HANDLERS as Reports } from "./index";
import { HANDLERS as One } from "./$id";

/**
 * The reports API as the team reads it and a report's card or review page
 * sends/withdraws from, with a report drafted over MCP: the routes are called
 * as the server calls them (the leading "-" keeps this file from being taken
 * for a route).
 */
const request = (path: string, init?: RequestInit) => new Request(`http://app.test/api/reports${path}`, init);
const list = async (): Promise<Filed[]> => (await (await Reports.GET({ params: {}, request: request("/") })).json()).reports;
const one = (id: string, method: "GET" | "POST" | "DELETE" = "GET", headers?: Record<string, string>) =>
  One[method]({
    params: { id },
    request: request(`/${id}`, {
      method,
      headers: method === "POST" && headers === undefined ? { "x-report-confirm": "1" } : headers,
    }),
  });

const WORDS = {
  kind: "bug",
  title: `A Hebrew label comes out with its letters reversed (${Date.now()})`,
  happened: "text() placed letter by letter in typed order put שלום on the part as םולש; it should read as typed.",
  said: '"the name on the fidget reads backwards"',
  repro: 'A new document, a plate with text("שלום") placed one letter at a time; build.',
  workaround: "main.py reverses right-to-left runs before placing the letters.",
};

function rawRow(id: string): Record<string, unknown> | undefined {
  const db = new DatabaseSync(join(DOCS, "reports.db"));
  try {
    return db.prepare("SELECT id, report, token, sent, sent_to, state FROM reports WHERE id = ?").get(id) as Record<string, unknown> | undefined;
  } finally {
    db.close();
  }
}

describe("the reports API", () => {
  it("keeps a report drafted over MCP with attached facts, links the review page, enforces send confirmation, and records dismissed state", async () => {
    const [a, b] = InMemoryTransport.createLinkedPair();
    await createMcpServer({ appUrl: "http://app.test/" }).connect(a);
    const client = new Client({ name: "test", version: "0" });
    await client.connect(b);
    const call = (name: string, args: Record<string, unknown> = {}) => client.callTool({ name, arguments: args }) as Promise<CallToolResult>;
    const words = (r: CallToolResult) => (r.content[0] as { text: string }).text;
    const opened = JSON.parse(words(await call("open_document", {}))) as { document: string; workspace: string };
    const id = opened.document;
    writeFileSync(join(opened.workspace, "main.py"), py(`show(${block(20)})`));
    await call("build_project", { views: [], document: id });

    const sent = await call("report_issue", { ...WORDS, document: id });
    expect(sent.isError).toBeFalsy();
    const kept = (await list()).find((r) => r.title === WORDS.title)!;
    expect(kept).toEqual({
      id: kept.id,
      at: expect.any(Number),
      ...WORDS,
      door: "mcp",
      outgoing: "draft",
      document: { id, version: 1 },
      by: { harness: "test", harnessVersion: "0" },
      commit: expect.stringMatching(/^[0-9a-f]{40}/),
    });
    // Draft-first: report_issue saves a local draft and points external MCP users to the browser review page (never curl POST/DELETE hints).
    expect(words(sent)).toBe(
      `Drafted report ${kept.id}: "${WORDS.title}" (saved locally; not sent until the person sends it).\nnext: carry on with the request, and tell the person in a sentence that you drafted it and http://app.test/reports/${kept.id} lets them review, send, or dismiss it; nothing is sent until they click Send report there.`,
    );
    const shown = (await (await one(kept.id)).json()) as { ok: boolean; report: Filed; meta: ReportMeta; preview: ReportPreview; github?: ReportGithubLinks };
    expect(shown).toEqual({
      ok: true,
      report: kept,
      meta: { version: expect.any(String), system: `${process.platform}-${process.arch}` },
      preview: {
        title: WORDS.title,
        happened: WORDS.happened,
        said: WORDS.said,
        repro: WORDS.repro,
        workaround: WORDS.workaround,
        by: "test · 0",
      },
      github: {
        issue: expect.stringContaining("/issues/new?"),
        issues: expect.stringMatching(/^https:\/\/github\.com\/[^/]+\/[^/]+\/issues$/),
      },
    });
    expect(shown.github!.issue).not.toContain("backwards");
    expect(shown.github!.issue).not.toContain("Private+report+reference");
    // Token is persisted on draft creation so retries and concurrent sends cannot diverge.
    const storedDraft = rawRow(kept.id)!;
    expect(storedDraft.state).toBe("draft");
    expect(storedDraft.token).toMatch(/^[0-9a-f]{64}$/);

    // Bare POST without UI confirmation header is refused with 400; cross-site Sec-Fetch-Site is refused with 403.
    expect((await one(kept.id, "POST", {})).status).toBe(400);
    expect((await one(kept.id, "POST", { "x-report-confirm": "1", "sec-fetch-site": "cross-site" })).status).toBe(403);
    // Without a desktop receiver configured, confirmed POST /api/reports/<id> returns 503 with code NO_RECEIVER and leaves it as a draft.
    const noReceiver = await one(kept.id, "POST");
    expect(noReceiver.status).toBe(503);
    expect(await noReceiver.json()).toEqual({ ok: false, code: "NO_RECEIVER", error: "This build has no report receiver configured." });
    expect(((await (await one(kept.id)).json()).report as Filed).outgoing).toBe("draft");
    await client.close();

    // A sender outside this process files a local draft the same way, its report whole.
    const post = (body: unknown) => Reports.POST({ params: {}, request: request("/", { method: "POST", body: JSON.stringify(body) }) });
    const torn = await post({ ...WORDS, repro: undefined, door: "mcp" });
    expect(torn.status).toBe(400);
    expect((await torn.json()).error).toMatch(/^repro: /);
    const later = await post({ ...WORDS, title: `${WORDS.title}, again`, door: "app" });
    expect(later.status).toBe(201);
    const newer = (await later.json()).report as Filed;
    expect(newer.outgoing).toBe("draft");
    const order = (await list()).map((r) => r.id);
    expect(order.indexOf(newer.id)).toBeLessThan(order.indexOf(kept.id));

    // Dismiss wipes body/token on disk and records terminal dismissed state for reloaded cards.
    expect((await one(kept.id, "DELETE")).status).toBe(200);
    const dismissedGet = await one(kept.id);
    expect(dismissedGet.status).toBe(404);
    expect(await dismissedGet.json()).toEqual({ ok: false, error: "not found", state: "dismissed" });
    expect(rawRow(kept.id)).toEqual({ id: kept.id, report: "", token: null, sent: null, sent_to: null, state: "dismissed" });
    expect((await one(kept.id, "POST")).status).toBe(404);
    expect((await one(kept.id, "DELETE")).status).toBe(404);
    expect((await list()).map((r) => r.id)).not.toContain(kept.id);

    // Unknown id returns 404 without a terminal state.
    const unknownGet = await one("00000000-0000-0000-0000-000000000000");
    expect(unknownGet.status).toBe(404);
    expect(await unknownGet.json()).toEqual({ ok: false, error: "not found" });
  });

  it("serializes concurrent sends, preserves tokens across retries, surfaces 429 errors, refuses 403 withdraw, and wipes withdrawn rows", async () => {
    const desktop = { on: true };
    const received: Array<{ method: string; url: string; body: Record<string, unknown>; authorization?: string }> = [];
    let postStatus = 200;
    let postBody = "{}";
    let deleteStatus = 200;
    let postDelayMs = 0;
    const receiver = await listen((req, res, body) => {
      received.push({ method: req.method!, url: req.url!, body: body ? JSON.parse(body) : {}, ...(req.headers.authorization ? { authorization: req.headers.authorization } : {}) });
      if (req.method === "POST") {
        const finish = () => res.writeHead(postStatus, { "content-type": "application/json" }).end(postBody);
        if (postDelayMs > 0) setTimeout(finish, postDelayMs);
        else finish();
        return;
      }
      res.writeHead(deleteStatus, { "content-type": "application/json" }).end("{}");
    });
    const launcher = await listen((_req, res) =>
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          app: "0.0.12",
          system: "win32-x64",
          runs: { on: "wsl:Ubuntu", title: "WSL", places: [] },
          reports: { on: desktop.on, to: `${receiver.at}/api/reports` },
        }),
      ),
    );
    const before = process.env.APP_DESKTOP;
    process.env.APP_DESKTOP = `${launcher.at}/desktop?key=k`;
    try {
      const post = async (title: string) =>
        ((await (
          await Reports.POST({
            params: { id: "" },
            request: request("/", {
              method: "POST",
              body: JSON.stringify({ ...WORDS, title, happened: `${WORDS.happened} It read ${homedir()}/parts/tag/main.py.`, door: "app", document: { id: "d1", title: "Mom's name tag", version: 3 } }),
            }),
          })
        ).json()).report as Filed);

      // Filing a report NEVER sends over the network automatically.
      const draft = await post("Drafted first");
      expect(draft.outgoing).toBe("draft");
      expect(received).toHaveLength(0);
      const initialToken = rawRow(draft.id)!.token as string;
      expect(initialToken).toMatch(/^[0-9a-f]{64}$/);

      // GET includes the exact desktop version/system metadata, server-scrubbed preview, and WSL-aware GitHub link.
      const draftView = (await (await one(draft.id)).json()) as { meta: ReportMeta; preview: ReportPreview; github: ReportGithubLinks };
      expect(draftView.meta).toEqual({ version: "0.0.12", system: "win32-x64" });
      expect(draftView.preview.happened).toContain("It read ~/parts/tag/main.py.");
      expect(draftView.preview.happened).not.toContain(homedir());
      const draftGh = new URL(draftView.github.issue);
      expect(draftGh.searchParams.get("system")).toBe("Windows with WSL");
      expect(draftGh.searchParams.get("came")).toContain("It read ~/parts/tag/main.py.");
      expect(draftGh.searchParams.get("came")).not.toContain(homedir());
      expect(draftGh.searchParams.get("came")).not.toContain("Private report reference:");

      // Receiver 429 surfaces the Worker's message and HTTP 429 while leaving the report as a draft.
      postStatus = 429;
      postBody = JSON.stringify({ ok: false, error: "Too many reports from this network this hour: try again later." });
      const rateLimited = await one(draft.id, "POST");
      expect(rateLimited.status).toBe(429);
      expect(await rateLimited.json()).toEqual({ ok: false, error: "Too many reports from this network this hour: try again later." });
      expect(((await (await one(draft.id)).json()).report as Filed).outgoing).toBe("draft");

      // Receiver down returns 502; retry reuses the exact same persisted token.
      postStatus = 503;
      postBody = "{}";
      expect((await one(draft.id, "POST")).status).toBe(502);
      expect(received.at(-1)!.body.token).toBe(initialToken);

      // Two concurrent confirmed POST calls serialize to a single upstream POST with the persisted token.
      postStatus = 200;
      postBody = "{}";
      postDelayMs = 40;
      const beforeConcurrent = received.length;
      const [r1, r2] = await Promise.all([one(draft.id, "POST"), one(draft.id, "POST")]);
      postDelayMs = 0;
      expect(r1.status).toBe(200);
      expect(r2.status).toBe(200);
      expect(received.length - beforeConcurrent).toBe(1);
      const sentPayload = (await r1.json()) as { report: Filed; github: ReportGithubLinks };
      const sent = sentPayload.report;
      expect(sent.outgoing).toBe("sent");
      const sentGh = new URL(sentPayload.github.issue);
      expect(sentGh.searchParams.get("came")).toContain(`Private report reference: ${sent.id}`);
      expect(sentPayload.github.issue).not.toContain(initialToken);
      const went = received.at(-1)!;
      expect(went).toMatchObject({ method: "POST", url: "/api/reports", body: { id: sent.id, token: initialToken, kind: "bug", version: "0.0.12", system: "win32-x64", title: "Drafted first", body: { said: WORDS.said, repro: WORDS.repro, door: "app" } } });
      expect((went.body.body as { happened: string }).happened).toContain("It read ~/parts/tag/main.py.");
      expect(JSON.stringify(went.body)).not.toMatch(new RegExp(`${homedir()}|Mom's name tag|"d1"`));
      expect(JSON.stringify(await (await one(sent.id)).json())).not.toContain(initialToken);

      // Sending an already-sent report is idempotent and does not transmit again.
      const afterFirstSend = received.length;
      const again = await one(sent.id, "POST");
      expect(again.status).toBe(200);
      expect(received).toHaveLength(afterFirstSend);

      // Receiver 503 or 403 token mismatch on DELETE does NOT delete local report (returns 502).
      deleteStatus = 503;
      expect((await one(sent.id, "DELETE")).status).toBe(502);
      expect((await one(sent.id)).status).toBe(200);
      deleteStatus = 403;
      expect((await one(sent.id, "DELETE")).status).toBe(502);
      expect((await one(sent.id)).status).toBe(200);

      // Successful withdraw removes from receiver, wipes body/token on disk, and reports withdrawn state on GET 404.
      deleteStatus = 200;
      expect((await one(sent.id, "DELETE")).status).toBe(200);
      expect(received.at(-1)).toMatchObject({ method: "DELETE", url: `/api/reports/${sent.id}`, authorization: `Bearer ${initialToken}` });
      const withdrawnGet = await one(sent.id);
      expect(withdrawnGet.status).toBe(404);
      expect(await withdrawnGet.json()).toEqual({ ok: false, error: "not found", state: "withdrawn" });
      expect(rawRow(sent.id)).toEqual({ id: sent.id, report: "", token: null, sent: null, sent_to: null, state: "withdrawn" });

      // Dismissing a local draft wipes it locally without contacting the receiver and reports dismissed state.
      const localOnly = await post("Dismissed draft");
      const countBeforeDismiss = received.length;
      expect((await one(localOnly.id, "DELETE")).status).toBe(200);
      expect(received).toHaveLength(countBeforeDismiss);
      const localGet = await one(localOnly.id);
      expect(localGet.status).toBe(404);
      expect(await localGet.json()).toEqual({ ok: false, error: "not found", state: "dismissed" });

      // Even with automatic crash reporting switched off, an explicit confirmed Send report still sends to the configured receiver.
      desktop.on = false;
      const manual = await post("Explicit send with auto off");
      expect(manual.outgoing).toBe("draft");
      const manualRes = await one(manual.id, "POST");
      expect(manualRes.status).toBe(200);
      expect(((await manualRes.json()) as { report: Filed }).report.outgoing).toBe("sent");
      expect(received.at(-1)).toMatchObject({ method: "POST", url: "/api/reports", body: { id: manual.id, title: "Explicit send with auto off" } });

      // If the desktop launcher itself is temporarily unreachable, POST returns a retryable 502 (not 503 NO_RECEIVER).
      const stalled = await post("Stalled launcher");
      await launcher.close();
      const stalledRes = await one(stalled.id, "POST");
      expect(stalledRes.status).toBe(502);
      const stalledBody = (await stalledRes.json()) as { ok: boolean; code?: string; error: string };
      expect(stalledBody.code).toBeUndefined();
      expect(stalledBody.error).toContain("desktop app could not be reached");
    } finally {
      process.env.APP_DESKTOP = before;
      if (before === undefined) delete process.env.APP_DESKTOP;
      await Promise.all([receiver.close(), launcher.close().catch(() => undefined)]);
    }
  });
});

/** A server of the test's own on loopback, handed each request with its body. */
async function listen(answer: (req: IncomingMessage, res: ServerResponse, body: string) => void): Promise<{ at: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")));
    req.on("end", () => answer(req, res, body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { at: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => new Promise((resolve) => server.close(() => resolve())) };
}
