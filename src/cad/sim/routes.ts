import { z } from "zod";
import { json } from "@platform/shared/response.ts";
import { ready, type Session } from "../../document/session";
import { FeaWorkerError, installDesktopFeaLayer, simInit, solveLoadSimulation } from "./worker";

/**
 * Per-document structural FEA HTTP route (`/api/session/$id/sim`): GET returns
 * FEA runtime availability, declared load scenarios, and material defaults;
 * POST validates inputs and runs the isolated Netgen/NGSolve P2 FEA worker.
 */

type Call = { request: Request; params: { id: string } & Record<string, string>; open(): Promise<Session> };

const VEC3 = z.tuple([z.number().finite(), z.number().finite(), z.number().finite()]);
const NONZERO_VEC3 = VEC3.refine((v) => Math.hypot(v[0], v[1], v[2]) > 1e-9, {
  message: "force vector must have non-zero magnitude",
});

const BBOX6 = z.tuple([
  z.number().finite(),
  z.number().finite(),
  z.number().finite(),
  z.number().finite(),
  z.number().finite(),
  z.number().finite(),
]);

const REGION = z.object({
  kind: z.enum(["face", "point", "contact"]),
  center: VEC3,
  normal: VEC3.optional(),
  area: z.number().finite().positive().optional(),
  bbox: BBOX6.optional(),
  boxes: z.array(BBOX6).max(16).optional(),
  cylinders: z
    .array(
      z.object({
        center: VEC3,
        axis: z.union([z.literal(0), z.literal(1), z.literal(2)]),
        radius: z.number().finite().positive(),
        min: z.number().finite(),
        max: z.number().finite(),
      }),
    )
    .max(16)
    .optional(),
});

const CLAMP = z.object({
  id: z.string().min(1).max(64),
  label: z.string().max(80),
  faceIds: z.array(z.string().min(1).max(128)).max(64).optional(),
  regions: z.array(REGION).max(64).optional(),
  point: VEC3.optional(),
  normal: VEC3.optional(),
  radius: z.number().finite().positive().max(200).optional(),
});

const FORCE = CLAMP.extend({
  vector: NONZERO_VEC3,
});

const SOLVE_BODY = z.object({
  body: z.number().int().min(0).default(0),
  clamps: z.array(CLAMP).min(1).max(24),
  forces: z.array(FORCE).min(1).max(16),
  material: z.string().min(1).max(40).default("PLA"),
  printSettings: z
    .object({
      mode: z.literal("solid").default("solid"),
      sustained: z.boolean().optional(),
      layerNormal: VEC3.optional(),
    })
    .default({ mode: "solid" }),
  limits: z
    .object({
      maxDeflectionMm: z.number().finite().positive().max(1000).optional(),
      requiredSafetyFactor: z.number().finite().positive().max(1000).optional(),
    })
    .optional(),
  quality: z.enum(["fast", "standard", "fine"]).optional(),
  includeFields: z.boolean().optional(),
  checkRefinement: z.boolean().optional(),
});

export const SIM_ROUTE = {
  GET: async ({ open }: Call) => {
    const s = await ready(await open());
    return json(await simInit(s));
  },
  POST: async ({ request, open }: Call) => {
    const rawBody = await request.json().catch(() => null);
    if (rawBody && typeof rawBody === "object" && (rawBody as { action?: unknown }).action === "install_fea") {
      try {
        return json({ ok: true, ...(await installDesktopFeaLayer()) });
      } catch (e) {
        if (e instanceof FeaWorkerError) {
          return json({ ok: false, error: e.message, ...(e.code ? { code: e.code } : {}) }, e.status);
        }
        return json({ ok: false, error: e instanceof Error ? e.message : String(e) }, 500);
      }
    }
    const parsed = SOLVE_BODY.safeParse(rawBody);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return json(
        { ok: false, error: `invalid simulation request${issue ? `: ${issue.path.join(".")} ${issue.message}` : ""}` },
        400,
      );
    }
    const s = await ready(await open());
    const clientKey = request.headers.get("x-sim-client")?.trim() || undefined;
    try {
      const result = await solveLoadSimulation(s, parsed.data, { signal: request.signal, sessionKey: clientKey });
      return json({ ok: true, result });
    } catch (e) {
      if (e instanceof FeaWorkerError) {
        return json({ ok: false, error: e.message, ...(e.code ? { code: e.code } : {}) }, e.status);
      }
      return json({ ok: false, error: e instanceof Error ? e.message : String(e) }, 400);
    }
  },
};
