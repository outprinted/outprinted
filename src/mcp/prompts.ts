import { completable, type McpServer, ResourceTemplate } from "@modelcontextprotocol/server";
import { z } from "zod";
import { BUILD123D } from "../cad/build123d/names";
import { CAD_WORDS } from "../cad/words";
import { external, guide, guideTopic, NOTHING_TO_REVIEW, reviewRequest } from "../commands/guide";
import { requestNamed, requests, type Worded } from "../commands/requests";
import { listDocuments, settled } from "../document/session";
import type { McpContext, McpServerOptions } from "./context";
import { programResource } from "./instructions";

/**
 * MCP prompts (`modeling-guide`, `adversarial-review`, and each request of
 * commands/requests.ts, as `fix`) and the `program` resource template.
 */

export function registerPrompts(server: McpServer, ctx: McpContext, opts: McpServerOptions): void {
  const { bound, current, onNamedDocument } = ctx;
  const served = opts.inApp ? guide(opts.off) : external(opts.off);

  const said = (text: string) => ({ messages: [{ role: "user" as const, content: { type: "text" as const, text } }] });
  server.registerPrompt("modeling-guide", { description: CAD_WORDS.guidePrompt }, () => {
    const core = guideTopic(served, "core");
    return said("text" in core ? core.text : "");
  });

  const promptDocument = completable(z.string().min(1).describe("the document, by id"), async (typed) =>
    (await listDocuments(""))
      .map((d) => d.id)
      .filter((id) => id.startsWith(typed ?? ""))
      .slice(0, 100),
  );

  const requested = (document: string, request: Worded, text: string) =>
    onNamedDocument(document, async () => {
      const asked = await request.words(await current(), text);
      if ("refused" in asked) throw new Error(asked.refused);
      return said(asked.text);
    });

  const prompt = (request: Worded) => {
    const { description, text } = request.prompt;
    const argsSchema = text ? z.object({ document: promptDocument, [text.name]: z.string().optional().describe(text.describe) }) : z.object({ document: promptDocument });
    server.registerPrompt(request.name, { description, argsSchema }, async (args: Record<string, string | undefined>) => requested(args.document ?? "", request, (text && args[text.name]) ?? ""));
  };

  prompt(requestNamed("fix")!);

  server.registerPrompt(
    "adversarial-review",
    {
      description: `Hunt for what is wrong with a document's part as built: each suspicion checked with the tools, the confirmed problems reported worst first with nothing changed, then what to do about them asked.`,
      argsSchema: z.object({ document: promptDocument, focus: z.string().optional().describe("where to look first; anywhere when left out") }),
    },
    async ({ document, focus }) =>
      onNamedDocument(document, async () => {
        const s = await current();
        if (!s.shown || s.report?.ok === false) throw new Error(NOTHING_TO_REVIEW);
        return said(reviewRequest(s.history.length, focus?.trim() ?? ""));
      }),
  );

  for (const request of requests()) if (request.name !== "fix" && !(request.needs && opts.off?.includes(request.needs))) prompt(request);

  const { mime } = BUILD123D;
  server.registerResource(
    "program",
    new ResourceTemplate(programResource("{id}"), {
      list: async () => ({ resources: (await listDocuments("")).map((d) => ({ uri: programResource(encodeURIComponent(d.id)), name: d.title ?? `document ${d.id.slice(0, 8)}`, mimeType: mime })) }),
    }),
    { title: `${BUILD123D.name} program`, description: `A document's ${BUILD123D.name} program, as it stands.`, mimeType: mime },
    async (uri, { id }) =>
      onNamedDocument(decodeURIComponent(String(id)), async () => {
        const s = await bound();
        await settled(s);
        return { contents: [{ uri: uri.href, mimeType: mime, text: s.code }] };
      }),
  );
}
