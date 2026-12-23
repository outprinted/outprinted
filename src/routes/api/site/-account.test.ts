import { afterAll, describe, expect, it, vi } from "vitest";
import { standInSite } from "../../../commands/site.testing";
import { HANDLERS } from "./account";

/**
 * The account route, as Settings and the dialogs that publish ask it: who
 * is signed in, a sign-in started and approved on the site, and signing
 * out. The leading "-" keeps this file from being taken for a route.
 */
const call = async (method: "GET" | "POST" | "DELETE") => (await HANDLERS[method]({ params: {}, request: new Request("http://127.0.0.1:47123/api/site/account", { method }) })).json();

const site = await standInSite({ name: "Grace" });
afterAll(() => site.close());

describe("the account route", () => {
  it("starts a sign-in, says who once the site approves it, and signs out", async () => {
    vi.stubEnv("APP_SITE", site.origin);
    expect(await call("GET")).toEqual({ ok: true, site: site.origin, name: null, signing: null, ended: null });
    const started = await call("POST");
    expect(started).toMatchObject({ ok: true, url: expect.stringMatching(new RegExp(`^${site.origin}/device\\?user_code=`)), code: site.devices.at(-1)!.user });
    expect((await call("GET")).signing).toEqual({ url: started.url, code: started.code });
    site.approve();
    await vi.waitFor(async () => expect((await call("GET")).name).toBe("Grace"), { timeout: 5000 });
    expect(await call("DELETE")).toEqual({ ok: true, site: site.origin, name: null, signing: null, ended: null });
  });

  it("says why it could not start", async () => {
    vi.stubEnv("APP_SITE", "http://127.0.0.1:9");
    expect(await call("POST")).toEqual({ ok: false, error: "Not signed in: 127.0.0.1:9 could not be reached: check the connection, and try again." });
  });
});
