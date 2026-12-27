import type { Filed, ReportMeta } from "./report.ts";
import { randomUuid } from "./uuid.ts";

/**
 * What leaves the person's computer when an app tells the people who build
 * it that something went wrong, its sending to the receiver the app names,
 * and optional pre-filled public GitHub issue links built from scrubbed
 * fields. The home folder is written `~`, and no web address, e-mail
 * address, click, console line, time zone or language goes.
 */

/** What a report is about: a start that failed, or what someone filed: a bug, something missing, an idea. */
type SentKind = "start" | "bug" | "missing" | "idea";

/** A report as it is sent. */
export interface Outgoing {
  /** The sender's own id: sent again, it is the one report; withdrawn, it is named by it. */
  readonly id: string;
  /** What withdraws it, which the sender alone keeps. */
  readonly token: string;
  readonly kind: SentKind;
  /** The app's version. */
  readonly version: string;
  /** The system it runs on, as Node names it (`win32-x64`). */
  readonly system: string;
  readonly title: string;
  /** The rest, each a line of words. */
  readonly body: Readonly<Record<string, string | number>>;
}

/** A single path token without separators, tilde, or surrounding punctuation; up to two internal spaces when followed by a separator so spaced usernames scrub without eating prose or already-scrubbed `~/...` paths. */
const PATH_TOKEN = String.raw`[^\s/\\~,:;()[\]"'<>|]+`;
const SEP = String.raw`(?:\\\\|\\\/|[\\/])`;
const SLASH = String.raw`\\?\/`;
const SPACED_NAME = String.raw`${PATH_TOKEN}(?: ${PATH_TOKEN}){0,2}(?=${SEP})`;
const QUOTED_SPACED_NAME = String.raw`${PATH_TOKEN}(?: ${PATH_TOKEN}){0,2}(?=["'])`;

