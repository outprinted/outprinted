/**
 * A page's plain requests of its server: JSON sent (`sendJson`) and its
 * answer read (`answered`, `readResult`), and a JSON answer asked for
 * (`getJson`). They load nothing with them.
 */

/** `body` sent to `url` as JSON: a POST unless `method` says otherwise, `keepalive` where it must land as the page is left, and called off by `signal`. */
export function sendJson(url: string, body: unknown, { method = "POST", keepalive, signal }: { method?: "POST" | "PUT" | "PATCH"; keepalive?: boolean; signal?: AbortSignal } = {}): Promise<Response> {
  return fetch(url, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body), ...(keepalive ? { keepalive } : {}), ...(signal ? { signal } : {}) });
}

/** A request's JSON answer, whatever its status; `unreached` where the server did not answer or what it said is no JSON. */
export function answered<T>(request: Promise<Response>, unreached: T): Promise<T> {
  return request.then((res) => res.json() as Promise<T>).catch(() => unreached);
}

/** A JSON endpoint's answer; a failed status is an error, so a query keeps what it had. */
export async function getJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  if (!res.ok) throw new Error(`${url} answered ${res.status}`);
  return res.json() as Promise<T>;
}

/** Reads a JSON response safely, falling back to an HTTP status message when the body is not JSON. */
export async function readResult(res: Response): Promise<{ ok?: boolean; error?: string }> {
  const body = await res.text();
  try {
    const parsed = JSON.parse(body) as { ok?: boolean; error?: string };
    return res.ok ? parsed : { ok: false, error: parsed.error ?? `Request failed (HTTP ${res.status})` };
  } catch {
    return res.ok ? { ok: true } : { ok: false, error: body.trim() || `Request failed (HTTP ${res.status})` };
  }
}
