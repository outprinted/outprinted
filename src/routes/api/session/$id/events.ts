import { listen } from "../../../../document/listen";
import { DOCUMENT_ID, eventOf, getSession, inUse, NoSuchDocument } from "../../../../document/session";
import { JobFailed } from "../../../../engine/build/jobs";
import { json } from "@platform/shared/response.ts";
import { NO_DOCUMENT } from "../../-guard";

/**
 * The page's SSE stream on a document: one event per write of the document (a
 * version, a kept failed build, a title, a draft, a turn record), the turns on
 * the person's other documents, and periodic `ping` heartbeats (document/listen.ts).
 * The first event is the document as it stands, sent immediately on open, so a
 * page that reconnects reads whatever changed meanwhile.
 */

const encoder = new TextEncoder();

export const HANDLERS = {
  GET: async ({ params, request }: { params: { id: string }; request: Request }): Promise<Response> => {
    const opened = await openEvents(params.id);
    if (opened instanceof Response) return opened;
    let teardown: (() => void) | undefined;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        let closed = false;
        const done = () => {
          if (closed) return;
          closed = true;
          request.signal.removeEventListener("abort", done);
          teardown?.();
          try {
            controller.close();
          } catch {
            // Already closed.
          }
        };
        const emit = (chunk: string) => {
          if (closed) return;
          try {
            controller.enqueue(encoder.encode(chunk));
          } catch {
            done();
          }
        };
        const handle = listen(opened.id, opened.first, {
          send: (line) => emit(`data: ${line}\n\n`),
          ping: () => emit("event: ping\ndata:\n\n"),
          close: done,
        });
        teardown = handle.close;
        if (request.signal.aborted) done();
        else request.signal.addEventListener("abort", done, { once: true });
      },
      cancel() {
        teardown?.();
      },
    });
    return new Response(stream, {
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
      },
    });
  },
};

/** Opens document `id` for an event stream, returning its initial event payload or an error response. */
async function openEvents(id: string): Promise<{ id: string; first: string } | Response> {
  if (!DOCUMENT_ID.test(id)) return NO_DOCUMENT();
  try {
    const s = await getSession(id);
    const first = await inUse(s, () => Promise.resolve(eventOf(s)));
    return { id, first };
  } catch (e) {
    if (e instanceof NoSuchDocument) return NO_DOCUMENT();
    if (e instanceof JobFailed) return json({ ok: false, error: e.message }, e.status);
    throw e;
  }
}
