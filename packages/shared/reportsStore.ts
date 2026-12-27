import { chmodSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type Filed, type Report, REPORT_KINDS, type ReportAuthor, type ReportGithubLinks, type ReportMeta, type ReportOutcome, type ReportPreview } from "./report";
import { githubIssuesUrl, githubIssueUrl, newIds, postReport, scrubbed, scrubbedBody, withdrawSent } from "./reporting";

/**
 * Local SQLite store (`<dir>/reports.db`) for user/agent issue reports, stored
 * apart from documents so reports outlive deleted documents. Drafts are saved
 * locally with a persisted withdrawal token and never leave the machine until
 * explicitly sent; concurrent sends are serialized in-process, and withdrawing
 * or dismissing wipes the body and token while leaving only the terminal state.
 */

const TEXT = 4000;
const KINDS: ReadonlySet<string> = new Set(REPORT_KINDS);

function nonEmpty(v: unknown, max: number): string | undefined {
  return typeof v === "string" && v.length >= 1 && v.length <= max ? v : undefined;
}

function optionalStr(v: unknown, max?: number): { ok: true; value?: string } | { ok: false } {
  if (v === undefined) return { ok: true };
  if (typeof v !== "string" || (max !== undefined && v.length > max)) return { ok: false };
  return { ok: true, value: v };
}

function parseReport(sent: unknown): { ok: true; data: Report } | { ok: false; error: string } {
  if (!sent || typeof sent !== "object" || Array.isArray(sent)) return { ok: false, error: "the report: expected an object" };
  const raw = sent as Record<string, unknown>;
  const issues: string[] = [];

  const kind = typeof raw.kind === "string" && KINDS.has(raw.kind) ? (raw.kind as Report["kind"]) : undefined;
  if (!kind) issues.push(`kind: expected one of ${REPORT_KINDS.join(", ")}`);
  const title = nonEmpty(raw.title, 120);
  if (!title) issues.push("title: expected a non-empty string up to 120 characters");
  const happened = nonEmpty(raw.happened, TEXT);
  if (!happened) issues.push(`happened: expected a non-empty string up to ${TEXT} characters`);
  const said = nonEmpty(raw.said, TEXT);
  if (!said) issues.push(`said: expected a non-empty string up to ${TEXT} characters`);
  const repro = nonEmpty(raw.repro, TEXT);
  if (!repro) issues.push(`repro: expected a non-empty string up to ${TEXT} characters`);

  const workaround = optionalStr(raw.workaround, TEXT);
  if (!workaround.ok) issues.push(`workaround: expected a string up to ${TEXT} characters`);

  const door = raw.door === "app" || raw.door === "mcp" ? raw.door : undefined;
  if (!door) issues.push('door: expected "app" or "mcp"');

  let document: Report["document"];
  if (raw.document !== undefined) {
    if (!raw.document || typeof raw.document !== "object" || Array.isArray(raw.document)) {
      issues.push("document: expected an object");
    } else {
      const d = raw.document as Record<string, unknown>;
      const id = typeof d.id === "string" && d.id.length >= 1 ? d.id : undefined;
      if (!id) issues.push("document.id: expected a non-empty string");
      const docTitle = optionalStr(d.title);
      if (!docTitle.ok) issues.push("document.title: expected a string");
      const version = typeof d.version === "number" && Number.isInteger(d.version) && d.version >= 0 ? d.version : undefined;
      if (version === undefined) issues.push("document.version: expected a non-negative integer");
      if (id && docTitle.ok && version !== undefined) {
        document = { id, ...(docTitle.value !== undefined ? { title: docTitle.value } : {}), version };
      }
    }
  }

  const turn = optionalStr(raw.turn);
  if (!turn.ok) issues.push("turn: expected a string");

  let by: ReportAuthor | undefined;
  if (raw.by !== undefined) {
    if (!raw.by || typeof raw.by !== "object" || Array.isArray(raw.by)) {
      issues.push("by: expected an object");
    } else {
      const b = raw.by as Record<string, unknown>;
      const harness = typeof b.harness === "string" && b.harness.length >= 1 ? b.harness : undefined;
      if (!harness) issues.push("by.harness: expected a non-empty string");
      const harnessVersion = optionalStr(b.harnessVersion);
      if (!harnessVersion.ok) issues.push("by.harnessVersion: expected a string");
      const model = optionalStr(b.model);
      if (!model.ok) issues.push("by.model: expected a string");
      const effort = optionalStr(b.effort);
      if (!effort.ok) issues.push("by.effort: expected a string");
      if (harness && harnessVersion.ok && model.ok && effort.ok) {
        by = {
          harness,
          ...(harnessVersion.value !== undefined ? { harnessVersion: harnessVersion.value } : {}),
          ...(model.value !== undefined ? { model: model.value } : {}),
          ...(effort.value !== undefined ? { effort: effort.value } : {}),
        };
      }
    }
  }

  const commit = optionalStr(raw.commit);
  if (!commit.ok) issues.push("commit: expected a string");

  if (issues.length || !kind || !title || !happened || !said || !repro || !door || !workaround.ok || !turn.ok || !commit.ok) {
    return { ok: false, error: issues.join("; ") };
  }
  return {
    ok: true,
    data: {
      kind,
      title,
      happened,
      said,
      repro,
      ...(workaround.value !== undefined ? { workaround: workaround.value } : {}),
      door,
      ...(document ? { document } : {}),
      ...(turn.value !== undefined ? { turn: turn.value } : {}),
      ...(by ? { by } : {}),
      ...(commit.value !== undefined ? { commit: commit.value } : {}),
    },
  };
}

