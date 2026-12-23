import { XIcon } from "lucide-react";
import { Dialog as DialogPrimitive } from "radix-ui";
import { useId, useRef, type ComponentProps, type ReactNode } from "react";
import { Button } from "./button";
import { cn } from "./utils";

/** shadcn's dialog, in the app's colors: a centered panel over a dimmed page, Escape and a click outside close it, and its × where it has one (`DialogClose`). */
export const Dialog = DialogPrimitive.Root;
export const DialogTrigger = DialogPrimitive.Trigger;
export const DialogTitle = DialogPrimitive.Title;

export function DialogContent({ className, children, ...props }: ComponentProps<typeof DialogPrimitive.Content>) {
  return (
    <DialogPrimitive.Portal>
      <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/50" />
      <DialogPrimitive.Content
        className={cn("fixed top-[20vh] left-1/2 z-50 w-[calc(100%-2rem)] max-w-md -translate-x-1/2 overflow-hidden rounded-lg border border-border-strong bg-surface-2 shadow-2xl shadow-black/50", className)}
        {...props}
      >
        {children}
      </DialogPrimitive.Content>
    </DialogPrimitive.Portal>
  );
}

/** The × in a dialog's top corner, which closes it as Escape and a click outside do, named "Close": the dialog's title row leaves it room. */
export function DialogClose({ className }: { className?: string }) {
  return (
    <DialogPrimitive.Close asChild>
      <Button size="icon-sm" variant="ghost" className={cn("absolute top-3 right-3", className)} aria-label="Close" title="Close">
        <XIcon />
      </Button>
    </DialogPrimitive.Close>
  );
}

/**
 * Confirmation dialog for a destructive action: focuses Cancel
 * on open rather than the corner close button or confirm action, and prevents
 * dismissal while `busy` is true.
 */
export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel,
  busyLabel,
  busy = false,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: ReactNode;
  confirmLabel: string;
  busyLabel?: string;
  busy?: boolean;
  onConfirm: () => void;
}) {
  const descId = useId();
  const cancelRef = useRef<HTMLButtonElement>(null);
  return (
    <Dialog open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <DialogContent
        className="p-5"
        aria-describedby={description ? descId : undefined}
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          cancelRef.current?.focus();
        }}
      >
        <DialogTitle className="pr-8 font-medium text-foreground text-title">{title}</DialogTitle>
        {!busy && <DialogClose />}
        <p id={descId} className="mt-2 text-body text-muted-foreground">
          {description}
        </p>
        <div className="mt-4 flex justify-end gap-2">
          <Button ref={cancelRef} variant="outline" size="sm" disabled={busy} onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button variant="destructive" size="sm" disabled={busy} onClick={onConfirm}>
            {busy ? (busyLabel ?? confirmLabel) : confirmLabel}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
