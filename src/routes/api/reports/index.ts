import { handled } from "../-guard";
import { json } from "@platform/shared/response.ts";
import { fileReport, listReports } from "../../../store/reports";

/**
 * The reports API: drafts created for the people who build the app
 * (report_issue), kept locally by store/reports.ts until explicitly sent. GET
 * lists every report, newest first, each with the facts the server attached —
 * the document and its version, the turn, who drafted it on which model, the
 * commit — by which the conversation it came from is found:
 * /api/session/<document>/messages and /turns. POST saves a local draft, as a
 * sender outside this process would; the agent's own go to the same store from
 * the command. One report is /api/reports/<id>, where POST sends a draft and
 * DELETE dismisses a draft or withdraws a sent report.
 *
 *   curl http://localhost:3010/api/reports
 *   curl -X POST -d '{"kind":"bug","title":"…","happened":"…","said":"…","repro":"…","door":"mcp"}' http://localhost:3010/api/reports
 */
export const HANDLERS = handled({
  GET: async () => json({ ok: true, reports: await listReports() }),

  POST: async ({ request }) => {
    const report = await fileReport(await request.json().catch(() => null));
    return "refused" in report ? json({ ok: false, error: report.refused }, 400) : json({ ok: true, report }, 201);
  },
});