type ReportState = "draft" | "sent" | ReportOutcome;

interface StoredReport {
  id: string;
  at: number;
  report: string;
  /** Persisted at draft creation so retries and concurrent sends always share one withdrawal token. */
  token: string | null;
  sent: number | null;
  sentTo: string | null;
  state: ReportState;
}

const COLUMNS = "id, at, report, token, sent, sent_to, state";

const row = (r: Record<string, unknown>): StoredReport => ({
  id: String(r.id),
  at: Number(r.at),
  report: String(r.report),
  token: r.token == null ? null : String(r.token),
  sent: r.sent == null ? null : Number(r.sent),
  sentTo: r.sent_to == null ? null : String(r.sent_to),
  state: (r.state === "sent" || r.state === "dismissed" || r.state === "withdrawn" ? r.state : "draft") as ReportState,
});

const filed = (r: StoredReport): Filed => ({
  id: r.id,
  at: r.at,
  ...(JSON.parse(r.report) as Report),
  outgoing: r.state === "sent" || r.sent !== null ? "sent" : "draft",
});

/** Receiver endpoint and version/system info supplied by the host environment (such as a desktop launcher). */
export interface ReportTarget {
  to?: string;
  version?: string;
  system?: string;
  wsl?: boolean;
  /** True when a host launcher is configured but temporarily unreachable, so callers retry instead of treating the build as lacking a receiver. */
  unreachable?: boolean;
}

type SendFiledResult = { report: Filed } | { missing: true } | { unavailable: string } | { failed: string; status?: number };

