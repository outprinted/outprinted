import { perProcess } from "@platform/shared/process.ts";
import { json } from "@platform/shared/response.ts";

/**
 * `/api/quiet` handlers for automatic desktop updates (`update.ts`): pages
 * POST at most once a minute when the person interacts, an agent's tool
 * calls are input as they run (`asInput`), and the launcher GETs
 * `inputAgoMs` (null until there was any). Returns 404 outside the desktop
 * app.
 */
const last = perProcess("quiet-input", () => ({ at: undefined as number | undefined, running: 0 }));

/**
 * Run an agent's tool call as input, from its start to its end: an agent
 * working outside the app shows here in nothing else, and an update that
 * installed itself would restart the app under it.
 */
export async function asInput<T>(call: () => Promise<T>): Promise<T> {
  last.running++;
  try {
    return await call();
  } finally {
    last.running--;
    last.at = Date.now();
  }
}

export function quietRoutes(isDesktop: () => boolean) {
  return {
    GET: async () => {
      if (!isDesktop()) return json({ error: "no app updates here" }, 404);
      const at = last.running ? Date.now() : last.at;
      return json({ inputAgoMs: at === undefined ? null : Date.now() - at });
    },
    POST: async () => {
      if (!isDesktop()) return json({ error: "no app updates here" }, 404);
      last.at = Date.now();
      return new Response(null, { status: 204 });
    },
  };
}
