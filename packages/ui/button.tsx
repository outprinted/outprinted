import type { ComponentProps } from "react";
import { cn } from "./utils";

/**
 * The one button: variants over the app's tokens, sizes on its type scale and control height.
 * On a touch screen the small sizes grow to a finger's target (the control height is 40 px
 * there), since a 28 px tool button was below what a thumb hits; a mouse keeps them small.
 */
const VARIANT = {
  default: "bg-primary text-primary-foreground hover:bg-primary-strong",
  outline: "border border-border bg-surface-2 text-foreground hover:border-border-strong hover:bg-surface-3",
  ghost: "text-muted-foreground hover:bg-surface-3 hover:text-foreground",
  destructive: "bg-destructive/15 text-destructive hover:bg-destructive/25",
  /** A toggle that is on: a tool mode, a pressed view option. */
  active: "bg-primary/15 text-primary ring-1 ring-primary/40 ring-inset",
};
const SIZE = {
  default: "h-control gap-2 px-3 text-body [&_svg]:size-4",
  sm: "h-7 gap-1.5 px-2.5 text-meta pointer-coarse:h-control [&_svg]:size-3.5",
  xs: "h-6 gap-1 px-2 text-meta pointer-coarse:h-9 [&_svg]:size-3.5",
  icon: "size-control [&_svg]:size-4",
  "icon-sm": "size-7 pointer-coarse:size-control [&_svg]:size-3.5",
};

export type ButtonProps = ComponentProps<"button"> & { variant?: keyof typeof VARIANT; size?: keyof typeof SIZE };

export function Button({ className, variant = "default", size = "default", type = "button", ...props }: ButtonProps) {
  return (
    <button
      type={type}
      className={cn(
        "inline-flex shrink-0 cursor-pointer items-center justify-center whitespace-nowrap rounded-md font-medium outline-none transition-colors disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-40 [&_svg]:pointer-events-none [&_svg]:shrink-0",
        VARIANT[variant],
        SIZE[size],
        className,
      )}
      {...props}
    />
  );
}
