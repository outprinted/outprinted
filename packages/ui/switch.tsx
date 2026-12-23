import { type ComponentProps, type ReactNode, useId } from "react";
import { cn } from "./utils";

/** An on/off switch: a button that says it is one and whether it is on, named by a label that points at it or by `aria-label`. */
export function Switch({ on, onChange, className, ...props }: { on: boolean; onChange: (on: boolean) => void } & Omit<ComponentProps<"button">, "onChange" | "role">) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      onClick={() => onChange(!on)}
      className={cn("relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition-colors disabled:cursor-default disabled:opacity-50", on ? "border-primary bg-primary" : "border-border-strong bg-surface-3", className)}
      {...props}
    >
      <span className={cn("absolute size-3.5 rounded-full bg-white shadow transition-transform", on ? "translate-x-[18px]" : "translate-x-[2px]")} />
    </button>
  );
}

/** A switch row: an optional leading icon, a label and hint, and the switch beside them. */
export function SwitchRow({ label, hint, on, onChange, disabled, icon }: { label: string; hint: string; on: boolean; onChange: (on: boolean) => void; disabled?: boolean; icon?: ReactNode }) {
  const id = useId();
  return (
    <div className={cn("flex gap-3 py-2", icon ? "items-center" : "items-start")}>
      {icon}
      <div className="min-w-0 flex-1">
        <label htmlFor={id} className="block cursor-pointer font-medium text-body text-foreground">
          {label}
        </label>
        <p className="text-meta text-muted-foreground">{hint}</p>
      </div>
      <Switch id={id} className="mt-0.5" on={on} onChange={onChange} disabled={disabled} />
    </div>
  );
}
