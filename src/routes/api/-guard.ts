/** A method a route answers. */
export type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
import { DOCUMENT_ID, getSession, inUse, NoSuchDocument, type Session } from "../../document/session";
import { JobFailed } from "../../engine/build/jobs";
import { json } from "@platform/shared/response.ts";

/**
 * Route wrappers under /api (the leading "-" keeps this file from being taken
 * for a route):
 *
 * - `handled`: routes not under a document id.
 * - `onDocument`: routes under `/api/session/$id/...` — provides `open()`,
 *   keeping opened sessions in use until the response settles.
 *
 * Translates `NoSuchDocument` to uniform 404 `NO_DOCUMENT` and `JobFailed` to
 * its status (422/503) and error JSON.
 */

type Answer = Response | Promise<Response>;

/** What a route is called with, by the server and by the tests: the request, and the path's parameters by name. */
export interface Call<P = Record<string, string>> {
  request: Request;
  params: P;
}

/** The parameters of a route under a document's id. */
type OfDocument = { id: string } & Record<string, string>;

export const NO_DOCUMENT = () => json({ ok: false, error: "no such document" }, 404);

async function answered(work: () => Answer): Promise<Response> {
  try {
    return await work();
  } catch (e) {
    if (e instanceof NoSuchDocument) return NO_DOCUMENT();
    if (e instanceof JobFailed) return json({ ok: false, error: e.message }, e.status);
    throw e;
  }
}

export type Wrapped<H, P = Record<string, string>> = { [M in keyof H]: (call: Call<P>) => Promise<Response> };

/** A route's handlers by method, each called with `C`. */
export type Handlers<C> = Partial<Record<Method, (call: C) => Answer>>;

/** Wrap route handlers with uniform `NoSuchDocument` / `JobFailed` handling. */
export function handled<H extends Handlers<Call>>(handlers: H): Wrapped<H> {
  return Object.fromEntries(Object.entries(handlers).map(([method, handler]) => [method, ({ request, params }: Call) => answered(() => handler!({ request, params }))])) as Wrapped<H>;
}

/** What a route under a document's id is called with. */
export interface OnDocument extends Call<OfDocument> {
  /** Opens the document by the route's id and holds it in use until the response settles. */
  open(): Promise<Session>;
}

/**
 * Handlers for a route under a document's id: keeps every session opened by
 * `open()` in memory until the handler finishes so concurrent eviction cannot
 * drop it mid-request.
 */
export function onDocument<H extends Handlers<OnDocument>>(handlers: H): Wrapped<H, OfDocument> {
  return Object.fromEntries(
    Object.entries(handlers).map(([method, handler]) => [
      method,
      ({ request, params }: Call<OfDocument>) =>
        answered(async () => {
          if (!DOCUMENT_ID.test(params.id)) return NO_DOCUMENT();
          const done: Array<() => void> = [];
          const open = async () => {
            const s = await getSession(params.id);
            void inUse(s, () => new Promise<void>((release) => done.push(release)));
            return s;
          };
          try {
            return await handler!({ request, params, open });
          } finally {
            for (const release of done) release();
          }
        }),
    ]),
  ) as Wrapped<H, OfDocument>;
}
