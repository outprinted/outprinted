import { z } from "zod";
import { json } from "@platform/shared/response.ts";
import { ready, type Session } from "../../document/session";
import { simInit, solveLoadSimulation } from "./worker";

/**
 * Per-document structural simulation HTTP route (`/api/session/$id/sim`):
 * GET returns declared load scenarios and material/print defaults; POST runs
 * the warm quadratic-tet FEA solver and returns metrics + binary vertex fields.
 */

type Call = { request: Request; params: { id: string } & Record<string, string>; open(): Promise<Session> };

const VEC3 = z.tuple([z.number().finite(), z.number().finite(), z.number().finite()]);
const REGION = z.object({
  kind: z.enum(["face", "point", "contact"]),
  center: VEC3,
  normal: VEC3.optional(),
  area: z.number().finite().optional(),
  bbox: z.tuple([z.number(), z.number(), z.number(), z.number(), z.number(), z.number()]).optional(),
});

const CLAMP = z.object({
  id: z.string().min(1).max(64),
  label: z.string().max(80),
  faceIds: z.array(z.string().min(1)).max(64).optional(),
  regions: z.array(REGION).max(64).optional(),
  point: VEC3.optional(),
  normal: VEC3.optional(),
  radius: z.number().positive().max(200).optional(),
});

const FORCE = CLAMP.extend({
  vector: VEC3,
});

const SOLVE_BODY = z.object({
  body: z.number().int().min(0).default(0),
  clamps: z.array(CLAMP).min(1).max(24),
  forces: z.array(FORCE).min(1).max(16),
  material: z.string().min(1).max(40).default("PLA"),
  printSettings: z
    .object({
      mode: z.enum(["solid", "printed"]).default("solid"),
      walls: z.number().int().min(1).max(20).optional(),
      lineWidth: z.number().min(0.2).max(1.2).optional(),
      infill: z.number().min(0).max(100).optional(),
      sustained: z.boolean().optional(),
      layerNormal: VEC3.optional(),
    })
    .default({ mode: "solid" }),
  limits: z
    .object({
      maxDeflectionMm: z.number().positive().max(1000).optional(),
      requiredSafetyFactor: z.number().positive().max(50).optional(),
    })
    .optional(),
  quality: z.enum(["fast", "standard", "fine"]).optional(),
  includeFields: z.boolean().optional(),
});

export const SIM_ROUTE = {
  GET: async ({ open }: Call) => {
    const s = await ready(await open());
    return json(await simInit(s));
  },
  POST: async ({ request, open }: Call) => {
    const parsed = SOLVE_BODY.safeParse(await request.json().catch(() => null));
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return json({ ok: false, error: `invalid simulation request${issue ? `: ${issue.path.join(".")} ${issue.message}` : ""}` }, 400);
    }
    const s = await ready(await open());
    try {
      const result = await solveLoadSimulation(s, parsed.data);
      return json({ ok: true, result });
    } catch (e) {
      return json({ ok: false, error: e instanceof Error ? e.message : String(e) }, 400);
    }
  },
};
