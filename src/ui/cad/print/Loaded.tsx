import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { PencilIcon, RefreshCwIcon, ShieldAlertIcon } from "lucide-react";
import { type ReactNode, useState } from "react";
import { Button } from "@platform/ui/button.tsx";
import { getJson } from "@platform/ui/fetch.ts";
import { isExternalSlot, type Loaded, type Spool, spoolWords } from "../../../cad/print/spools";
import type { BambuPrinterView } from "../../../shared/printJob";

/** Opt-in state for Bambu Lab LAN status reads reported by `/api/printer`. */
export interface PrinterOptIn {
  enabled: boolean;
  configPath?: string;
}

const SLOT_MATERIALS = ["PLA", "PETG", "TPU", "TPU for AMS", "ASA", "ABS", "PA-CF", "PC", "Generic PLA", "Generic PETG", "Bambu PLA Basic", "Bambu PETG HF"] as const;

const ACTIVE_PRINT_CODES = new Set(["RUNNING", "PAUSE", "PREPARE"]);

interface LoadedApiResponse {
  loaded?: Loaded;
  until?: number | null;
  optIn?: PrinterOptIn;
  printers?: BambuPrinterView[];
  bridgeConfigured?: boolean;
}

function activePrint(data?: LoadedApiResponse): boolean {
  const l = data?.loaded;
  const code = l && "spools" in l ? l.state?.code : undefined;
  return Boolean(code && ACTIVE_PRINT_CODES.has(code));
}

/**
 * How long the server's answer holds (`until`), measured from `dataUpdatedAt`
 * because React Query compares `dataUpdatedAt + staleTime` against `Date.now()`.
 * Active prints stay at 2 s so tab switches pick up live progress immediately.
 */
function loadedStaleTime(data: LoadedApiResponse | undefined, dataUpdatedAt: number): number {
  if (activePrint(data)) return 2_000;
  const until = data?.until;
  return typeof until === "number" ? Math.max(0, until - dataUpdatedAt) : 0;
}

/**
 * What is loaded in the printer (spools.ts), shared across the Print
 * tab, its live monitor, and the Inventory page via one React Query cache.
 * Polls automatically while a print is active (reads from the persistent MQTT
 * session in < 10 ms) and retains previous data across transient hiccups.
 */
export function useLoaded(
  enabled = true,
  printerTarget?: string,
): {
  loaded?: Loaded;
  optIn?: PrinterOptIn;
  printers: BambuPrinterView[];
  bridgeConfigured: boolean;
  isFetching: boolean;
  refresh: () => Promise<void>;
  error?: string;
  none?: true;
} {
  const queries = useQueryClient();
  const key = ["printer", printerTarget ?? ""] as const;
  const qs = printerTarget ? `?printer=${encodeURIComponent(printerTarget)}` : "";
  const asked = useQuery({
    queryKey: key,
    queryFn: () => getJson<LoadedApiResponse>(`/api/printer${qs}`),
    enabled,
    placeholderData: keepPreviousData,
    staleTime: (q) => loadedStaleTime(q.state.data, q.state.dataUpdatedAt),
    refetchInterval: (q) => (activePrint(q.state.data) ? 2_500 : false),
  });
  const refresh = async () => {
    const freshQs = new URLSearchParams({ fresh: "1" });
    if (printerTarget) freshQs.set("printer", printerTarget);
    const data = await getJson<LoadedApiResponse>(`/api/printer?${freshQs.toString()}`);
    queries.setQueryData(key, data);
  };
  return {
    loaded: asked.data?.loaded,
    optIn: asked.data?.optIn,
    printers: asked.data?.printers ?? [],
    bridgeConfigured: Boolean(asked.data?.bridgeConfigured),
    isFetching: asked.isFetching,
    refresh,
    error: asked.error?.message,
    ...(asked.data && !asked.data.loaded && !asked.data.optIn ? { none: true as const } : {}),
  };
}

