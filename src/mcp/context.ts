import { AsyncLocalStorage } from "node:async_hooks";
import { RESOURCE_URI_META_KEY } from "@modelcontextprotocol/ext-apps/server";
import type { CallToolResult, Implementation, McpServer } from "@modelcontextprotocol/server";
import type { z } from "zod";
import { whoBuilt } from "@platform/agent/resolve.ts";
import { type Gives, pointing as pointingOf } from "../cad/stage";
import { CAD_WORDS } from "../cad/words";
import { byHandLines } from "../commands/byhand";
import { type cardOf, madeBy } from "../commands/commands";
import { byHand } from "../document/changes";
import { driver } from "../document/driver";
import { documentExists, firstUnseen, getSession, historyIndex, inUse, keepKnown, type Known, madeByHand, movesBaseline, ready, seen, type Seen, type Session, withAuthor, workOn } from "../document/session";
import { type Reader, readerOf } from "../engine/output/report";
import type { HistoryEntry } from "../shared/types";
import { perProcess } from "@platform/shared/process.ts";
import { DOCUMENT, json, noSuch, OPTIONAL_DOCUMENT, viewAddress } from "./instructions";

/**
 * Per-request MCP server context: document binding (`onDocument`, `onDoc`),
 * author attribution (`authored`), and outside-change tracking (`changedOutside`).
 */

export interface McpServerOptions {
  /** App base URL for links returned in tool results, as the person opens them. */
  appUrl: string;
  /** The app's base URL as the agent reaches it, where that is another (commands.ts `Doc.own`). */
  ownUrl?: string;
  /** Fallback client identity parsed from HTTP `User-Agent`. */
  client?: Implementation;
  /** Server-internal tool disable list (used by benchmark isolation/ablations). */
  off?: string[];
  /** Extra `_meta` merged onto core tools for the asking agent (e.g. `anthropic/alwaysLoad`). */
  toolMeta?: Record<string, unknown>;
  /** Callback reporting command card metadata for in-app agent turns. */
  answered?: (words: string, card: ReturnType<typeof cardOf>) => void;
  /** Set when serving an in-app coding agent whose page already renders the document. */
  inApp?: true;
  /** Default document id bound to an in-app ACP session so calls need not repeat `document`. */
  docId?: string;
  /** The in-app ACP session the calls are from, whose agent has read what that session was told and nothing of another's. */
  reader?: string;
}

/** Changes made outside a tool since its last call on a document. */
export interface Outside {
  lines: string[];
  unbuilt?: string;
  pointing?: string;
  dropped: boolean;
}

const running = perProcess("toolCallsRunning", () => new Map<string, { calls: number; told?: Seen; built?: Seen }>());

const seenIn = ({ versions, tip }: Known): Seen => ({ versions, ...(tip ? { tip } : {}) });

/** Whether a version is the calling agent's own though no call of its made it: one the app built of files its turn left unbuilt (agent/acp/turn.ts), this turn or an earlier one of the same agent's. */
function ownTurns(s: Session): (h: HistoryEntry) => boolean {
  const turn = workOn(s);
  const agent = turn && driver().work(s, turn)?.by.harness;
  return (h) => !!turn && !!h.turn && (h.turn === turn || (!!agent && h.author?.harness === agent));
}

