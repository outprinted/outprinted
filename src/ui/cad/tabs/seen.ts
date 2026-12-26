import { useEffect, useMemo, useState } from "react";
import { brand } from "../../../shared/built";
import type { StageTab, StageTabItem } from "./stageTab";

/**
 * Which tabs over the stage have something the person has not looked at:
 * this browser keeps, for each document, the mark each tab's content had
 * when it was last open (written.ts `markOf`), by the tab's name.
 */
const keyOf = (sessionId: string) => `${brand().id}.seen.${sessionId}`;

function kept(sessionId: string | null): Record<string, string> {
  try {
    const said: unknown = JSON.parse((sessionId && localStorage.getItem(keyOf(sessionId))) || "{}");
    return said && typeof said === "object" ? (said as Record<string, string>) : {};
  } catch {
    // Storage blocked or garbled: nothing was seen.
    return {};
  }
}

/** The tabs with something new since they were last open; the one open has been seen, and is kept as such. */
export function useUnseen(sessionId: string | null, tabs: readonly StageTabItem[], tab: StageTab): ReadonlySet<StageTab> {
  const [seen, setSeen] = useState(() => kept(sessionId));
  useEffect(() => setSeen(kept(sessionId)), [sessionId]);
  const open = tabs.find((t) => t.id === tab);
  useEffect(() => {
    if (!sessionId || !open?.mark || seen[open.label] === open.mark) return;
    const now = { ...seen, [open.label]: open.mark };
    setSeen(now);
    try {
      localStorage.setItem(keyOf(sessionId), JSON.stringify(now));
    } catch {
      // Not kept for next time; seen on this page.
    }
  }, [sessionId, open?.label, open?.mark, seen]);
  return useMemo(() => new Set(tabs.filter((t) => t.id !== tab && t.mark && seen[t.label] !== t.mark).map((t) => t.id)), [tabs, tab, seen]);
}
