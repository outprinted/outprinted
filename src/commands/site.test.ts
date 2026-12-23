import { readdirSync } from "node:fs";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DOCS } from "../store/store";
import { accountNow, signOut, startSignIn, toSite } from "./site";
import { standInSite } from "./site.testing";

const site = await standInSite();
afterAll(() => site.close());
beforeEach(async () => {
  vi.stubEnv("APP_SITE", site.origin);
  await signOut();
});

/** Signed in by the device flow, the person approving at once on the stand-in's page. */
async function signIn() {
  const started = await startSignIn();
  if ("refused" in started) throw new Error(started.refused);
  site.approve(started.code);
  await vi.waitFor(() => expect(accountNow().name).toBe("Ada"), { timeout: 5000 });
  return started;
}

describe("signing in to the site", () => {
  it("opens the site's own page to approve at, and keeps the token beside the documents once the person allows it", async () => {
    const started = await startSignIn();
    expect(started).toEqual({ url: `${site.origin}/device?user_code=${site.devices.at(-1)!.user}`, code: site.devices.at(-1)!.user });
    expect(accountNow()).toMatchObject({ site: site.origin, name: null, signing: started });
    // Asked again while it is under way, it is the same sign-in.
    expect(await startSignIn()).toEqual(started);
    site.approve();
    await vi.waitFor(() => expect(accountNow()).toEqual({ site: site.origin, name: "Ada", signing: null, ended: null }), { timeout: 5000 });
    expect(accountNow().name).toBe("Ada");
    expect(readdirSync(DOCS)).toContain("site.db");
  });

  it("says so when the person denies it, and starts afresh after", async () => {
    await startSignIn();
    site.deny();
    await vi.waitFor(() => expect(accountNow().ended).toBe("You chose Deny on the site, so this computer is not signed in."), { timeout: 5000 });
    expect(accountNow().name).toBeNull();
    await signIn();
    expect(accountNow().ended).toBeNull();
  });

  it("sends the token only where asked, and forgets it when the site no longer takes it", async () => {
    expect(await toSite("/api/me", { signed: true })).toEqual({ refused: `sign in to ${new URL(site.origin).host} first`, signIn: true });
    await signIn();
    const me = await toSite("/api/me", { signed: true });
    expect(me).toMatchObject({ ok: true, said: { user: { name: "Ada" } } });
    expect(await toSite("/api/me")).toMatchObject({ ok: false, status: 401 });
    site.tokens.clear();
    expect(await toSite("/api/me", { signed: true })).toEqual({ refused: `your sign-in at ${new URL(site.origin).host} has ended: sign in again`, signIn: true });
    expect(accountNow().name).toBeNull();
  });

  it("signs out here, and ends the session on the site", async () => {
    await signIn();
    expect(site.tokens.size).toBe(1);
    await signOut();
    expect(accountNow().name).toBeNull();
    expect(site.tokens.size).toBe(0);
    expect(site.asked).toContain("POST /api/auth/sign-out");
  });

  it("says where the site cannot be reached", async () => {
    vi.stubEnv("APP_SITE", "http://127.0.0.1:9");
    expect(await startSignIn()).toEqual({ refused: "127.0.0.1:9 could not be reached: check the connection, and try again" });
  });
});