function changedOutside(s: Session, known: Known, gives?: Gives): Outside {
  const since = historyIndex(s).slice(known.versions);
  const own = ownTurns(s);
  const others = since.filter((h) => !madeByHand(h) && !own(h));
  const lines: string[] = [];
  if (others.length) lines.push(`Since your last call, the document changed outside your calls: ${others.map((h) => `version ${h.index + 1}, "${h.label}" (${madeBy(h)})`).join("; ")}. The files are as ${others.length > 1 ? "those" : "that"} left them: read them before you edit.`);
  // Changes not built yet that are gone were dropped by a hand edit (counted while the app runs; after a restart, told by the version it made), or built by whoever built next, or, with no version since, taken back by whoever wrote them.
  const next = since.at(0);
  const built = !!next && !madeByHand(next) && movesBaseline(s.history[next.index]);
  const dropped = !s.draft && ((s.draftDropped ?? 0) > (known.draftDropped ?? 0) || (!!known.draft && !!next && !built));
  if (dropped) lines.push("The changes the workspace held that were not built yet were dropped: write them again if they are still wanted.");
  else if (known.draft && !s.draft && built && !since.some(own)) lines.push("The changes the workspace held that were not built yet were built with that.");
  // The app's agent writes the workspace with its own tools, so the draft its turn left is its own work, not news from outside.
  const unbuilt = s.draft?.turn && s.draft.turn !== workOn(s) && s.draft.commit !== known.draft ? "The workspace holds changes not built yet that were made outside your calls — an unfinished turn of the app's agent: read the files before you edit; build_project builds them with yours." : undefined;
  const pointed = pointingOf(s);
  const news = gives === "pointing" ? undefined : gives === "drawings" ? pointed?.selected : pointed?.words;
  const pointing = pointed && news && pointed.at !== known.pointed ? CAD_WORDS.pointing.changed(news) : undefined;
  return { lines, ...(unbuilt ? { unbuilt } : {}), ...(pointing ? { pointing } : {}), dropped };
}

export interface McpContext {
  base: string;
  client(): { name: string; version?: string };
  mcpApp: boolean;
  shownIn: { _meta?: Record<string, unknown> };
  openedFrom: { title?: string; _meta?: Record<string, unknown> };
  named: AsyncLocalStorage<string>;
  linkTo(s: Session): string;
  open(): string | null;
  bound(): Promise<Session>;
  current(how?: { now?: boolean }): Promise<Session>;
  reader(s: Session): Reader;
  onDoc<A>(fn: (s: Session, args: A, outside: () => Outside) => Promise<CallToolResult>, options?: { makes?: boolean; gives?: Gives; put?: (r: CallToolResult, said: string) => CallToolResult }): (args: A) => Promise<CallToolResult>;
  authored<A extends Record<string, unknown>>(fn: (args: A) => Promise<CallToolResult>): (args: A, ctx: { mcpReq: { _meta?: Record<string, unknown> } }) => Promise<CallToolResult>;
  onDocument(
    name: string,
    config: { title?: string; description: string; inputSchema: z.ZodObject<z.ZodRawShape>; annotations: object; optional?: boolean; _meta?: Record<string, unknown> },
    handler: (args: any, ctx: { mcpReq: { _meta?: Record<string, unknown> } }) => Promise<CallToolResult>,
  ): void;
  onNamedDocument<T>(document: string, fn: () => Promise<T>): Promise<T>;
}

