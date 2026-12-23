import { SmartphoneIcon } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { encode } from "uqr";
import { brand } from "../../../shared/built";
import type { PhoneDoorShown } from "@platform/desktop/phone.ts";
import { PHONE } from "../../../shared/desktop";
import { Button } from "@platform/ui/button.tsx";

/**
 * Open on my phone, on a measuring sheet's card and its page: where the
 * desktop app's launcher holds the page's address, it opens a door to this
 * sheet on the home network (apps/product/desktop/phone.ts, asked at `PHONE`)
 * and this draws its link as a code the phone's camera opens. The link is
 * good once; the door shuts when the sheet is done, when Close it is
 * pressed, or once nothing has used it for a while, and while it is open
 * this asks after it every few seconds to say so. Where nothing answers
 * `PHONE` (a server of the person's own without the desktop app) there is no
 * button.
 */

export function OnMyPhone({ id, sheet }: { id: string; sheet?: number }) {
  /** undefined: no door here; null: none open for this document. */
  const [door, setDoor] = useState<PhoneDoorShown | null | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const at = `${PHONE}?id=${encodeURIComponent(id)}${sheet === undefined ? "" : `&sheet=${sheet}`}`;

  const ask = useCallback(
    async (method: "GET" | "POST" | "DELETE" = "GET") => {
      const res = await fetch(at, { method }).catch(() => null);
      const body = ((await res?.json().catch(() => null)) ?? {}) as { open?: PhoneDoorShown | null; error?: string };
      if (method === "GET" && !res?.ok) return setDoor(undefined);
      if (!res?.ok) return setError(body.error ?? "Could not start the local phone link.");
      setError(null);
      setDoor(body.open ?? null);
    },
    [at],
  );
  useEffect(() => void ask(), [ask]);
  const open = door != null;
  useEffect(() => {
    if (!open) return;
    const again = setInterval(() => void ask(), 3_000);
    return () => clearInterval(again);
  }, [open, ask]);

  if (door === undefined) return null;
  if (door === null) {
    return (
      <div className="flex flex-col gap-1">
        <Button variant="outline" className="w-fit" onClick={() => void ask("POST")}>
          <SmartphoneIcon /> Open on my phone
        </Button>
        {error && <p className="text-destructive text-meta" role="alert">{error}</p>}
      </div>
    );
  }
  const until = new Date(door.until).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  return (
    <section aria-label="On your phone" className="flex flex-col gap-3 rounded-md border border-border bg-background p-3 sm:flex-row sm:items-start">
      {door.link && <Code text={door.link} />}
      <div className="flex min-w-0 flex-col gap-1.5 text-meta">
        {door.link ? (
          <>
            <p className="text-body">Scan this with your phone's camera, on the Wi-Fi this computer is on: it opens this sheet alone, once.</p>
            <p className="break-all text-muted-foreground">{door.link}</p>
            {/Windows/.test(navigator.userAgent) && <p className="text-muted-foreground">Windows may ask whether to let {brand().name} on your network: allow it on private networks, or your phone cannot reach the sheet.</p>}
          </>
        ) : (
          <p className="text-body">Your phone has the sheet open.</p>
        )}
        <p className="text-muted-foreground">
          Open at {door.address} until the sheet is done, or {until} if nothing uses it before.
        </p>
        <div className="flex gap-2">
          {!door.link && (
            <Button size="sm" variant="outline" onClick={() => void ask("POST")}>
              Another code
            </Button>
          )}
          <Button size="sm" variant="ghost" onClick={() => void ask("DELETE")}>
            Close it
          </Button>
        </div>
      </div>
    </section>
  );
}

/** A QR code of `text`, dark on light as a camera reads it best, with the margin round it the standard asks. */
function Code({ text }: { text: string }) {
  const { size, data } = encode(text, { ecc: "M", border: 4 });
  const path = data.flatMap((row, y) => row.flatMap((dark, x) => (dark ? [`M${x} ${y}h1v1h-1z`] : []))).join("");
  return (
    <svg viewBox={`0 0 ${size} ${size}`} className="size-44 shrink-0 rounded-md bg-white" role="img" aria-label="A code to scan with your phone" shapeRendering="crispEdges">
      <path d={path} fill="#000" />
    </svg>
  );
}
