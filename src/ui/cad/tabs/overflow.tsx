import { ChevronLeftIcon, ChevronRightIcon } from "lucide-react";
import { type RefObject, useCallback, useLayoutEffect, useRef, useState } from "react";
import { cn } from "@platform/ui/utils.ts";

/** A row that scrolls sideways where what it has does not fit: whether more of it is out of sight at either end. `at` goes on the row, whenever it comes to be drawn, and `look` on its scroll. */
export function useOverflow() {
  const row = useRef<HTMLDivElement>(null);
  const seen = useRef<ResizeObserver>(null);
  const [more, setMore] = useState({ left: false, right: false });
  const look = useCallback(() => {
    const el = row.current;
    if (!el) return;
    const left = el.scrollLeft > 4;
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 4;
    setMore((was) => (was.left === left && was.right === right ? was : { left, right }));
  }, []);
  const at = useCallback(
    (el: HTMLDivElement | null) => {
      seen.current?.disconnect();
      row.current = el;
      if (!el) return;
      seen.current = new ResizeObserver(look);
      seen.current.observe(el);
    },
    [look],
  );
  // Every time the row is drawn: a name that says more takes room without the row being resized.
  useLayoutEffect(look);
  return { row, at, more, look };
}

/** Over the ends of such a row, inside what is `relative` round it: a fade with an arrow, where there is more. `fade` is the colors it goes by, as the row's own ground. */
export function OverflowEnds({ row, more, fade }: { row: RefObject<HTMLDivElement | null>; more: { left: boolean; right: boolean }; fade: string }) {
  const end = (way: 1 | -1) => (
    <div data-testid={way > 0 ? "more-right" : "more-left"} className={cn("pointer-events-none absolute inset-y-0 flex w-12 items-center via-60% to-transparent", fade, way > 0 ? "right-0 justify-end bg-linear-to-l" : "left-0 bg-linear-to-r")}>
      {/* The arrow keys and a drag do the same: this is for the mouse, and for a finger to see there is more. */}
      <button
        type="button"
        tabIndex={-1}
        aria-hidden
        onClick={() => row.current?.scrollBy({ left: way * row.current.clientWidth * 0.7, behavior: "smooth" })}
        className="pointer-events-auto flex size-7 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:text-foreground pointer-coarse:size-control"
      >
        {way > 0 ? <ChevronRightIcon className="size-4" /> : <ChevronLeftIcon className="size-4" />}
      </button>
    </div>
  );
  return (
    <>
      {more.left && end(-1)}
      {more.right && end(1)}
    </>
  );
}
