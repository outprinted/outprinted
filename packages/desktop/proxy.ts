import * as NodeHttp from "node:http";

/**
 * A request handed on to a server and its answer back as it comes: the
 * front's to whichever server runs now (front.ts), and an app's door's to
 * the app's address (app.ts `Door`). The page gone ends the request onward,
 * so a server's long answer is not made for no one.
 */

/**
 * `headers` but for those of the one connection they came over: it is not the one they go on over, which one side may
 * keep where the other ends its own.
 */
function handed(headers: NodeHttp.OutgoingHttpHeaders): NodeHttp.OutgoingHttpHeaders {
  const { connection: _, "keep-alive": _timeout, "proxy-connection": _proxied, ...rest } = headers;
  return rest;
}

/**
 * `request` sent to `to`, its answer piped back once `head` has written the response's head from it and its headers;
 * where the server cannot be reached, or ends before it answers, `failed` answers in its place, told whether the request
 * may have reached it, or, a head already gone back, the response is cut.
 */
export function handOn(
  request: NodeHttp.IncomingMessage,
  response: NodeHttp.ServerResponse,
  to: NodeHttp.RequestOptions & { readonly headers: NodeHttp.OutgoingHttpHeaders },
  head: (status: number, headers: NodeHttp.OutgoingHttpHeaders) => void,
  failed: (reached: boolean) => void,
): NodeHttp.ClientRequest {
  const onward = NodeHttp.request({ ...to, headers: handed(to.headers) }, (answer) => {
    head(answer.statusCode ?? 502, handed(answer.headers));
    answer.pipe(response);
  });
  onward.on("error", (error: NodeJS.ErrnoException) => (response.headersSent ? response.destroy() : failed(error.code !== "ECONNREFUSED")));
  response.on("close", () => {
    if (!response.writableFinished) onward.destroy();
  });
  request.pipe(onward);
  return onward;
}
