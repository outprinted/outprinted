import { writeFileSync } from "node:fs";

import { takeListing } from "@platform/command/listing.ts";
import { events, headersOf, objectOf } from "@platform/command/wire.ts";

import { handleMcpRequest } from "../../../src/mcp/http.ts";
import { desktopVersion } from "../runtime/pins.ts";

/**
 * Writes what this checkout's MCP server says of itself to the file named,
 * for the command to answer with before the app has run on a computer: the
 * server's own code asked, as the app's route asks it. Run by build.ts.
 */
const [out] = process.argv.slice(2);
if (!out) throw new Error("the file to write goes first");

const origin = "http://127.0.0.1";

const listing = await takeListing(
  async (request, session) => {
    const answer = await handleMcpRequest(new Request(`${origin}/api/mcp`, { method: "POST", headers: headersOf(request, session, undefined), body: JSON.stringify(request) }));
    const text = await answer.text();
    let result: unknown;
    const take = (message: string) => void (result = objectOf(message)?.result ?? result);
    if (answer.headers.get("content-type")?.startsWith("text/event-stream")) events(take)(text);
    else take(text);
    if (typeof result !== "object" || result === null) throw new Error(`${request.method} was answered ${answer.status}: ${text.slice(0, 500)}`);
    return result;
  },
  { version: desktopVersion(), origin },
);
writeFileSync(out, JSON.stringify(listing));
// The server's stores and timers are left as they are: nothing was made in them.
process.exit(0);
