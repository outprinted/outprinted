import { json } from "@platform/shared/response.ts";
import { ready, type Session } from "../../document/session";
import { partsOf } from "../build123d/parts";
import { madeOf, momentsOf, posesOf } from "../build123d/poses";
import type { Studies } from "./types";

/** `GET /api/session/:id/studies`: what each study of the build on screen found (study/types.ts), worked out as it was built. */
export const STUDIES_ROUTE = {
  GET: async ({ open }: { open(): Promise<Session> }) => {
    const { shown } = await ready(await open());
    const made = shown ? madeOf(shown) : undefined;
    const studies = made?.studies ?? [];
    const stands = ((shown && posesOf(shown)?.motions) ?? []).filter((m) => studies.some((s) => s.motions?.[m.name]));
    const motions = stands.map(({ positions, ...range }) => ({ ...range, moments: momentsOf(made!.pieces.length, { ...range, positions }) }));
    return json({ build: shown?.report.build ?? null, studies, parts: partsOf(made), motions } satisfies Studies);
  },
};
