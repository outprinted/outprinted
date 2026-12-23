import { Fragment, useRef, type ReactNode } from "react";
import { cn } from "./utils";

/** The id of a tab in a row that shows the panel `panel` (`Tabs` `panel`), which the panel is labelled by. */
export const tabId = (panel: string, id: string) => `${panel}-${id}`;

const LOOK = {
  /** The inspector's and the phone's views: every tab in the medium weight. */
  bar: { tab: "gap-1.5 px-3 font-medium", selected: "" },
  /** Settings' sections and Set up's steps: the one open in the medium weight, as a list's choice is. */
  list: { tab: "shrink-0 cursor-pointer gap-2 px-2.5 text-left", selected: "font-medium" },
};

/**
 * A row of tabs with the keyboard behavior a tablist should have: arrows move
 * between tabs, Home and End go to the ends; a row that may stand on end
 * (`orientation`, Settings' on a wide screen) takes Up and Down too. Used for
 * the inspector, the phone's Model / Chat / Program switch, Settings'
 * sections and Set up's steps. `panel`, the id of the panel the tabs show,
 * gives each tab an id the panel is labelled by (`tabId`); an item's `before`
 * is drawn ahead of its tab, inside the row (Settings' Tools heading).
 */
export function Tabs<T extends string>({
  value,
  onChange,
  items,
  label,
  className,
  look = "bar",
  orientation,
  panel,
}: {
  value: T;
  onChange: (v: T) => void;
  items: Array<{ id: T; label: ReactNode; title?: string; className?: string; before?: ReactNode }>;
  label: string;
  className?: string;
  look?: keyof typeof LOOK;
  orientation?: "horizontal" | "vertical";
  panel?: string;
}) {
  const refs = useRef<Array<HTMLButtonElement | null>>([]);
  const move = (i: number) => {
    const n = (i + items.length) % items.length;
    onChange(items[n].id);
    refs.current[n]?.focus();
  };
  const { tab, selected: chosen } = LOOK[look];
  return (
    <div role="tablist" aria-label={label} aria-orientation={orientation} className={cn("flex items-center gap-1", className)}>
      {items.map((item, i) => {
        const selected = item.id === value;
        return (
          <Fragment key={item.id}>
            {item.before}
            <button
              ref={(el) => {
                refs.current[i] = el;
              }}
              id={panel && tabId(panel, item.id)}
              role="tab"
              type="button"
              aria-selected={selected}
              aria-controls={panel}
              tabIndex={selected ? 0 : -1}
              title={item.title}
              onClick={() => onChange(item.id)}
              onKeyDown={(e) => {
                if (e.key === "ArrowRight" || (orientation && e.key === "ArrowDown")) move(i + 1);
                else if (e.key === "ArrowLeft" || (orientation && e.key === "ArrowUp")) move(i - 1);
                else if (e.key === "Home") move(0);
                else if (e.key === "End") move(items.length - 1);
                else return;
                e.preventDefault();
              }}
              className={cn(
                "inline-flex h-control items-center whitespace-nowrap rounded-md text-body transition-colors",
                tab,
                item.className,
                selected ? cn("bg-surface-3 text-foreground", chosen) : "text-muted-foreground hover:bg-surface-3/60 hover:text-foreground",
              )}
            >
              {item.label}
            </button>
          </Fragment>
        );
      })}
    </div>
  );
}
