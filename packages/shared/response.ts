/**
 * How an answer that can never change is sent: kept by the browser for
 * good, and by no one else (e.g. a content-addressed asset).
 */
export const KEPT_FOR_GOOD = "private, max-age=31536000, immutable";

/**
 * A JSON response, as the server answers one: `no-store`, because every
 * answer here is about live state. `headers` adds to those two, such as a
 * 429's `retry-after`.
 */
export const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...headers } });