/** `base`: the app's address the links are made from, `appUrl` without its trailing slash. */
export function createContext(server: McpServer, opts: McpServerOptions, base: string): McpContext {
  const linkTo = (s: Session) => `${base}/?session=${encodeURIComponent(s.id)}`;
  const mcpApp = !opts.inApp;
  const shownIn = mcpApp ? { _meta: { ui: { resourceUri: viewAddress() }, [RESOURCE_URI_META_KEY]: viewAddress() } } : {};
  const openedFrom = mcpApp ? { title: "Your documents", _meta: { ...shownIn._meta, "openai/ui": { entrypoints: [{ type: "global" }] } } } : {};
  const named = new AsyncLocalStorage<string>();
  const open = () => named.getStore() ?? null;

  async function bound(): Promise<Session> {
    const id = open();
    if (!id) throw new Error("a document tool ran with no document named");
    return getSession(id);
  }

  const client = (): { name: string; version?: string } => server.server.getClientVersion() ?? opts.client ?? { name: "a client" };
  // The app's agent apart from the person's own session of the same program, whose calls say the same name: what one is told, the other has not heard.
  const tool = () => (opts.inApp ? `${client().name} in the app` : client().name);

  const reader = (s: Session) => readerOf(s, opts.reader ?? client().name);

  const know = (s: Session, at: Seen, built?: Seen) => {
    const pointed = pointingOf(s)?.at;
    return keepKnown(s, tool(), {
      ...at,
      ...(s.draft ? { draft: s.draft.commit } : {}),
      ...(s.draftDropped ? { draftDropped: s.draftDropped } : {}),
      ...(pointed !== undefined ? { pointed } : {}),
      ...(built ? { built } : {}),
    });
  };

  const handSince = async (s: Session, from: Seen, since: string, read: boolean): Promise<string[]> => {
    try {
      const made = await byHand(s, firstUnseen(s, from), s.history.length);
      return made ? byHandLines(made, since, read) : [];
    } catch (e) {
      console.error(`[cad] what the person changed by hand could not be read: ${e instanceof Error ? e.message : e}`);
      return [];
    }
  };

  const onDoc: McpContext["onDoc"] =
    (fn, { makes = false, gives = undefined as Gives | undefined, put = (r: CallToolResult, said: string): CallToolResult => ({ ...r, content: [...r.content, { type: "text", text: said }] }) } = {}) =>
    async (args) => {
      const s = await bound();
      return inUse(s, async () => {
        const at = `${s.id}\n${tool()}`;
        const known = s.known?.[tool()];
        const now = running.get(at) ?? { calls: 0, ...(known ? { told: seenIn(known) } : {}) };
        const first = now.calls === 0;
        now.calls++;
        running.set(at, now);
        let told: Outside = { lines: [], dropped: false };
        const outside = () => (told = first && known ? changedOutside(s, known, gives) : { lines: [], dropped: false });
        outside();
        try {
          const r = await fn(s, args, outside);
          // Snapshot and advance `told` synchronously before awaiting `handSince` so concurrent calls do not report twice.
          const from = makes ? (now.built ?? known?.built ?? now.told) : now.told;
          const upTo = seen(s);
          if (now.told) now.told = upTo;
          if (makes) now.built = upTo;
          const hand = from ? await handSince(s, from, makes ? "Since your last build" : "Since your last call", !makes || !!r.isError) : [];
          const said = [...hand, ...told.lines, ...(told.unbuilt ? [told.unbuilt] : []), ...(told.pointing ? [told.pointing] : [])];
          return said.length ? put(r, said.join("\n")) : r;
        } catch (e) {
          if (now.told) now.told = seen(s);
          throw e;
        } finally {
          now.calls--;
          if (!now.calls) {
            running.delete(at);
            await know(s, now.told ?? seen(s), now.built ?? (known && (known.built ?? seenIn(known))));
          }
        }
      });
    };

  const authored: McpContext["authored"] = (fn) => (args, ctx) => withAuthor(whoBuilt({ client: client(), meta: ctx.mcpReq._meta }), () => fn(args));

  const current: McpContext["current"] = async (how) => (how?.now ? bound() : ready(await bound()));

  const onDocument: McpContext["onDocument"] = (name, config, handler) => {
    const { optional, ...shown } = config;
    const defaultDoc = opts.docId;
    server.registerTool(name, { ...shown, inputSchema: shown.inputSchema.extend({ document: optional || defaultDoc ? OPTIONAL_DOCUMENT : DOCUMENT }) }, async (args: Record<string, unknown>, ctx: { mcpReq: { _meta?: Record<string, unknown> } }) => {
      const { document, ...rest } = args as { document?: string };
      const target = document ?? defaultDoc;
      if (target === undefined) return handler(rest, ctx);
      if (!(await documentExists(target))) return json({ ok: false, error: noSuch(target, !!opts.inApp) }, true);
      return named.run(target, () => handler(rest, ctx));
    });
  };

  const onNamedDocument: McpContext["onNamedDocument"] = async (document, fn) => {
    if (!(await documentExists(document))) throw new Error(noSuch(document, !!opts.inApp));
    return named.run(document, fn);
  };

  return { base, client, mcpApp, shownIn, openedFrom, named, linkTo, open, bound, current, reader, onDoc, authored, onDocument, onNamedDocument };
}