/** A row per slot of the filament changer and external holder, with optional inline third-party spool declaration and RFID re-read. */
export function LoadedSpools({
  loaded,
  optIn,
  error,
  editable = false,
  showState = true,
}: {
  loaded?: Loaded;
  optIn?: PrinterOptIn;
  error?: string;
  editable?: boolean;
  showState?: boolean;
}) {
  const queries = useQueryClient();
  const [editingSlot, setEditingSlot] = useState<string | null>(null);
  const [material, setMaterial] = useState("Generic PLA");
  const [color, setColor] = useState("#1a1a1a");
  const [slotNotice, setSlotNotice] = useState<string | null>(null);

  const slotControl = useMutation({
    mutationFn: async (body: Record<string, unknown>) => {
      const r = await fetch("/api/printer/control", {
        method: "POST",
        headers: { "content-type": "application/json", "x-printer-control": "1" },
        body: JSON.stringify(body),
      });
      const data = (await r.json().catch(() => ({}))) as { ok?: boolean; message?: string; error?: string };
      if (!r.ok || data.ok === false) throw new Error(data.error ?? `slot update failed (${r.status})`);
      return data.message ?? "Updated.";
    },
    onSuccess: (msg) => {
      setSlotNotice(msg);
      setEditingSlot(null);
      void queries.invalidateQueries({ queryKey: ["printer"] });
    },
  });

  if (error) return <Line>The printer could not be read: {error}</Line>;
  if (!loaded) {
    if (optIn && !optIn.enabled) return <Line testid="printer-unavailable">LAN printer reading is off. Turn it on in Inventory to read loaded filament.</Line>;
    return <Line>Reading the printer…</Line>;
  }
  if ("unavailable" in loaded) return <Line testid="printer-unavailable">{loaded.unavailable}</Line>;
  if (!loaded.spools.length) return <Line>The printer reports no filament changer and no spool on its holder.</Line>;

  const idle = !loaded.state || loaded.state.code === "IDLE" || loaded.state.code === "FINISH" || loaded.state.code === "FAILED";

  return (
    <div>
      {showState && loaded.state && (
        <div className="space-y-1 border-border/70 border-b px-3 py-1.5 text-meta text-muted-foreground" data-testid="printer-state">
          <p>
            Printer: <span className={loaded.state.ready ? "text-success" : "text-warning"}>{loaded.state.ready ? "Ready" : loaded.state.code}</span>
            {loaded.state.progress !== undefined ? ` (${loaded.state.progress}%)` : ""}
            {loaded.state.layer !== undefined && loaded.state.totalLayers ? ` · Layer ${loaded.state.layer}/${loaded.state.totalLayers}` : ""}
            {loaded.state.temps?.nozzle !== undefined ? ` · Nozzle ${loaded.state.temps.nozzle}°C` : ""}
            {loaded.state.temps?.bed !== undefined ? ` · Bed ${loaded.state.temps.bed}°C` : ""}
          </p>
          {loaded.state.hms && loaded.state.hms.length > 0 && (
            <div className="space-y-0.5 text-destructive">
              {loaded.state.hms.map((h) => (
                <p key={h.code} className="flex items-start gap-1.5">
                  <ShieldAlertIcon className="mt-0.5 size-3.5 shrink-0" />
                  <span>
                    <span className="font-mono">{h.code}</span>: {h.message}
                  </span>
                </p>
              ))}
            </div>
          )}
        </div>
      )}
      {slotNotice && <p className="border-border/70 border-b px-3 py-1.5 text-meta text-success">{slotNotice}</p>}
      {slotControl.isError && (
        <p role="alert" className="border-border/70 border-b px-3 py-1.5 text-destructive text-meta">
          {slotControl.error.message}
        </p>
      )}
      <ul>
        {loaded.spools.map((s) => {
          const isEditing = editingSlot === s.slot;
          const label =
            s.slot === "external"
              ? "External"
              : s.slot === "external-left"
                ? "Ext Left"
                : s.slot === "external-right"
                  ? "Ext Right"
                  : `Slot ${s.slot}`;
          return (
            <li key={s.slot} className="border-border/70 border-b px-3 py-1.5 last:border-b-0" data-testid="printer-spool">
              <div className="flex min-h-7 items-center gap-2">
                <SpoolSwatch spool={s} />
                <span className="w-16 shrink-0 text-dim text-meta">{label}</span>
                <span className={s.empty ? "min-w-0 flex-1 truncate text-body text-dim" : s.unassigned ? "min-w-0 flex-1 truncate text-body text-warning" : "min-w-0 flex-1 truncate text-body text-foreground"}>
                  {spoolWords(s)}
                </span>
                {s.left !== undefined && (
                  <span className="shrink-0 font-mono text-meta text-muted-foreground" title="Left on the spool, as its tag tells the printer">
                    {s.left}%{s.remainGrams !== undefined ? ` (~${s.remainGrams} g)` : ""}
                  </span>
                )}
                {editable && idle && (
                  <div className="flex shrink-0 items-center gap-1">
                    {!isExternalSlot(s.slot) && (
                      <button
                        type="button"
                        title="Re-read AMS RFID tag"
                        disabled={slotControl.isPending}
                        onClick={() => slotControl.mutate({ action: "reread_rfid", slot: s.slot })}
                        className="inline-flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-surface-3 hover:text-foreground"
                      >
                        <RefreshCwIcon className="size-3" />
                      </button>
                    )}
                    <button
                      type="button"
                      title={s.unassigned ? "Declare third-party spool" : "Set spool material/color"}
                      disabled={slotControl.isPending}
                      onClick={() => {
                        if (isEditing) {
                          setEditingSlot(null);
                        } else {
                          setMaterial(s.preset ?? s.material ?? "Generic PLA");
                          setColor(s.color ?? "#1a1a1a");
                          setEditingSlot(s.slot);
                          setSlotNotice(null);
                        }
                      }}
                      className="inline-flex h-6 items-center gap-1 rounded px-1.5 text-meta text-muted-foreground hover:bg-surface-3 hover:text-foreground"
                    >
                      <PencilIcon className="size-3" />
                      {s.unassigned ? "Set" : ""}
                    </button>
                  </div>
                )}
              </div>
              {isEditing && (
                <div className="mt-2 flex flex-wrap items-center gap-2 rounded border border-border bg-background p-2 text-meta">
                  <select
                    aria-label="Spool material"
                    value={material}
                    onChange={(e) => setMaterial(e.target.value)}
                    className="h-7 rounded border border-border bg-surface-2 px-1.5 text-foreground"
                  >
                    {SLOT_MATERIALS.map((m) => (
                      <option key={m} value={m}>
                        {m}
                      </option>
                    ))}
                  </select>
                  <input
                    aria-label="Spool color"
                    type="color"
                    value={/^#[0-9a-f]{6}$/i.test(color) ? color : "#1a1a1a"}
                    onChange={(e) => setColor(e.target.value)}
                    className="h-7 w-9 cursor-pointer rounded border border-border bg-transparent p-0.5"
                  />
                  <Button
                    size="xs"
                    disabled={slotControl.isPending}
                    onClick={() => slotControl.mutate({ action: "set_ams_slot", slot: s.slot, material, color })}
                  >
                    Save slot
                  </Button>
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={slotControl.isPending}
                    onClick={() => slotControl.mutate({ action: "set_ams_slot", slot: s.slot, clear: true })}
                  >
                    Clear
                  </Button>
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** A spool's color, hollow for an empty slot. */
function SpoolSwatch({ spool }: { spool: Spool }) {
  return <span className="inline-block size-3.5 shrink-0 rounded-full border border-border-strong" style={spool.color ? { background: spool.color } : undefined} title={spool.color ?? (spool.empty ? "Empty" : "Color not known")} />;
}

function Line({ children, testid }: { children: ReactNode; testid?: string }) {
  return (
    <p className="px-3 py-2 text-dim text-meta" data-testid={testid}>
      {children}
    </p>
  );
}