/** A home folder as the systems write it (both slash styles, JSON-escaped slashes/backslashes, UNC paths, env dumps, and spaced usernames), the one of this computer among them (`homes`), which a report says as `~`. */
const HOMES = [
  // Stop before another KEY=VAL assignment on the same line so env dumps do not eat trailing variables, and support non-standard USERPROFILE locations (e.g. D:\Profiles\Alice).
  /(?<=\b(?:HOME|USERPROFILE)=)(?:[A-Za-z]:(?:\\\\|[\\/])|\\?\/)(?:[^\r\n"'<>|;\s]| (?!\s|[A-Z_][A-Z0-9_]*=))+/gi,
  new RegExp(
    [
      String.raw`(?:\\\\\\\\|\\\\|\/\/)[Ww][Ss][Ll](?:\.[Ll][Oo][Cc][Aa][Ll][Hh][Oo][Ss][Tt]|\$)${SEP}${PATH_TOKEN}(?: ${PATH_TOKEN}){0,2}${SEP}[Hh][Oo][Mm][Ee]${SEP}${SPACED_NAME}`,
      String.raw`(?:\\\\\\\\|\\\\)${PATH_TOKEN}${SEP}[Uu][Ss][Ee][Rr][Ss]${SEP}${SPACED_NAME}`,
      String.raw`${SLASH}mnt${SLASH}[A-Za-z]${SLASH}[Uu][Ss][Ee][Rr][Ss]${SLASH}${SPACED_NAME}`,
      String.raw`\b[A-Za-z]:${SEP}[Uu][Ss][Ee][Rr][Ss]${SEP}${SPACED_NAME}`,
      String.raw`${SLASH}[Hh][Oo][Mm][Ee]${SLASH}${SPACED_NAME}`,
      String.raw`${SLASH}[Uu][Ss][Ee][Rr][Ss]${SLASH}${SPACED_NAME}`,
      String.raw`(?<=["'])(?:[A-Za-z]:${SEP}[Uu][Ss][Ee][Rr][Ss]${SEP}|${SLASH}(?:[Hh][Oo][Mm][Ee]|[Uu][Ss][Ee][Rr][Ss])${SLASH})${QUOTED_SPACED_NAME}`,
    ].join("|"),
    "g",
  ),
  /(?:\\\\\\\\|\\\\|\/\/)wsl(?:\.localhost|\$)(?:\\\\|\\\/|[\\/])[^\\/\s"'<>|),;]+(?:\\\\|\\\/|[\\/])home(?:\\\\|\\\/|[\\/])[^\\/\s"'<>|),;]+/gi,
  /(?:\\\\\\\\|\\\\)[^\\/\s"'<>|),;]+(?:\\\\|\\)Users(?:\\\\|\\)[^\\/\s"'<>|),;]+/gi,
  /\\?\/mnt\\?\/[a-z]\\?\/Users\\?\/[^\\/\s"'<>|),;]+/gi,
  /\b[A-Z]:(?:\\\\|[\\/])Users(?:\\\\|[\\/])[^\\/\s"'<>|),;]+/gi,
  /\\?\/(?:home|Users)\\?\/[^\\/\s"'<>|),;]+/gi,
];
const UNC_SHARE = /(?<![A-Za-z0-9_~:\\])(?:\\\\\\\\|\\\\)[A-Za-z0-9._-]+(?:\\\\|\\)[A-Za-z0-9.$_-]+(?:(?:\\\\|\\)[^\s"'<>|),;]+)*/g;
// Bounded scheme length prevents quadratic backtracking on long dot/hyphen runs without `://`.
const URL_ADDRESS = /\b[a-z][a-z0-9+.-]{0,15}:\/\/[^\s"'<>)\]}]+/gi;
const IPV4_ADDRESS = /(?<!\d)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?::\d{1,5})?(?!\d)/g;
const BRACKETED_IPV6 = /\[([0-9a-fA-F:.]{2,45})(?:%[A-Za-z0-9._-]+)?\](:\d{1,5})?/g;
const BARE_IPV6 = /(?<![A-Za-z0-9_:])([0-9a-fA-F:]{2,45}(?:\.\d{1,3}){0,3})(?:%[A-Za-z0-9._-]+)?(?![A-Za-z0-9_])/g;
// Negative lookbehind keeps matching linear on long dot-separated strings.
const PRIVATE_HOST = /(?<![A-Za-z0-9.-])([A-Za-z0-9](?:[A-Za-z0-9.-]{0,240}[A-Za-z0-9])?)\.(?:ts\.net|local)\b/gi;
const WSL_DISTRO = /\bWSL\s*\([^)\r\n]{1,64}\)/g;
const CODE_EXTENSIONS = new Set([
  "js", "ts", "mjs", "cjs", "jsx", "tsx", "py", "cpp", "hpp", "cc", "hh",
  "sh", "ps1", "json", "yaml", "yml", "toml", "css", "html", "map", "rs",
  "go", "rb", "java", "kt", "swift", "cmake", "lock", "log", "txt", "md",
  "stl", "step", "3mf", "gcode", "exe", "dll", "so", "dylib", "wasm", "node",
]);
const SECRETS: ReadonlyArray<readonly [RegExp, string]> = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, "<redacted>"],
  [/\b(Authorization:\s*Basic\s+)[A-Za-z0-9+/=]{4,}(?=$|[\s"',;)\]}])/gi, "$1<redacted>"],
  [/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}(?=$|[\s"',;)\]}])/gi, "$1<redacted>"],
  [/(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?=$|[\s"',;)\]}])/g, "<redacted>"],
  [/(?<![A-Za-z0-9_-])(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AIza[0-9A-Za-z_-]{20,}|npm_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})(?=$|[\s"',;)\]}])/g, "<redacted>"],
  [/(["']?\b(?:access[_ -]?code|lan[_ -]?code|api[_ -]?key|token|password|secret)\b["']?\s*[:=]\s*["']?)([^\s"',;}\]&]{4,})(["']?)/gi, "$1<redacted>$3"],
  [/\b((?:USER|USERNAME|LOGNAME|COMPUTERNAME)=)([^\r\n\s"'<>|;,]+)/g, "$1<redacted>"],
  [/\b(PASS\s+)([^\s\r\n]{4,})/g, "$1<redacted>"],
  [/\b(bblp:)([^\s@"'<>]{4,})/gi, "$1<redacted>"],
  [/([?&](?:key|token|code|secret|auth|password)=)[^&\s"'<>)\]}]+/gi, "$1<redacted>"],
  [/\b(?:00M|00W|01P|01S|022|030|039|03W|093|094|20P|22E|239|26A|31B|32X)[0-9A-Z]{2}[A-Z][0-9A-Z]{9}\b/gi, "<printer-serial>"],
];

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function isIpv4Octets(s: string): boolean {
  const parts = s.split(".");
  if (parts.length !== 4) return false;
  return parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255);
}

function isValidIpv6(raw: string): boolean {
  let text = raw;
  if (text.includes(".")) {
    const lastColon = text.lastIndexOf(":");
    if (lastColon < 0 || !isIpv4Octets(text.slice(lastColon + 1))) return false;
    text = `${text.slice(0, lastColon + 1)}0:0`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return false;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  if (halves.length === 1 && left.length !== 8) return false;
  if (halves.length === 2 && left.length + right.length >= 8) return false;
  const hex = /^[0-9a-fA-F]{1,4}$/;
  return left.every((g) => hex.test(g)) && right.every((g) => hex.test(g));
}

function isLikelyBareIpv6(candidate: string): boolean {
  if (candidate === "::" || !isValidIpv6(candidate)) return false;
  if (!candidate.includes("::")) return true;
  if (candidate.startsWith("::")) return true;
  const colonCount = (candidate.match(/:/g) ?? []).length;
  if (colonCount >= 3) return true;
  // Two-colon shorthand like `fe80::1` or `fd7a::1`: require a standard IPv6 prefix so hex words like `face::0` stay untouched.
  const first = Number.parseInt(candidate.slice(0, candidate.indexOf(":")), 16);
  return (first >= 0x2000 && first <= 0x3fff) || (first >= 0xfc00 && first <= 0xfdff) || (first >= 0xfe80 && first <= 0xfebf) || first >= 0xff00;
}

/** Strictly linear e-mail scrubber avoiding regex backtracking and code stack-frame false positives (`fn@app.js:42`). */
function scrubEmails(text: string): string {
  if (!text.includes("@")) return text;
  const localChar = (c: number) =>
    (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 46 || c === 95 || c === 37 || c === 43 || c === 45;
  const domainChar = (c: number) =>
    (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 46 || c === 45;
  const alnum = (c: number) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122);

  let out = "";
  let copied = 0;
  let pos = 0;
  while (pos < text.length) {
    const at = text.indexOf("@", pos);
    if (at < 0) break;
    let left = at;
    while (left > copied && at - left < 64 && localChar(text.charCodeAt(left - 1))) left--;
    while (left < at && !alnum(text.charCodeAt(left))) left++;
    let right = at + 1;
    while (right < text.length && right - (at + 1) < 253 && domainChar(text.charCodeAt(right))) right++;
    while (right > at + 1 && text.charCodeAt(right - 1) === 46) right--;

    const local = text.slice(left, at);
    const domain = text.slice(at + 1, right);
    const followedByLine = text.charCodeAt(right) === 58 && right + 1 < text.length && text.charCodeAt(right + 1) >= 48 && text.charCodeAt(right + 1) <= 57;
    let isEmail = false;
    if (local.length > 0 && alnum(local.charCodeAt(local.length - 1)) && domain.includes(".")) {
      if (isIpv4Octets(domain)) {
        isEmail = !followedByLine;
      } else if (!followedByLine && !domain.includes("..")) {
        const labels = domain.split(".");
        const tld = labels[labels.length - 1]!.toLowerCase();
        const validLabels = labels.every((l) => l.length > 0 && alnum(l.charCodeAt(0)) && alnum(l.charCodeAt(l.length - 1)));
        const validTld = /^(?:xn--[a-z0-9-]{2,}|[a-z]{2,24})$/.test(tld) && !CODE_EXTENSIONS.has(tld);
        isEmail = validLabels && validTld;
      }
    }
    if (isEmail) {
      out += `${text.slice(copied, left)}<e-mail>`;
      copied = right;
      pos = right;
    } else {
      pos = at + 1;
    }
  }
  return copied === 0 ? text : out + text.slice(copied);
}

function scrubNetAddresses(text: string): string {
  let out = text.replace(IPV4_ADDRESS, (m, a: string, b: string, c: string, d: string) =>
    Number(a) <= 255 && Number(b) <= 255 && Number(c) <= 255 && Number(d) <= 255 ? "<address>" : m,
  );
  out = out.replace(BRACKETED_IPV6, (m, inner: string, port: string | undefined, offset: number, full: string) => {
    // Preserve Python slice expressions like `a[::2]`, `xs[::1]`, `arr[::]`.
    if (offset > 0 && /[A-Za-z0-9_)\]]/.test(full[offset - 1]!)) return m;
    if (!inner.includes(":") || !isValidIpv6(inner)) return m;
    if (inner === "::" && !port) return m;
    return "<address>";
  });
  out = out.replace(BARE_IPV6, (m, addr: string, offset: number, full: string) => {
    // Bracketed addresses and Python slices like `a[::2]` are handled above by BRACKETED_IPV6.
    if (offset > 0 && full[offset - 1] === "[" && full[offset + m.length] === "]") return m;
    // Preserve a single trailing colon (`fe80::1: connection refused`) while scrubbing the IPv6 address before it.
    let candidate = addr;
    let suffix = m.slice(addr.length);
    if (candidate.endsWith(":") && !candidate.endsWith("::")) {
      candidate = candidate.slice(0, -1);
      suffix = `:${suffix}`;
    }
    return isLikelyBareIpv6(candidate) ? `<address>${suffix.startsWith(":") ? ":" : ""}` : m;
  });
  out = out.replace(PRIVATE_HOST, (m, prefix: string) => (prefix.includes("..") ? m : "<address>"));
  return out;
}

/** `text` as a report sends it: each home folder `~`, no web, e-mail, network address, or token/serial secret. */
export function scrubbed(text: string, homes: readonly string[] = []): string {
  let out = text;
  const normalizedHomes = Array.from(
    new Set(
      homes.flatMap((h) => {
        const trimmed = h.replace(/[\\/]+$/, "");
        if (trimmed.length <= 1) return [];
        const variants = [trimmed];
        if (trimmed.includes("\\")) {
          variants.push(trimmed.replaceAll("\\", "/"));
          variants.push(trimmed.replaceAll("\\", "\\\\"));
        }
        if (trimmed.includes("/")) {
          variants.push(trimmed.replaceAll("/", "\\/"));
        }
        if (/^[A-Za-z]:\//.test(trimmed)) {
          const back = trimmed.replaceAll("/", "\\");
          variants.push(back, back.replaceAll("\\", "\\\\"));
        }
        return variants;
      }),
    ),
  ).sort((a, b) => b.length - a.length);
  for (const home of normalizedHomes) {
    if (/^[A-Za-z]:[\\/]/.test(home)) out = out.replace(new RegExp(escapeRegExp(home), "gi"), "~");
    else out = out.split(home).join("~");
  }
  for (const home of HOMES) out = out.replace(home, "~");
  out = out.replace(WSL_DISTRO, "WSL");
  out = out.replace(UNC_SHARE, "<unc-path>");
  // Scrub URLs before e-mails (for userinfo URLs), then e-mails before bare IPs/hosts (for user@ip).
  out = out.replace(URL_ADDRESS, (m) => {
    const trimmed = m.replace(/[.,;:]+$/, "");
    return `<address>${m.slice(trimmed.length)}`;
  });
  out = scrubEmails(out);
  out = scrubNetAddresses(out);
  for (const [pattern, replacement] of SECRETS) out = out.replace(pattern, replacement);
  return out;
}

/** Each of `body`'s words scrubbed. */
export function scrubbedBody(body: Readonly<Record<string, string | number | undefined>>, homes: readonly string[] = []): Record<string, string | number> {
  return Object.fromEntries(Object.entries(body).flatMap(([key, value]) => (value === undefined ? [] : [[key, typeof value === "string" ? scrubbed(value, homes) : value]])));
}

/** A new report's id and token. */
export function newIds(): { id: string; token: string } {
  const hex = (bytes: number) => Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) => b.toString(16).padStart(2, "0")).join("");
  return { id: randomUuid(), token: hex(32) };
}

/** Sends `report` to the receiver at `to`, returning whether it succeeded and any server status or error message. */
export async function postReport(to: string, report: Outgoing): Promise<{ ok: true } | { ok: false; status?: number; error?: string }> {
  try {
    const answer = await fetch(to, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(report), signal: AbortSignal.timeout(10_000) });
    if (answer.ok) return { ok: true };
    const body = (await answer.json().catch(() => null)) as { error?: unknown } | null;
    const error = typeof body?.error === "string" && body.error.trim() ? body.error.trim() : undefined;
    return { ok: false, status: answer.status, ...(error ? { error } : {}) };
  } catch {
    return { ok: false };
  }
}

/** Sends `report` to the receiver at `to`: whether it took it. */
export async function sendReport(to: string, report: Outgoing): Promise<boolean> {
  return (await postReport(to, report)).ok;
}

/** Withdraws the report `id` from the receiver at `to`, by its token: whether the receiver no longer has it (2xx or 404, never 403). */
export async function withdrawSent(to: string, id: string, token: string): Promise<boolean> {
  try {
    const answer = await fetch(`${to}/${encodeURIComponent(id)}`, { method: "DELETE", headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000) });
    return answer.ok || answer.status === 404;
  } catch {
    return false;
  }
}

/** Electron's Windows `shell.openExternal` caps URLs at 2081 characters and GitHub's signed-out login redirect also drops long `return_to` queries; keep pre-filled URLs safely below 2000. */
const MAX_GITHUB_URL = 2000;

/** Normalizes a public `https://github.com/<owner>/<repo>` URL or returns undefined for any other host or malformed URL. */
function normalizeGithubRepo(repo: string | undefined): string | undefined {
  if (!repo) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(repo.trim());
  } catch {
    return undefined;
  }
  if (parsed.origin !== "https://github.com" || parsed.username || parsed.password || parsed.search || parsed.hash) return undefined;
  const cleanPath = parsed.pathname.replace(/\/+$/, "").replace(/\.git$/i, "");
  if (!/^\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(cleanPath)) return undefined;
  return `https://github.com${cleanPath}`;
}

/** Maps runtime system info onto `.github/ISSUE_TEMPLATE/bug.yml`'s `system` dropdown options. */
function githubSystemOption(system: string | undefined, wsl?: boolean): "Windows" | "Windows with WSL" | "macOS" | "Linux" | undefined {
  if (wsl) return "Windows with WSL";
  if (!system) return undefined;
  const lower = system.toLowerCase();
  if (lower.startsWith("win32") || lower.startsWith("windows")) return "Windows";
  if (lower.startsWith("darwin") || lower.startsWith("mac")) return "macOS";
  if (lower.startsWith("linux")) return "Linux";
  return undefined;
}

/** Truncates `text` to at most `maxChars` UTF-16 code units without splitting a surrogate pair. */
function safeSlice(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  let end = maxChars;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--;
  return text.slice(0, end).trimEnd();
}

/** Replace angle-bracket scrub tokens with square brackets so GitHub Markdown does not strip them as unknown HTML tags. */
const githubPlaceholders = (text: string): string => text.replace(/<(address|e-mail|redacted|unc-path|printer-serial)>/g, "[$1]");

/** Make prose safe for GitHub Markdown: visible scrub tokens, escaped headings, and zero-width breaks after `@` so mentions cannot fire even inside split code spans or punctuation. */
function githubProse(text: string): string {
  return githubPlaceholders(text)
    .replace(/^([ \t]*)#/gm, "$1\\#")
    .replace(/(?<![A-Za-z0-9_])@(?=[A-Za-z0-9])/g, "@\u200b");
}

/** Wrap reproduction steps in a code fence longer than any internal backtick run so comments and decorators render literally. */
function githubFenced(text: string): string {
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}text\n${text}\n${fence}`;
}

/** Shortens a 40-character hexadecimal git commit SHA to 12 characters. */
const shortSha = (value: string): string => value.replace(/^([0-9a-f]{12})[0-9a-f]{28}$/, "$1");

/** The repository's public GitHub issues list URL, or undefined when `repo` is not a valid `https://github.com/<owner>/<repo>` URL. */
export function githubIssuesUrl(repo: string | undefined): string | undefined {
  const base = normalizeGithubRepo(repo);
  return base ? `${base}/issues` : undefined;
}

/**
 * Builds a pre-filled public GitHub issue URL for a report using `.github/ISSUE_TEMPLATE/bug.yml`
 * or `idea.yml`. Every field is scrubbed with the caller's `homes`, `said` (raw user chat quote)
 * and local document/turn details are omitted so private prose is never placed in a public URL,
 * and only the public report id (never a withdrawal token) is included as a reference when sent.
 */
export function githubIssueUrl(
  repo: string | undefined,
  report: Pick<Filed, "id" | "kind" | "title" | "happened" | "repro" | "workaround" | "by" | "commit" | "outgoing">,
  meta?: ReportMeta,
  opts?: { readonly homes?: readonly string[]; readonly wsl?: boolean },
): string | undefined {
  const base = normalizeGithubRepo(repo);
  if (!base) return undefined;
  const homes = opts?.homes ?? [];

  const shortCommit = report.commit ? shortSha(report.commit) : undefined;
  let version: string | undefined;
  if (meta?.version && meta.version !== "unknown" && meta.version !== "dev") {
    const cleanVersion = shortSha(meta.version);
    version = shortCommit && !cleanVersion.includes(shortCommit) && meta.version !== report.commit ? `${cleanVersion} (${shortCommit})` : cleanVersion;
  } else {
    version = shortCommit ?? meta?.version;
  }
  const by = report.by && [report.by.harness, report.by.harnessVersion, report.by.model, report.by.effort].filter(Boolean).join(" · ");
  const refLine = report.outgoing === "sent" ? `Private report reference: ${report.id}` : undefined;

  const cleanTitle = githubPlaceholders(scrubbed(report.title, homes));
  const cleanRepro = githubPlaceholders(scrubbed(report.repro, homes));
  const cleanDetail = [githubProse(scrubbed(report.happened, homes)), report.workaround ? `Workaround:\n${githubProse(scrubbed(report.workaround, homes))}` : undefined]
    .filter(Boolean)
    .join("\n\n");

  const isBug = report.kind === "bug";
  const cleanVersion = version ? safeSlice(githubPlaceholders(scrubbed(version, homes)), 60) : undefined;
  const cleanAgent = by ? safeSlice(githubPlaceholders(scrubbed(by, homes)), 120) : undefined;
  const fixed: Array<[string, string | undefined]> = [
    ["template", isBug ? "bug.yml" : "idea.yml"],
    ["title", cleanTitle],
    ...(isBug
      ? ([
          ["version", cleanVersion],
          ["system", githubSystemOption(meta?.system, opts?.wsl)],
          ["agent", cleanAgent],
        ] as Array<[string, string | undefined]>)
      : []),
  ];

  const narratives: Array<{ key: string; body: string; fenced?: boolean; footer?: string }> = isBug
    ? [
        { key: "asked", body: cleanRepro, fenced: true },
        { key: "came", body: cleanDetail, ...(refLine ? { footer: refLine } : {}) },
      ]
    : [
        { key: "want", body: cleanRepro, fenced: true },
        { key: "now", body: cleanDetail, ...(refLine ? { footer: refLine } : {}) },
      ];

  const formatField = (n: { body: string; fenced?: boolean; footer?: string }, cap: number | undefined): string => {
    const trimmed = cap === undefined || n.body.length <= cap ? n.body : cap > 0 ? `${safeSlice(n.body, cap)}\n… (truncated)` : "";
    const formatted = trimmed ? (n.fenced ? githubFenced(trimmed) : trimmed) : "";
    return [formatted, n.footer].filter(Boolean).join("\n\n");
  };

  const build = (cap: number | undefined, overrides?: { title?: string; agent?: string }): string => {
    const params = new URLSearchParams();
    for (const [k, v] of fixed) {
      const value = k === "title" && overrides?.title !== undefined ? overrides.title : k === "agent" && overrides?.agent !== undefined ? overrides.agent : v;
      if (value) params.set(k, value);
    }
    for (const n of narratives) {
      const value = formatField(n, cap);
      if (value) params.set(n.key, value);
    }
    return `${base}/issues/new?${params.toString()}`;
  };

  const full = build(undefined);
  if (full.length <= MAX_GITHUB_URL) return full;

  if (build(0).length <= MAX_GITHUB_URL) {
    let low = 0;
    let high = Math.max(...narratives.map((n) => n.body.length));
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (build(mid).length <= MAX_GITHUB_URL) low = mid;
      else high = mid - 1;
    }
    return build(low);
  }

  // Drop agent metadata first if multi-byte title/agent pushed fixed fields over the cap, then trim title while keeping template and reference.
  const withoutAgent = build(0, { agent: "" });
  if (withoutAgent.length <= MAX_GITHUB_URL) return withoutAgent;
  let low = 0;
  let high = cleanTitle.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (build(0, { agent: "", title: safeSlice(cleanTitle, mid) }).length <= MAX_GITHUB_URL) low = mid;
    else high = mid - 1;
  }
  return build(0, { agent: "", title: safeSlice(cleanTitle, low) });
}
