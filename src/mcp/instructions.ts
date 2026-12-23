import type { CallToolResult } from "@modelcontextprotocol/server";
import { z } from "zod";
import { BUILD123D } from "../cad/build123d/names";
import { cadPicture } from "../cad/read";
import type { Sheet, SheetOptions } from "../cad/sheet";
import { CAD_WORDS } from "../cad/words";
import { BROKEN, type Result, resultText } from "../commands/commands";
import type { Shown } from "../commands/files";
import { BUILDING } from "../commands/guide";
import type { Session } from "../document/session";
import { brand } from "../shared/built";

/**
 * Shared MCP server instructions, schema constants, resource URI helpers,
 * and tool result formatters.
 */

/** MCP resource URI for a document's program. */
export const programResource = (id: string) => `${brand().id}://document/${id}/program${BUILD123D.sources[0]}`;

/** The in-app agent has no open_document (mcp/tools.ts): its calls act on its conversation's document when they name none. */
export const noSuch = (id: string, inApp = false) =>
  `no document has the id ${id}; list_documents shows them${inApp ? ", and a call without document acts on this conversation's own" : ", open_document without an id starts a new one, and create: true starts one under this id"}`;

export const DOCUMENT = z.string().min(1).describe("document id from open_document");
export const OPTIONAL_DOCUMENT = DOCUMENT.optional().describe("optional document id");

export const READ_ONLY = { readOnlyHint: true, openWorldHint: false };
export const EDIT = { destructiveHint: false, openWorldHint: false };

/** MCP Apps chat view resource URI (`ui://<brand>/cad.html`). */
export const viewAddress = () => `ui://${brand().id}/cad.html`;

export function json(value: unknown, isError = false): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value) }], isError };
}

function imageBlock(dataUrl: string): CallToolResult["content"][number] {
  const mimeType = /^data:([^;]+)/.exec(dataUrl)?.[1] ?? "image/png";
  return { type: "image", mimeType, data: dataUrl.slice(dataUrl.indexOf(",") + 1) };
}

/** The part's sheet of pictures as built, section and all as its program sets them (read.ts cadPicture): undefined, not null, where there is none, so a `typeof` reads it. */
export async function picturesOf(s: Session, asked: SheetOptions): Promise<Sheet | string | undefined> {
  return (await cadPicture(s, s, asked)) ?? undefined;
}

export function answer(r: Result): CallToolResult {
  const text = resultText(r, r.pictures && `(pictures: ${r.pictures.shows}.)`);
  return { content: [{ type: "text", text }, ...(r.pictures ? [imageBlock(r.pictures.dataUrl)] : [])], isError: r.exit === BROKEN };
}

/** Format an `inspect_file` image or PDF result as MCP text/image blocks. */
export function shownToClient(file: Shown): CallToolResult {
  if (file.kind === "image") return { content: [...(file.words ? [{ type: "text" as const, text: file.words }] : []), { type: "image", mimeType: file.mimeType, data: Buffer.from(file.data).toString("base64") }] };
  return {
    content: [
      { type: "text", text: file.read.head },
      ...file.read.pages.flatMap(({ words, png: pagePng }): CallToolResult["content"] => [
        { type: "text", text: words },
        { type: "image", mimeType: "image/png", data: Buffer.from(pagePng).toString("base64") },
      ]),
    ],
  };
}

/**
 * Concise MCP server instructions (kept under 2,000 chars because some clients
 * truncate at 2,048); detailed guidance lives in `read_guide`.
 */
export function instructions(base: string): string {
  return [
    CAD_WORDS.instructions.intro(brand(), base),
    BUILDING,
    `Start with open_document — with the id of a document to continue it (list_documents shows them), without one to start a new document — and give the user the link it returns. Every other document tool takes document, that id, with every call. Call show_document once a build is ready for the user to inspect inline in the chat, not on every intermediate build.`,
    CAD_WORDS.instructions.files,
    CAD_WORDS.instructions.first,
  ].join("\n\n");
}
