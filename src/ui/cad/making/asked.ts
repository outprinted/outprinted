import { getJson } from "@platform/ui/fetch.ts";
import type { MakingPlan } from "../../../cad/making/types";

/** How the build is made and put together (`GET …/making`): the one query Build it plays by and the Print tab lists its tools from. Under "print", as a plate sliced is read again with the rest of it (print/job.ts). */
export const makingPlan = (sessionId: string, build: string) => ({ queryKey: ["print", "making", sessionId, build], queryFn: () => getJson<{ plan: MakingPlan }>(`/api/session/${encodeURIComponent(sessionId)}/making`) });
