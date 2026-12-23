import { useCallback, useRef, useState } from "react";
import { attachmentLabel, type AttachmentKind } from "@platform/agent/protocol.ts";
import type { Attachment } from "@platform/ui/attachments.ts";

/** An attachment of the message being written, with its label (`protocol.ts attachmentLabel`). */
export interface Labeled extends Attachment {
  label: string;
  /** Its number among the attachments of its kind, which its thumbnail shows. */
  n: number;
}

/**
 * The attachments of the message being written, each named as it arrives:
 * pictures, videos and files numbered apart, in the order attached.
 *
 * A number is never given twice in one message. Removing [Image #2] of three
 * leaves #1 and #3, and the next picture is #4: the names already in the text
 * keep naming the pictures they named. Renumbering would make the thumbnails
 * and the text agree only by rewriting words the person wrote, and a label
 * they had typed further on ("unlike [Image #3]") would silently point at
 * another picture. The box is emptied as its message goes (`clear`), and the
 * count starts again once the message has gone (`sent`): one given back
 * meanwhile keeps its numbers, apart from any attached since.
 */
export function useAttachments() {
  const [list, setList] = useState<Labeled[]>([]);
  const listNow = useRef(list);
  listNow.current = list;
  const counts = useRef<Record<AttachmentKind, number>>({ image: 0, video: 0, file: 0 });
  const add = useCallback((found: Attachment[]) => {
    if (!found.length) return;
    const named = found.map((a) => {
      const n = ++counts.current[a.kind];
      return { ...a, n, label: attachmentLabel(a.kind, n) };
    });
    setList((l) => [...l, ...named]);
  }, []);
  const remove = useCallback((id: string) => setList((l) => l.filter((a) => a.id !== id)), []);
  const clear = useCallback(() => setList([]), []);
  /** The message the box was emptied for has gone: the count starts again, after any attached since, which are the next message's. */
  const sent = useCallback(() => {
    counts.current = { image: 0, video: 0, file: 0 };
    for (const a of listNow.current) counts.current[a.kind] = Math.max(counts.current[a.kind], a.n);
  }, []);
  /** Put back the attachments of a message that did not go, under the names its words give them, before any attached since. */
  const restore = useCallback((back: Labeled[]) => {
    for (const a of back) counts.current[a.kind] = Math.max(counts.current[a.kind], a.n);
    setList((l) => [...back, ...l]);
  }, []);
  return { list, add, remove, clear, sent, restore };
}

/**
 * `text` with `labels` put in at `at`, a space either side where the words
 * around them have none, and where the cursor goes: after them, ready to go
 * on writing, as Claude Code leaves it.
 */
export function insertLabels(text: string, at: number, labels: string[]): { text: string; caret: number } {
  const before = text.slice(0, at);
  const after = text.slice(at);
  const put = `${before && !/\s$/.test(before) ? " " : ""}${labels.join(" ")}${after.startsWith(" ") ? "" : " "}`;
  return { text: before + put + after, caret: before.length + put.length };
}

/** `text` without `label`, wherever it stands, and the space after it. */
export function withoutLabel(text: string, label: string): string {
  return text.split(`${label} `).join("").split(label).join("");
}
