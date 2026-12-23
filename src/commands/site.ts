import { createHash } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { brand } from "../shared/built";
import { perProcess } from "@platform/shared/process.ts";
import { DOCS } from "../store/store";

/**
 * The site as this computer reaches it: where it is, the person's account
 * there, and its answers. The account is a session token the site hands
 * the app by the device flow (`startSignIn`): the person approves in their
 * own browser, signed in there with Google, GitHub or X, while the app asks
 * the site every few seconds whether they have. The token is kept in
 * `<DOCS>/site.db`, beside the documents and in none of them, so no
 * project, export or agent's workspace carries it, and goes as
 * `Authorization: Bearer` with what the person publishes (publish.ts,
 * kits.ts), a shared part's program and open (open.ts), and a kit's files
 * and install (kits.ts), which the site hands an account alone.
 * The same file keeps which document went to which page (publish.ts) and
 * the copy of the site's list of kits (kits.ts).
 */

/** Where the site is: the one APP_SITE names (the tests' stand-in), else the brand's domain's. */
export function siteOrigin(): string | undefined {
  const named = process.env.APP_SITE?.trim();
  if (named) return named.replace(/\/+$/, "");
  const { domain } = brand();
  return domain ? `https://${domain}` : undefined;
}

/** The site's name as a sentence says it: its host. */
export const hostOf = (site: string) => new URL(site).host;

/** What the site knows the app by in its device flow. */
const clientId = () => `${brand().id}-app`;

const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS account (site TEXT PRIMARY KEY, token TEXT NOT NULL, name TEXT NOT NULL, at INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS published (document TEXT PRIMARY KEY, id TEXT NOT NULL, site TEXT NOT NULL, version INTEGER NOT NULL, at INTEGER NOT NULL, chose TEXT NOT NULL, gone INTEGER)",
  "CREATE TABLE IF NOT EXISTS kits (site TEXT PRIMARY KEY, list TEXT NOT NULL, at INTEGER NOT NULL)",
  // What the person let the agent install by itself (kits.ts `trustOf`).
  "CREATE TABLE IF NOT EXISTS kit_trust (site TEXT NOT NULL, slug TEXT NOT NULL, version INTEGER, digest TEXT, ask INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL, PRIMARY KEY (site, slug))",
];

/** Opened per use and closed at once, as reports.db is, so Windows can remove the documents folder freely; readable by its owner alone, for the token in it. */
export function withSiteDb<T>(use: (d: DatabaseSync) => T): T {
  mkdirSync(DOCS, { recursive: true });
  const file = join(DOCS, "site.db");
  const d = new DatabaseSync(file, { timeout: 5000 });
  try {
    for (const table of SCHEMA) d.exec(table);
    if (process.platform !== "win32") chmodSync(file, 0o600);
    return use(d);
  } finally {
    d.close();
  }
}

interface Kept {
  site: string;
  token: string;
  name: string;
  at: number;
}

const keptAt = (site: string) => withSiteDb((d) => d.prepare("SELECT site, token, name, at FROM account WHERE site = ?").get(site) as Kept | undefined);
const forget = (site: string) => withSiteDb((d) => d.prepare("DELETE FROM account WHERE site = ?").run(site));

/** The site's answer to a request: its status, its JSON, and its error in words where it refused. */
export interface Answer {
  ok: boolean;
  status: number;
  said: Record<string, unknown>;
  error: string;
}

/** Why the site was not asked or did not answer: in words, and whether signing in is what it takes. */
export interface Unasked {
  refused: string;
  signIn?: true;
}

/**
 * A request to the site: `signed: true` requires the person's token (for
 * publishing, opening shared parts, and kit installs), returning a `signIn`
 * refusal when none is kept or the site answers 401 (forgetting the stale
 * token).
 */
