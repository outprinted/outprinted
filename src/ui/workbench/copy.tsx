import { CheckIcon, CircleAlertIcon } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { copyToClipboard } from "@platform/ui/copy.tsx";
import { Toast } from "@platform/ui/toast.tsx";
import { cn } from "@platform/ui/utils.ts";
import { brand } from "../../shared/built";
import { answered } from "@platform/ui/fetch.ts";
import type { Ask } from "./rail";

/**
 * The workbench's buttons where no rail answers them (rail.ts): a request
 * for an agent of the person's own, over MCP. Each button copies the
 * request it would have sent, to paste into that agent, and says so. A
 * request that has a name (Fix, "Optimize for AMS", the BOM's shop links,
 * what the bar over the stage adds) copies the words the server
 * makes for the document as it stands
 * (src/routes/api/session/$id/request.ts), the words the MCP prompt of the
 * same name sends, and name that prompt; the other buttons copy their own
 * words. Each ends naming the document by its id, so an agent with
 * several open knows which it is about. A request the server refuses —
 * nothing left to fix — copies nothing and says why, in the server's
 * sentence.
 *
 * The words go to the clipboard in the click that asked for them: a
 * browser that lets a page write there only then (Safari) is handed the
 * server's words as they arrive (a ClipboardItem's promise), not written to
 * once the answer is in.
 */

/** What the server answers for a request: its words and the prompt that sends them, or why there are none. */
interface Answer {
  ok: boolean;
  text?: string;
  prompt?: string;
  error?: string;
}

/** `text` to the clipboard: a promise of it, where the browser takes one, is handed over before it settles. */
async function toClipboard(text: string | Promise<string>): Promise<void> {
  if (typeof text !== "string" && typeof ClipboardItem !== "undefined" && typeof navigator !== "undefined" && navigator.clipboard?.write) {
    try {
      await navigator.clipboard.write([new ClipboardItem({ "text/plain": text.then((t) => new Blob([t], { type: "text/plain" })) })]);
      return;
    } catch {
      // Fall through to plain text fallback if ClipboardItem write is unavailable.
    }
  }
  const value = await text;
  if (!(await copyToClipboard(value))) throw new Error("copy failed");
}

/** How long a word on what was copied stays, unless it is clicked away first. */
const SHOWN_MS = 8000;

/** A button's request copied, and the line saying so, for the workbench to show (`said`). */
export function useOwnAgent(sessionId: string | null): { ask: (a: Ask) => void; said: ReactNode } {
  const [said, setSaid] = useState<{ ok: boolean; text: string; n: number } | null>(null);
  const say = (ok: boolean, text: string) => setSaid((was) => ({ ok, text, n: (was?.n ?? 0) + 1 }));
  useEffect(() => {
    if (!said) return;
    const gone = setTimeout(() => setSaid(null), SHOWN_MS);
    return () => clearTimeout(gone);
  }, [said?.n]);

  /** A request's words with the document they are about, by its id. */
  const about = (words: string) => (sessionId ? `${words}\n\n(${brand().name} document ${sessionId})` : words);

  const ask = (a: Ask) => {
    if ("words" in a) {
      void toClipboard(about(a.words)).then(
        () => say(true, "Copied. Paste it into your agent."),
        () => say(false, "The browser did not let the page copy it."),
      );
      return;
    }
    if (!sessionId) return;
    const answer = answered<Answer | null>(fetch(`/api/session/${encodeURIComponent(sessionId)}/request?${new URLSearchParams({ for: a.request, ...(a.text ? { text: a.text } : {}) })}`), null);
    const words = answer.then((r) => (r?.ok && typeof r.text === "string" ? about(r.text) : Promise.reject(new Error(r?.error ?? "no answer"))));
    const refused = async () => {
      const r = await answer;
      say(false, !r ? `The server did not answer, so nothing was copied.` : !r.ok ? (r.error ?? "The server refused it.") : "The browser did not let the page copy it.");
    };
    void toClipboard(words).then(async () => say(true, `Copied the request. Paste it into your agent, or run ${brand().name}'s ${(await answer)?.prompt ?? a.request} prompt there.`), refused);
  };

  const Icon = said?.ok ? CheckIcon : CircleAlertIcon;
  return {
    ask,
    said: said && (
      <Toast icon={<Icon className={cn("mt-0.5 size-4 shrink-0", said.ok ? "text-success" : "text-warning")} />} onClose={() => setSaid(null)}>
        {said.text}
      </Toast>
    ),
  };
}
