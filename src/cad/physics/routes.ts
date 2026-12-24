import { z } from "zod";
import { json } from "@platform/shared/response.ts";
import { ready, type Session } from "../../document/session";
import { compilePhysicsScene } from "./compile";
import { checkInitialPenetrations, runHeadlessTrials } from "./nodeRunner";

/**
 * Per-document MuJoCo physics HTTP route (`/api/session/$id/physics`):
 * GET compiles the active build's physics scene (lazy cached CoACD + MJCF +
 * frame-0 penetration audit); POST runs a headless trial or applies measured
 * mass overrides.
 */

type Call = { request: Request; params: { id: string } & Record<string, string>; open(): Promise<Session> };

const POST_BODY = z.object({
  massOverrides: z.record(z.string(), z.number().positive().max(100_000)).optional(),
  trialId: z.string().min(1).max(64).optional(),
  runAllTrials: z.boolean().optional(),
});

export const PHYSICS_ROUTE = {
  GET: async ({ open }: Call) => {
    try {
      const s = await ready(await open());
      const scene = await compilePhysicsScene(s);
      const { initialPenetrations, posePenetrations } = await checkInitialPenetrations(scene);
      return json({ ok: true, scene, initialPenetrations, posePenetrations });
    } catch (e) {
      return json({ ok: false, error: e instanceof Error ? e.message : String(e) }, 400);
    }
  },
  POST: async ({ request, open }: Call) => {
    const parsed = POST_BODY.safeParse(await request.json().catch(() => ({})));
    if (!parsed.success) {
      return json({ ok: false, error: "invalid physics request" }, 400);
    }
    try {
      const s = await ready(await open());
      const scene = await compilePhysicsScene(s, { massOverrides: parsed.data.massOverrides });
      const { initialPenetrations, posePenetrations } = await checkInitialPenetrations(scene);
      let reports = undefined;
      if (parsed.data.runAllTrials || parsed.data.trialId) {
        let subset: typeof scene.trials | undefined;
        if (parsed.data.trialId) {
          subset = scene.trials.filter((t) => t.id === parsed.data.trialId);
          if (subset.length === 0) {
            return json({ ok: false, error: `Unknown trialId "${parsed.data.trialId}"` }, 404);
          }
        }
        reports = await runHeadlessTrials(scene, subset);
      }
      return json({ ok: true, scene, initialPenetrations, posePenetrations, ...(reports ? { reports } : {}) });
    } catch (e) {
      return json({ ok: false, error: e instanceof Error ? e.message : String(e) }, 400);
    }
  },
};
