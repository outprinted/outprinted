import { sendJson } from "@platform/ui/fetch.ts";
import type { Limit } from "../../shared/types";

/** One document edit, as /api/session/$id/document takes them: the build's report, which names the build where a render made one (`build`) and, where the program's own `assert` refused the values set, why (`limit`), or why it was refused, or that a newer value of its parameter replaced it (`superseded`). */
export async function post(sessionId: string, body: unknown): Promise<{ ok: boolean; error?: string; at?: number; rev?: number; build?: string; limit?: Limit; superseded?: boolean; retryAfter?: number }> {
  const res = await sendJson(`/api/session/${sessionId}/document`, body);
  // Too much of the person's rendering in flight at once (shared/limits.ts): nothing was done, and it may go again after the wait the server names.
  if (res.status === 429) return { ...(await res.json()), ok: false, retryAfter: Number(res.headers.get("retry-after")) || 5 };
  return res.json();
}
