import { describe, expect, it } from "vitest";
import { cannotRender } from "../../engine/build/runner";
import { installed } from "../../testing/restart";
import { HANDLERS } from "./health";

await installed();

/**
 * The desktop app waits for /api/health's 200 before it opens a server, and
 * starts one that never answers it again every ten minutes: a probe that
 * cannot build keeps every install on its loading page. The leading "-"
 * keeps this file from being taken for a route.
 */
const { GET } = HANDLERS;

describe.skipIf(cannotRender())("/api/health", () => {
  it("answers 200 where the engine builds its probe", { timeout: 120_000 }, async () => {
    const r = await GET();
    expect([r.status, ((await r.json()) as { ok: boolean }).ok]).toEqual([200, true]);
  });
});
