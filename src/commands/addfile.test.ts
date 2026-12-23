import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, describe, expect, it, vi } from "vitest";

// A project of eight megabytes, a new one being over four already, so a file too large for one is still a small file.
vi.hoisted(() => {
  process.env.APP_MAX_PROJECT_MB = "8";
});

const { getSession } = await import("../document/session");
const { standing } = await import("./draft");
const outside = await import("@platform/shared/outside.ts");
const realGuardedFetch = outside.guardedFetch;

const server = createServer((req, res) => {
  const megabyte = Buffer.alloc(1024 * 1024, 120);
  switch (req.url) {
    case "/note.txt":
      return void res.writeHead(200, { "content-type": "text/plain" }).end("a note");
    case "/moved":
      return void res.writeHead(302, { location: "/note.txt" }).end();
    // Printables' file, as a plain fetch of it is answered: its bot check's challenge; a large one without cf-mitigated; a plain refusal; and a 404 whose body never finishes.
    case "/walled":
      return void res.writeHead(403, { "content-type": "text/html", "cf-mitigated": "challenge" }).end("<!DOCTYPE html><html><head><title>Just a moment...</title></head></html>");
    case "/walled-big":
      return void res.writeHead(403, { "content-type": "text/html" }).end(`<!DOCTYPE html><html><head><title>Just a moment...</title></head><body>${"x".repeat(300 * 1024)}</body></html>`);
    case "/forbidden":
      return void res.writeHead(403, { "content-type": "text/html" }).end("<h1>Forbidden</h1>");
    case "/missing-slow":
      res.writeHead(404, { "content-type": "text/plain" });
      res.write("not found");
      return;
    // Nine megabytes, said in advance; and an answer that never ends, its size never said, a megabyte each tenth of a second.
    case "/declared":
      return void res.writeHead(200, { "content-length": String(9 * megabyte.length) }).end(Buffer.concat(Array.from({ length: 9 }, () => megabyte)));
    case "/endless": {
      res.writeHead(200);
      const each = setInterval(() => res.write(megabyte), 100);
      return void res.on("close", () => clearInterval(each));
    }
    default:
      return void res.writeHead(404).end();
  }
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = (server.address() as AddressInfo).port;
const at = `http://fixture.test:${port}`;
// Route a synthetic public hostname to the loopback test server without weakening guardedFetch's loopback block.
const routed = vi.spyOn(outside, "guardedFetch").mockImplementation((input, init) =>
  realGuardedFetch(input, init, {
    lookup: async (host) => (host === "fixture.test" ? [{ address: "93.184.216.34" }] : []),
    fetch: (url, opts) => fetch(String(url).replace(`://fixture.test:${port}`, `://127.0.0.1:${port}`), opts),
  }),
);
afterAll(() => {
  routed.mockRestore();
  server.closeAllConnections();
  server.close();
});

const BROUGHT = /^assets\/brought\.bin: 1 kB from .*, in the project/;

/** add_file as a client of the MCP server calls it, over a connection of its own with a document open, onto each path in turn: what the last call said, what each did, and the files then. */
async function overMcp(from: string, paths = ["assets/brought.bin"]) {
  const { Client, InMemoryTransport } = await import("@modelcontextprotocol/client");
  const { createMcpServer } = await import("../mcp/server");
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createMcpServer({ appUrl: "https://app.test" }).connect(a);
  const client = new Client({ name: "check", version: "0" });
  await client.connect(b);
  const said = async (name: string, args: Record<string, unknown>) => ((await client.callTool({ name, arguments: args })) as { content: Array<{ text?: string }> }).content.map((c) => c.text ?? "").join("\n");
  const id = (JSON.parse(await said("open_document", {})) as { document: string }).document;
  const texts: string[] = [];
  for (const path of paths) texts.push(await said("add_file", { path, from, document: id }));
  const files = [...(await standing(await getSession(id))).files.keys()];
  await client.close();
  return { text: texts.at(-1), texts, files };
}

describe("add_file for an MCP client", () => {
  it("brings a file from its address into the project", async () => {
    expect(await overMcp(`${at}/note.txt`)).toMatchObject({ text: expect.stringMatching(BROUGHT), files: expect.arrayContaining(["assets/brought.bin"]) });
  });

  it("brings a file from where its address redirects to", async () => {
    expect(await overMcp(`${at}/moved`)).toMatchObject({ text: expect.stringMatching(BROUGHT), files: expect.arrayContaining(["assets/brought.bin"]) });
  });

  it("refuses in a sentence a path that is a folder of the project or under one of its files, keeping the file there", async () => {
    const got = await overMcp(`${at}/note.txt`, ["assets/brought.bin", "assets", "assets/brought.bin/inner.txt"]);
    const both = expect.stringMatching(/^[^/]*a name in it would be both a file and a folder of files/);
    expect([got.texts.slice(1), got.files]).toEqual([[both, both], expect.arrayContaining(["assets/brought.bin"])]);
  });

  it("says of an address a site's bot check stands in front of how to get its file, and of another refusal only that", async () => {
    const walled = await overMcp(`${at}/walled`);
    expect([walled.text, walled.files]).toEqual([
      expect.stringMatching(new RegExp(`^${at}/walled answered 403 Forbidden, a bot check\\. A browser gets .* open it in a browser tool you have`)),
      expect.not.arrayContaining(["assets/brought.bin"]),
    ]);
    expect((await overMcp(`${at}/walled-big`)).text).toMatch(new RegExp(`^${at}/walled-big answered 403 Forbidden, a bot check\\. A browser gets `));
    expect((await overMcp(`${at}/forbidden`)).text).toMatch(new RegExp(`^${at}/forbidden answered 403 Forbidden; a file on your own machine goes in as an upload`));
    expect((await overMcp(`${at}/missing-slow`)).text).toMatch(new RegExp(`^${at}/missing-slow answered 404 Not Found; a file on your own machine goes in as an upload`));
  });

  it("refuses loopback addresses", async () => {
    const got = await overMcp(`http://127.0.0.1:${port}/note.txt`);
    expect([got.text, got.files]).toEqual([expect.stringMatching(/refused loopback or link-local address/), expect.not.arrayContaining(["assets/brought.bin"])]);
  });

  it("refuses a file larger than a project may be, whether or not its size is said in advance, reading no more of one that never ends", async () => {
    for (const path of ["/declared", "/endless"]) {
      const got = await overMcp(`${at}${path}`);
      expect([path, got.text, got.files]).toEqual([path, expect.stringMatching(/is larger than a project may be/), expect.not.arrayContaining(["assets/brought.bin"])]);
    }
  });
});