/** Create a local SQLite-backed issue report store in `dir`. */
export function reportsStore(opts: {
  dir: string;
  target: () => Promise<ReportTarget | undefined>;
  commit?: () => string | undefined;
  repo?: string;
}) {
  const sending = new Map<string, Promise<SendFiledResult>>();

  /** Opened per use and closed immediately so Windows can remove the folder freely. */
  function withDb<T>(use: (d: DatabaseSync) => T): T {
    mkdirSync(opts.dir, { recursive: true, mode: 0o700 });
    const dbFile = join(opts.dir, "reports.db");
    const d = new DatabaseSync(dbFile, { timeout: 5000 });
    if (process.platform !== "win32") {
      try {
        chmodSync(dbFile, 0o600);
      } catch {
        // Ignore on filesystems without POSIX modes.
      }
    }
    try {
      d.exec("CREATE TABLE IF NOT EXISTS reports (id TEXT PRIMARY KEY, at INTEGER NOT NULL, report TEXT NOT NULL, token TEXT, sent INTEGER, sent_to TEXT, state TEXT NOT NULL DEFAULT 'draft')");
      return use(d);
    } finally {
      d.close();
    }
  }

  function receiverOf(t: ReportTarget | undefined): { to: string; version: string; system: string } | undefined {
    return t?.to ? { to: t.to, version: t.version ?? "unknown", system: t.system ?? `${process.platform}-${process.arch}` } : undefined;
  }

  /** A report as it is sent: the agent's words and how it was filed, each home folder `~`; never the document, its title, or the turn. */
  function outgoing(r: StoredReport, at: { version: string; system: string }) {
    const report = JSON.parse(r.report) as Report;
    const homes = [homedir()];
    const by = report.by && [report.by.harness, report.by.harnessVersion, report.by.model, report.by.effort].filter(Boolean).join(" · ");
    const body = scrubbedBody({ happened: report.happened, said: report.said, repro: report.repro, workaround: report.workaround, door: report.door, by, commit: report.commit }, homes);
    return { id: r.id, token: r.token!, kind: report.kind, version: at.version, system: at.system, title: scrubbed(report.title, homes), body };
  }

  /** Exact version/system metadata, server-scrubbed preview, and optional public GitHub follow-up links for a report. */
  async function reportDetails(report: Filed): Promise<{ meta: ReportMeta; preview: ReportPreview; github?: ReportGithubLinks }> {
    const t = await opts.target();
    const at = receiverOf(t);
    const meta: ReportMeta = at
      ? { version: at.version, system: at.system }
      : {
          version: t?.version ?? opts.commit?.() ?? "dev",
          system: t?.system ?? `${process.platform}-${process.arch}`,
        };
    const wsl = t?.wsl ?? (process.platform === "linux" && Boolean(process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP));
    const homes = [homedir()];
    const by = report.by && [report.by.harness, report.by.harnessVersion, report.by.model, report.by.effort].filter(Boolean).join(" · ");
    const preview: ReportPreview = {
      title: scrubbed(report.title, homes),
      happened: scrubbed(report.happened, homes),
      said: scrubbed(report.said, homes),
      repro: scrubbed(report.repro, homes),
      ...(report.workaround ? { workaround: scrubbed(report.workaround, homes) } : {}),
      ...(by ? { by: scrubbed(by, homes) } : {}),
    };
    const issue = githubIssueUrl(opts.repo, report, meta, { homes, wsl });
    const issues = githubIssuesUrl(opts.repo);
    return {
      meta,
      preview,
      ...(issue && issues ? { github: { issue, issues } } : {}),
    };
  }

  /** One active report by id, or undefined once dismissed, withdrawn, or never filed. */
  async function readReport(id: string): Promise<Filed | undefined> {
    const found = withDb((d) => d.prepare(`SELECT ${COLUMNS} FROM reports WHERE id = ? AND state IN ('draft', 'sent')`).get(id));
    return found ? filed(row(found)) : undefined;
  }

  /** Keep a report locally as a draft with a persisted withdrawal token: never sent over the network until explicitly sent. */
  async function fileReport(sent: unknown): Promise<Filed | { refused: string }> {
    const checked = parseReport(sent);
    if (!checked.ok) return { refused: checked.error };
    const { id, token } = newIds();
    const at = Date.now();
    withDb((d) => d.prepare("INSERT INTO reports (id, at, report, token, state) VALUES (?, ?, ?, ?, 'draft')").run(id, at, JSON.stringify(checked.data), token));
    return (await readReport(id))!;
  }

  async function sendFiledReportOnce(id: string): Promise<SendFiledResult> {
    const found = withDb((d) => d.prepare(`SELECT ${COLUMNS} FROM reports WHERE id = ? AND state IN ('draft', 'sent')`).get(id));
    if (!found) return { missing: true };
    const r = row(found);
    if (r.state === "sent" || r.sent !== null) return { report: filed(r) };
    const t = await opts.target();
    if (t?.unreachable) return { failed: "The desktop app could not be reached: try again." };
    const at = receiverOf(t);
    if (!at) return { unavailable: "This build has no report receiver configured." };
    let token = r.token;
    if (!token) {
      token = newIds().token;
      withDb((d) => d.prepare("UPDATE reports SET token = ? WHERE id = ? AND token IS NULL").run(token, r.id));
    }
    const res = await postReport(at.to, outgoing({ ...r, token }, at));
    if (!res.ok) {
      return {
        failed: res.error ?? "The report receiver could not be reached: try again.",
        ...(res.status !== undefined ? { status: res.status } : {}),
      };
    }
    withDb((d) => d.prepare("UPDATE reports SET sent = ?, sent_to = ?, state = 'sent' WHERE id = ? AND state = 'draft'").run(Date.now(), at.to, r.id));
    const updated = await readReport(r.id);
    return updated ? { report: updated } : { missing: true };
  }

  /** Explicitly send a locally drafted report to the receiver, even when automatic crash reporting is off. */
  function sendFiledReport(id: string): Promise<SendFiledResult> {
    const active = sending.get(id);
    if (active) return active;
    const work = sendFiledReportOnce(id).finally(() => {
      if (sending.get(id) === work) sending.delete(id);
    });
    sending.set(id, work);
    return work;
  }

  /** Every active report filed, newest first. */
  async function listReports(): Promise<Filed[]> {
    return withDb((d) => d.prepare(`SELECT ${COLUMNS} FROM reports WHERE state IN ('draft', 'sent') ORDER BY at DESC, rowid DESC`).all().map(row)).map(filed);
  }

  /** Whether a removed report was dismissed locally or withdrawn from the receiver, or undefined if active or never filed. */
  async function reportOutcome(id: string): Promise<ReportOutcome | undefined> {
    const found = withDb((d) => d.prepare("SELECT state FROM reports WHERE id = ?").get(id));
    const state = found ? String(found.state) : undefined;
    return state === "dismissed" || state === "withdrawn" ? state : undefined;
  }

  /** Withdraw a sent report from the receiver (or dismiss a local draft), wiping its body and token on disk while retaining only its outcome. */
  async function withdrawReport(id: string): Promise<boolean | { kept: string }> {
    await sending.get(id)?.catch(() => undefined);
    const found = withDb((d) => d.prepare(`SELECT ${COLUMNS} FROM reports WHERE id = ? AND state IN ('draft', 'sent')`).get(id));
    if (!found) return false;
    const r = row(found);
    const wasSent = r.state === "sent" || r.sent !== null;
    if (wasSent && r.sentTo && r.token && !(await withdrawSent(r.sentTo, r.id, r.token))) {
      return { kept: "the people who build it could not be reached to take it back: try again" };
    }
    const outcome: ReportOutcome = wasSent ? "withdrawn" : "dismissed";
    return withDb((d) => Number(d.prepare("UPDATE reports SET report = '', token = NULL, sent_to = NULL, sent = NULL, state = ? WHERE id = ? AND state IN ('draft', 'sent')").run(outcome, id).changes) > 0);
  }

  return { reportDetails, fileReport, sendFiledReport, listReports, readReport, reportOutcome, withdrawReport };
}
