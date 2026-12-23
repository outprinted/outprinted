import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import { Button } from "@platform/ui/button.tsx";
import type { PrinterChosen } from "../../../cad/print/chosen";
import { ANOTHER, BED_MM, type FilamentProfile, type Printer, type PrinterPick, PRINTERS } from "../../../cad/print/printers";
import type { PrintDeliveryMode } from "../../../shared/printJob";
import { getJson, sendJson } from "@platform/ui/fetch.ts";

/**
 * The person's printer, one for this computer (src/cad/print/chosen.ts):
 * asked on the Print tab until they pick, the first time it
 * matters, and changed there or in Settings' General: one of the list, or
 * another printer by its bed, which is laid out on and not sliced. A pick
 * lays every document's plates out again and slices for it.
 */

const KEY = ["printer-chosen"] as const;

/** The pick as the server keeps it, and the printer assumed until there is one. */
export function usePrinterChosen() {
  return useQuery({ queryKey: KEY, queryFn: () => getJson<PrinterChosen>("/api/printer/chosen"), staleTime: Infinity });
}

/** The listed printer currently active (picked else assumed), or null for a custom bed-only printer. */
export function useActivePrinter(): Printer | null {
  const chosen = usePrinterChosen().data;
  const pick = chosen?.picked;
  if (pick && "bed" in pick) return null;
  const name = pick?.name ?? chosen?.assumed;
  return PRINTERS.find((p) => p.name === name) ?? PRINTERS[0] ?? null;
}

/** The make of the printer a print is for, the one picked else the one assumed, Bambu Lab's until the server says; none for another printer, given by its bed. */
export function usePrinterMake(): string | null {
  const active = useActivePrinter();
  return active ? active.make : null;
}

/** Send a printer preference/pick update to `/api/printer/chosen` and optionally invalidate cached print plans/BOMs. */
function useUpdatePrinter<T>(invalidatePrint: boolean) {
  const client = useQueryClient();
  return async (payload: T): Promise<string | null> => {
    try {
      const res = await sendJson("/api/printer/chosen", payload);
      const answer = (await res.json()) as PrinterChosen & { error?: string };
      if (!res.ok) return answer.error ?? `the server answered ${res.status}`;
      client.setQueryData(KEY, answer);
      if (invalidatePrint) {
        void client.invalidateQueries({ queryKey: ["print"] });
        void client.invalidateQueries({ queryKey: ["bom"] });
      }
      return null;
    } catch {
      return "the app's server did not answer: try again in a moment";
    }
  };
}

/** Update the Bambu filament profile preference ("auto" | "generic" | "bambu") and invalidate cached plans/BOMs. */
export function usePickFilamentProfile() {
  const update = useUpdatePrinter<{ filamentProfile: FilamentProfile }>(true);
  return (filamentProfile: FilamentProfile) => update({ filamentProfile });
}

/** Update the Bambu print delivery mode preference ("connect" | "lan" | "auto"). */
export function usePickBambuSendMode() {
  const update = useUpdatePrinter<{ bambuSendMode: PrintDeliveryMode | "auto" }>(false);
  return (bambuSendMode: PrintDeliveryMode | "auto") => update({ bambuSendMode });
}

/** A pick sent: the answer kept for the page, and every plan and slice asked again, being for the printer; why not, where it was refused. */
export function usePickPrinter() {
  return useUpdatePrinter<PrinterPick>(true);
}

/** The printers by make, in the list's order. */
const MAKES = [...new Set(PRINTERS.map((p) => p.make))].map((make) => ({ make, printers: PRINTERS.filter((p) => p.make === make) }));

/** The list to pick from, labeled "Your printer", with Another printer, given by its bed; `picked` done once the server has the pick. */
export function PrinterPicker({ className, picked }: { className?: string; picked?: () => void }) {
  const chosen = usePrinterChosen().data;
  const pick = usePickPrinter();
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const was = chosen?.picked;
  const [another, setAnother] = useState(false);
  const own = another || (!!was && "bed" in was);
  const value = own ? ANOTHER : was && "name" in was ? was.name : "";
  const send = async (p: PrinterPick) => {
    setSending(true);
    const refused = await pick(p);
    setSending(false);
    setError(refused);
    if (!refused) {
      setAnother(false);
      picked?.();
    }
  };
  return (
    <div className={className}>
      <select
        aria-label="Your printer"
        value={value}
        disabled={sending || !chosen}
        onChange={(e) => {
          const v = e.target.value;
          setError(null);
          setAnother(v === ANOTHER);
          if (v && v !== ANOTHER) void send({ name: v });
        }}
        className="h-control w-full cursor-pointer rounded-md border border-border bg-surface-2 px-2 text-body text-foreground outline-none focus:border-border-strong"
      >
        {!value && <option value="">Pick your printer…</option>}
        {MAKES.map(({ make, printers }) => (
          <optgroup key={make} label={make}>
            {printers.map((p) => (
              <option key={p.name} value={p.name}>
                {p.make} {p.model}
              </option>
            ))}
          </optgroup>
        ))}
        <option value={ANOTHER}>{ANOTHER}…</option>
      </select>
      {own && <BedSize bed={was && "bed" in was ? was.bed : undefined} sending={sending} send={(bed) => void send({ bed })} />}
      {error && <p role="alert" className="mt-1 text-destructive text-meta">{error}</p>}
    </div>
  );
}

const SIDES = ["Width", "Depth", "Height"] as const;

/** Another printer's bed, typed: width, depth and height, mm, and Use this bed. Its plates are laid out on it, and nothing is sliced: the slicer here has no profile of it. */
function BedSize({ bed, sending, send }: { bed?: [number, number, number]; sending: boolean; send: (bed: [number, number, number]) => void }) {
  const [typed, setTyped] = useState<string[]>(() => (bed ?? []).map(String));
  const id = useId();
  const sizes = SIDES.map((_, i) => Number(typed[i]));
  const fits = sizes.every((v) => Number.isFinite(v) && v >= BED_MM.least && v <= BED_MM.most);
  const same = !!bed && sizes.every((v, i) => v === bed[i]);
  return (
    <form
      className="mt-1.5"
      onSubmit={(e) => {
        e.preventDefault();
        if (fits) send(sizes as [number, number, number]);
      }}
    >
      <div className="flex items-end gap-1.5">
        {SIDES.map((side, i) => (
          <label key={side} htmlFor={`${id}-${i}`} className="min-w-0 flex-1 text-dim text-meta">
            {side}
            <input
              id={`${id}-${i}`}
              type="number"
              inputMode="decimal"
              min={BED_MM.least}
              max={BED_MM.most}
              value={typed[i] ?? ""}
              onChange={(e) => setTyped((t) => SIDES.map((_, k) => (k === i ? e.target.value : (t[k] ?? ""))))}
              className="mt-0.5 h-control w-full rounded-md border border-border bg-surface-2 px-2 text-body text-foreground tabular-nums outline-none focus:border-border-strong"
            />
          </label>
        ))}
        <span className="pb-1.5 text-dim text-meta">mm</span>
      </div>
      <p className="mt-1 text-meta text-muted-foreground">What it prints, as its maker gives the build volume. Its plates are laid out on it, and not sliced: the slicer here has no profile of it.</p>
      <Button type="submit" size="xs" className="mt-1.5" disabled={!fits || same || sending}>
        Use this bed
      </Button>
    </form>
  );
}
