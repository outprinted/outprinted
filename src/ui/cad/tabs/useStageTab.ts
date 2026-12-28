import { useEffect, useRef } from "react";
import { navigate, useLocation } from "../../../router";
import { EDITOR, type StageTab, type StageTabItem, stillOpen } from "./stageTab";

/** On the history entry of a tab opened from the editor: going back leaves it for the editor. */
const OVER_EDITOR = "overEditor";

const entry = (): Record<string, unknown> => (window.history.state && typeof window.history.state === "object" ? (window.history.state as Record<string, unknown>) : {});

/**
 * The tab open, of those there are, and how another is opened. The browser's
 * Back leaves a tab for the editor it was opened from, whatever tabs were
 * looked through in between, and then the document as before. One the
 * address names that the part has not is the editor.
 */
export function useStageTab(tabs: readonly StageTabItem[], known: boolean): [StageTab, (tab: StageTab) => void] {
  const { pathname, search } = useLocation();
  const asked = new URLSearchParams(search).get("tab");
  const was = useRef<StageTabItem | null>(null);
  const now = stillOpen(asked, was.current, tabs);
  const tab = now?.id ?? EDITOR.id;
  const open = (next: StageTab) => {
    const query = new URLSearchParams(window.location.search);
    const from = query.get("tab");
    if (next === (from ?? EDITOR.id)) return;
    if (next === EDITOR.id && entry()[OVER_EDITOR]) return window.history.back();
    if (next === EDITOR.id) query.delete("tab");
    else query.set("tab", next);
    // Only on a document the address names: a new entry on one it does not is another new document (routes/index.tsx).
    const over = !from && query.has("session");
    navigate(`${pathname}${query.size ? `?${query}` : ""}`, { replace: !over });
    if (over) window.history.replaceState({ ...entry(), [OVER_EDITOR]: true }, "", window.location.href);
  };
  // A tab the part no longer has leaves the address once the part is known.
  const gone = known && !!asked && tab === EDITOR.id && asked !== EDITOR.id;
  useEffect(() => {
    if (gone) open(EDITOR.id);
    else if (now && now.id !== asked) open(now.id);
    // While a part is built its tabs may be gone for a moment: the one that was open is still the one to find.
    if (now || !asked) was.current = now ?? null;
  }, [gone, now?.id, now?.label, asked]);
  return [tab, open];
}