export async function toSite(path: string, init: RequestInit & { signed?: boolean; site?: string } = {}): Promise<Answer | Unasked> {
  const { signed, site: at, ...rest } = init;
  const site = at ?? siteOrigin();
  if (!site) return { refused: "this app names no site" };
  const kept = signed ? keptAt(site) : undefined;
  if (signed && !kept) return { refused: `sign in to ${hostOf(site)} first`, signIn: true };
  const headers = new Headers(rest.headers);
  if (kept) headers.set("authorization", `Bearer ${kept.token}`);
  let answer: Response;
  try {
    answer = await fetch(`${site}${path}`, { ...rest, headers, signal: rest.signal ?? AbortSignal.timeout(30_000) });
  } catch {
    return { refused: `${hostOf(site)} could not be reached: check the connection, and try again` };
  }
  const said = (await answer.json().catch(() => ({}))) as Record<string, unknown>;
  if (kept && signed && answer.status === 401) {
    forget(site);
    return { refused: `your sign-in at ${hostOf(site)} has ended: sign in again`, signIn: true };
  }
  const error = typeof said.error === "string" && said.error ? said.error : typeof said.message === "string" && said.message ? said.message : `it answered ${answer.status}`;
  return { ok: answer.ok && said.ok !== false, status: answer.status, said, error: error.replace(/\.$/, "") };
}

/** A sign-in under way: where the person approves it, the code that page shows, and until when it holds. */
interface Signing {
  site: string;
  url: string;
  code: string;
  until: number;
  stop: AbortController;
}

const state = perProcess("site-signing", () => ({ signing: undefined as Signing | undefined, ended: undefined as { site: string; said: string } | undefined }));

/** The account on this computer at the site, and a sign-in under way or how the last one ended without one. */
export interface AccountNow {
  site: string | null;
  name: string | null;
  signing: { url: string; code: string } | null;
  ended: string | null;
}

export function accountNow(): AccountNow {
  const site = siteOrigin() ?? null;
  const kept = site ? keptAt(site) : undefined;
  const { signing, ended } = state;
  const live = signing && signing.site === site && Date.now() < signing.until ? signing : undefined;
  return { site, name: kept?.name ?? null, signing: live ? { url: live.url, code: live.code } : null, ended: !kept && !live && ended?.site === site ? ended.said : null };
}

/**
 * Start signing in: the site gives a code and the page where the person
 * approves it, which the app's page opens in their browser; the app then
 * asks the site at the pace it set until they approve, deny, or the code
 * runs out. A sign-in already under way is the same one again.
 */
export async function startSignIn(): Promise<{ url: string; code: string } | Unasked> {
  const site = siteOrigin();
  if (!site) return { refused: "this app names no site to sign in to" };
  const now = state.signing;
  if (now && now.site === site && Date.now() < now.until) return { url: now.url, code: now.code };
  const answer = await toSite("/api/auth/device/code", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_id: clientId() }) });
  if ("refused" in answer) return answer;
  if (!answer.ok) return { refused: `${hostOf(site)} did not start a sign-in: ${answer.error}` };
  const { device_code, user_code, verification_uri, verification_uri_complete, expires_in, interval } = answer.said;
  const url = typeof verification_uri_complete === "string" ? verification_uri_complete : verification_uri;
  // The page opened in the person's browser is the site's own, whatever its answer says.
  if (typeof device_code !== "string" || typeof user_code !== "string" || typeof url !== "string" || !sameSite(url, site)) return { refused: `${hostOf(site)} answered with no sign-in to approve` };
  now?.stop.abort();
  const signing: Signing = { site, url, code: user_code, until: Date.now() + (typeof expires_in === "number" ? expires_in : 600) * 1000, stop: new AbortController() };
  state.signing = signing;
  state.ended = undefined;
  void poll(signing, device_code, typeof interval === "number" ? interval : 5);
  return { url, code: user_code };
}

const sameSite = (url: string, site: string) => {
  try {
    return new URL(url).origin === new URL(site).origin;
  } catch {
    return false;
  }
};

