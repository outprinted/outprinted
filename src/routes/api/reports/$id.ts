import { handled } from "../-guard";
import { json } from "@platform/shared/response.ts";
import { readReport, reportDetails, reportOutcome, sendFiledReport, withdrawReport } from "../../../store/reports";

/**
 * One drafted or sent report (store/reports.ts): GET reads it alongside the
 * exact version/system metadata, server-scrubbed preview, and optional public
 * GitHub follow-up links, and answers 404 (with `state: "dismissed" |
 * "withdrawn"` when removed) so cards stay accurate across reloads; POST
 * explicitly sends a draft to the receiver only with same-origin
 * `Sec-Fetch-Site` (when present) and `x-report-confirm: 1` (400 without
 * confirmation, 503 with `code: "NO_RECEIVER"` when no receiver is configured,
 * 429 when rate limited, 502 when unreachable); DELETE dismisses a local draft
 * or withdraws a sent report from the receiver (502 when unreachable, keeping
 * the report).
 *
 *   curl -X POST -H "x-report-confirm: 1" http://localhost:3010/api/reports/<id>
 *   curl -X DELETE http://localhost:3010/api/reports/<id>
 */
async function notFound(id: string) {
  const state = await reportOutcome(id);
  return json({ ok: false, error: "not found", ...(state ? { state } : {}) }, 404);
}

export const HANDLERS = handled({
  GET: async ({ params }) => {
    const report = await readReport(params.id);
    return report ? json({ ok: true, report, ...(await reportDetails(report)) }) : notFound(params.id);
  },

  POST: async ({ params, request }) => {
    const site = request.headers.get("sec-fetch-site")?.toLowerCase();
    if (site && site !== "same-origin") return json({ ok: false, error: "cross-site report send refused" }, 403);
    if (request.headers.get("x-report-confirm") !== "1") return json({ ok: false, error: "sending a report requires explicit UI confirmation" }, 400);
    const sent = await sendFiledReport(params.id);
    if ("missing" in sent) return notFound(params.id);
    if ("unavailable" in sent) return json({ ok: false, code: "NO_RECEIVER", error: sent.unavailable }, 503);
    if ("failed" in sent) return json({ ok: false, error: sent.failed }, sent.status === 429 ? 429 : 502);
    return json({ ok: true, report: sent.report, ...(await reportDetails(sent.report)) });
  },

  DELETE: async ({ params }) => {
    const withdrawn = await withdrawReport(params.id);
    if (typeof withdrawn === "object") return json({ ok: false, error: withdrawn.kept }, 502);
    return withdrawn ? json({ ok: true }) : notFound(params.id);
  },
});
