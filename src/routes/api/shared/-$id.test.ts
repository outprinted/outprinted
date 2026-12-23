import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { fromOutside } from "../../../account/account";
import { block, py } from "../../../cad/build123d/programs.testing";
import { accountNow, signOut, startSignIn } from "../../../commands/site";
import { standInSite } from "../../../commands/site.testing";
import { documentExists } from "../../../document/session";
import { cannotRender } from "../../../engine/build/runner";
import { installed } from "../../../testing/restart";
import { HANDLERS } from "./$id";

await installed();

/**
 * A shared part through its route, as the Open dialog asks it: a read that
 * opens nothing, which the site's "Open in outprinted" link brings up, and
 * the open a POST of the app's own page alone makes. The leading "-" keeps
 * this file from being taken for a route.
 */
type Handler = (ctx: { params: { id: string }; request: Request }) => Promise<Response>;
const { GET, POST } = HANDLERS;
const call = async (handler: Handler, id: string, method = "GET", body?: unknown) => {
  const r = await handler({ params: { id }, request: new Request(`http://127.0.0.1:47123/api/shared/${id}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }) });
  return [r.status, await r.json()] as const;
};

const site = await standInSite();
afterAll(() => site.close());
beforeEach(() => vi.stubEnv("APP_SITE", site.origin));
site.seedPart({ id: "Rt3wQx9mZb", name: "Route block", author: "Grace", program: { format: 1, files: [{ path: "main.py", text: py(`show(${block(8)})`) }, { path: "assets/a.bin", base64: "AAEC" }] } });

describe.skipIf(!!cannotRender())("the shared part route", () => {
  it("asks to sign in first, reads the part with its files and what its code reaches, opens it only on a POST after, and refuses a page of another site", async () => {
    await signOut();
    expect(await call(GET, "Rt3wQx9mZb")).toEqual([401, { ok: false, error: `It could not be read: sign in to ${new URL(site.origin).host} first.`, signIn: true }]);
    const started = await startSignIn();
    if ("refused" in started) throw new Error(started.refused);
    site.approve();
    await vi.waitFor(() => expect(accountNow().name).toBe("Ada"), { timeout: 5000 });

    const [status, read] = await call(GET, "Rt3wQx9mZb");
    expect(status).toBe(200);
    expect(read).toMatchObject({ ok: true, id: "Rt3wQx9mZb", author: "Grace", part: { name: "Route block" }, reaches: { draws: ["build123d", "ocp_vscode"] }, program: { files: [{ path: "main.py" }, { path: "assets/a.bin", size: 3 }] } });
    expect(site.parts.get("Rt3wQx9mZb")!.opened).toBe(0);

    const opening = new Request("http://127.0.0.1:47123/api/shared/Rt3wQx9mZb", { method: "POST", headers: { host: "127.0.0.1:47123", origin: site.origin, "sec-fetch-site": "cross-site" } });
    expect(fromOutside(opening)?.status).toBe(403);
    // The site's link is a page of the app, which a navigation from another site reaches.
    expect(fromOutside(new Request("http://127.0.0.1:47123/?open=Rt3wQx9mZb", { headers: { host: "127.0.0.1:47123", "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate" } }))).toBeUndefined();

    expect((await call(POST, "Rt3wQx9mZb", "POST"))[0]).toBe(400);
    const [made, opened] = await call(POST, "Rt3wQx9mZb", "POST", { digest: read.digest });
    expect(made).toBe(200);
    expect(await documentExists(opened.id)).toBe(true);
    expect(await call(GET, "nothing")).toEqual([502, { ok: false, error: `It could not be read: that is not a link to a part on ${new URL(site.origin).host}.` }]);
  });
});