/** Waits, or less where the sign-in is let go of meanwhile. */
const pause = (ms: number, signal: AbortSignal) =>
  new Promise<void>((done) => {
    const t = setTimeout(done, ms);
    t.unref?.();
    signal.addEventListener("abort", () => (clearTimeout(t), done()), { once: true });
  });

async function poll(s: Signing, deviceCode: string, interval: number) {
  let wait = Math.max(100, interval * 1000);
  const end = (said?: string) => {
    if (state.signing !== s) return;
    state.signing = undefined;
    if (said) state.ended = { site: s.site, said };
  };
  while (state.signing === s && Date.now() < s.until) {
    await pause(wait, s.stop.signal);
    if (state.signing !== s) return;
    const answer = await toSite("/api/auth/device/token", {
      site: s.site,
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: deviceCode, client_id: clientId() }),
    });
    // Not reached this time: asked again, until the code runs out.
    if ("refused" in answer) continue;
    const token = answer.said.access_token;
    if (answer.ok && typeof token === "string" && token) {
      if (state.signing !== s) return;
      const name = await nameOf(s.site, token);
      // Signed out, or signing in again, while the name was asked: this token is kept by no one, so its session ends.
      if (state.signing !== s) {
        void toSite("/api/auth/sign-out", { site: s.site, method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: "{}", signal: AbortSignal.timeout(10_000) });
        return;
      }
      withSiteDb((d) => d.prepare("INSERT OR REPLACE INTO account (site, token, name, at) VALUES (?, ?, ?, ?)").run(s.site, token, name, Date.now()));
      return end();
    }
    const word = String(answer.said.error ?? answer.said.code ?? "").toLowerCase();
    if (word === "authorization_pending") continue;
    if (word === "slow_down") {
      wait += 5000;
      continue;
    }
    return end(word === "access_denied" ? "You chose Deny on the site, so this computer is not signed in." : word === "expired_token" ? "The sign-in ran out of time. Start it again." : `${hostOf(s.site)} refused the sign-in: ${answer.error}.`);
  }
  end("The sign-in ran out of time. Start it again.");
}

/** The account's name as the site shows it, read with its new token. */
async function nameOf(site: string, token: string): Promise<string> {
  const answer = await toSite("/api/me", { site, headers: { authorization: `Bearer ${token}` } });
  const user = "refused" in answer || !answer.ok ? undefined : (answer.said.user as { name?: unknown } | undefined);
  return typeof user?.name === "string" && user.name.trim() ? user.name.trim() : "your account";
}

/** SHA-256 hex digest of a JSON-serializable value (used to bind staged site reads to subsequent opens/installs). */
export const jsonDigest = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** Per-process TTL cache of staged site reads, pruning expired entries on write. */
export function stagedReads<T extends { at: number }>(name: string, ttlMs = 60 * 60 * 1000) {
  const map = perProcess(name, () => new Map<string, T>());
  return {
    get(key: string): T | undefined {
      const entry = map.get(key);
      if (!entry) return undefined;
      if (Date.now() - entry.at > ttlMs) {
        map.delete(key);
        return undefined;
      }
      return entry;
    },
    set(key: string, value: T): void {
      const cutoff = Date.now() - ttlMs;
      for (const [k, v] of map) if (v.at < cutoff) map.delete(k);
      map.set(key, value);
    },
  };
}

/** Sign out: the token forgotten here at once, and the site told to end its session, where it can be reached. */
export async function signOut(): Promise<void> {
  const site = siteOrigin();
  state.signing?.stop.abort();
  state.signing = undefined;
  state.ended = undefined;
  if (!site) return;
  const kept = keptAt(site);
  if (!kept) return;
  forget(site);
  await toSite("/api/auth/sign-out", { site, method: "POST", headers: { authorization: `Bearer ${kept.token}`, "content-type": "application/json" }, body: "{}", signal: AbortSignal.timeout(10_000) });
}
