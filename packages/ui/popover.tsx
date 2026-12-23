import { useId, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { Popover as PopoverPrimitive } from "radix-ui";
import { cn } from "./utils";

/**
 * A button that opens a panel beside it: a switcher, a menu of exports, a
 * report. Radix's popover, as the other menus are Radix's: a click outside
 * or Escape closes it, focus goes into the panel and back to the button,
 * and a panel that would leave the screen, or the `boundary` given (the
 * area a toolbar is over), is moved or turned to stay 12 px inside it, and
 * one bigger than the room there is no wider than it and scrolls, as a long
 * menu in a short window or a wide one beside the boundary's edge would be.
 * A field in the panel marked `data-own-escape` (a name being changed) takes
 * Escape itself, the panel staying open.
 * The panel is named by its button, as a screen reader says it.
 * The button alone opens it, unless `open` is given: then whoever gives it
 * holds whether it is open, and something else can open it too.
 */
export function Popover({
  label,
  title,
  children,
  align = "start",
  side = "bottom",
  className,
  panelClassName,
  open: held,
  onOpenChange,
  boundary,
  disabled,
}: {
  label: ReactNode;
  title?: string;
  children: ReactNode | ((close: () => void) => ReactNode);
  align?: "start" | "end";
  side?: "bottom" | "top";
  /** On the button. */
  className?: string;
  panelClassName?: string;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** What the panel stays inside besides the screen. */
  boundary?: Element | null;
  disabled?: boolean;
}) {
  const [own, setOwn] = useState(false);
  const open = disabled ? false : (held ?? own);
  const trigger = useRef<HTMLButtonElement>(null);
  const id = useId();
  // Closed by a pick in the panel: focus is back on the button at once, and the pick may move it on from there
  // (the check report's parameter link does) without Radix putting it back on the button after.
  const picked = useRef(false);
  const change = (next: boolean) => {
    if (disabled && next) return;
    setOwn(next);
    onOpenChange?.(next);
  };
  const close = () => {
    picked.current = true;
    trigger.current?.focus();
    change(false);
  };
  return (
    <PopoverPrimitive.Root onOpenChange={change} open={open}>
      <PopoverPrimitive.Trigger className={cn("cursor-pointer disabled:pointer-events-none disabled:cursor-not-allowed", className)} disabled={disabled} ref={trigger} title={title} id={id}>
        {label}
      </PopoverPrimitive.Trigger>
      <PopoverPrimitive.Portal>
        <PopoverPrimitive.Content
          aria-labelledby={id}
          align={align}
          className={cn("thin-scrollbar z-40 max-h-(--radix-popover-content-available-height) min-w-56 max-w-(--radix-popover-content-available-width) overflow-y-auto rounded-lg border border-border-strong bg-surface-2 p-1.5 shadow-2xl shadow-black/50 outline-none", panelClassName)}
          collisionBoundary={boundary ?? undefined}
          collisionPadding={12}
          onCloseAutoFocus={(e) => {
            if (picked.current) e.preventDefault();
            picked.current = false;
          }}
          onEscapeKeyDown={(e) => {
            if (e.target instanceof Element && e.target.closest("[data-own-escape]")) e.preventDefault();
          }}
          side={side}
          sideOffset={6}
        >
          {typeof children === "function" ? children(close) : children}
        </PopoverPrimitive.Content>
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
  );
}

/** A row in a popover menu; `pressed`, a switch that is on or off (aria-pressed); `title`, what it says more on hover. */
export function MenuItem({ children, hint, title, onSelect, href, download, disabled, active, pressed }: { children: ReactNode; hint?: ReactNode; title?: string; onSelect?: (event: MouseEvent<HTMLElement>) => void; href?: string; download?: boolean | string; disabled?: boolean; active?: boolean; pressed?: boolean }) {
  const cls = cn(
    "flex w-full cursor-pointer flex-col items-start gap-0.5 rounded-md px-2.5 py-2 text-left text-body text-foreground transition-colors hover:bg-surface-3 aria-disabled:pointer-events-none aria-disabled:cursor-not-allowed aria-disabled:opacity-40",
    (active || pressed) && "bg-surface-3",
  );
  const body = (
    <>
      <span className="flex w-full items-center gap-2">{children}</span>
      {hint && <span className="text-meta text-muted-foreground">{hint}</span>}
    </>
  );
  if (href) {
    return (
      <a className={cls} href={disabled ? undefined : href} download={download === true ? "" : download || undefined} title={title} aria-disabled={disabled} onClick={onSelect}>
        {body}
      </a>
    );
  }
  return (
    <button type="button" className={cls} title={title} onClick={onSelect} aria-disabled={disabled} disabled={disabled} aria-pressed={pressed}>
      {body}
    </button>
  );
}
