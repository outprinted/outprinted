import { CheckIcon, CircleAlertIcon, CopyIcon } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { Button, type ButtonProps } from "./button";

/**
 * `text` to the clipboard, and whether it got there: through a hidden
 * textarea where `navigator.clipboard` is unavailable or refuses (such as
 * plain HTTP over LAN or Tailscale).
 */
export async function copyToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to execCommand when Clipboard API rejects (e.g. non-secure context).
    }
  }
  if (typeof document === "undefined") return false;
  const area = document.createElement("textarea");
  area.value = text;
  area.setAttribute("readonly", "");
  area.style.position = "fixed";
  area.style.top = "-9999px";
  area.style.left = "-9999px";
  area.style.opacity = "0";
  document.body.appendChild(area);
  area.focus();
  area.select();
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  } finally {
    area.remove();
  }
  return ok;
}

/**
 * The one copy button: its text to the clipboard (`copyToClipboard`), ticked
 * and saying "Copied" for a moment once it is there, or "Copy failed" if the
 * browser blocks it. `children` is what it says before that, "Copy" when
 * left out; the rest is the button's own.
 */
export function CopyButton({ text, children = "Copy", ...button }: { text: string; children?: ReactNode } & Omit<ButtonProps, "children" | "onClick">) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  useEffect(() => {
    if (state === "idle") return;
    const t = setTimeout(() => setState("idle"), state === "failed" ? 2500 : 1500);
    return () => clearTimeout(t);
  }, [state]);
  return (
    <Button size="xs" variant="ghost" {...button} onClick={() => void copyToClipboard(text).then((ok) => setState(ok ? "copied" : "failed"))}>
      {state === "copied" ? <CheckIcon /> : state === "failed" ? <CircleAlertIcon className="text-warning" /> : <CopyIcon />}
      {state === "copied" ? "Copied" : state === "failed" ? "Copy failed" : children}
    </Button>
  );
}
