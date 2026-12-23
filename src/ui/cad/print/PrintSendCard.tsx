import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CameraIcon, CheckIcon, ExternalLinkIcon, LightbulbIcon, PrinterIcon, RefreshCwIcon, TriangleAlertIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { printTime } from "../../../cad/print/shared";
import { fmt } from "@platform/shared/fmt.ts";
import { BAMBU_CONNECT_DOCS_URL, type PrintDeliveryMode, type PrintJobDraft } from "../../../shared/printJob";
import { Button } from "@platform/ui/button.tsx";
import { cn } from "@platform/ui/utils.ts";

/** Trigger a `bambu-connect://` custom protocol URI without navigating away from the SPA. */
function launchProtocolUrl(url: string) {
  if (typeof document === "undefined" || !/^bambu-connect:\/\//i.test(url)) return;
  const link = document.createElement("a");
  link.href = url;
  link.style.display = "none";
  document.body.appendChild(link);
  link.click();
  link.remove();
}

/**
 * Confirmation card rendered in the conversation and Print tab for staged Bambu
 * print jobs: shows printer, plate pieces, AMS slot mapping, per-plate
 * grams/time, warnings, and supports both Bambu Connect handoff (for Cloud
 * printers) and direct LAN submission (for LAN-Only Developer Mode), with
 * one-click fallback to Bambu Connect if MQTT verification blocks direct LAN.
 */
export function PrintSendCard({ job }: { job: PrintJobDraft }) {
  const queries = useQueryClient();
  const base = `/api/session/${encodeURIComponent(job.sessionId)}/print/send`;
  const key = ["print-send", job.sessionId, job.id];
  const [plateCleared, setPlateCleared] = useState(false);
  const [selectedMode, setSelectedMode] = useState<PrintDeliveryMode | null>(null);
  const [staleError, setStaleError] = useState<string | null>(null);
  const [bedCamOpen, setBedCamOpen] = useState(false);
  const [bedCamUrl, setBedCamUrl] = useState<string | null>(null);
  const [bedCamStale, setBedCamStale] = useState(false);
  const [bedCamLoading, setBedCamLoading] = useState(false);
  const [bedCamError, setBedCamError] = useState<string | null>(null);
  const [bedCamTick, setBedCamTick] = useState(0);
  const [bedLightOn, setBedLightOn] = useState(false);

  // On-demand chamber camera preview inside the Send card so the user can visually verify the build plate is clear.
  useEffect(() => {
    if (!bedCamOpen) {
      setBedCamUrl((prev) => {
        if (prev) URL.revokeObjectURL(prev);
        return null;
      });
      setBedCamError(null);
      setBedCamLoading(false);
      return;
    }
    let cancelled = false;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | null = null;
    let currentUrl: string | null = null;
    let wantInstant = true;

    setBedCamLoading(true);
    setBedCamError(null);

    const grab = async () => {
      if (cancelled) return;
      const useInstant = wantInstant;
      wantInstant = false;
      try {
        const qs = new URLSearchParams({ stream: "1", t: String(Date.now()) });
        if (useInstant) qs.set("instant", "1");
        if (job.printerId) qs.set("printer", job.printerId);
        const r = await fetch(`/api/printer/camera?${qs.toString()}`, { signal: controller.signal, cache: "no-store" });
        if (cancelled) return;
        if (!r.ok) {
          const data = (await r.json().catch(() => ({}))) as { error?: string };
          setBedCamLoading(false);
          setBedCamError(data.error ?? `Camera unavailable (HTTP ${r.status}).`);
          return;
        }
        const stale = r.headers.get("x-camera-stale") === "1";
        const blob = await r.blob();
        if (cancelled) return;
        const nextUrl = URL.createObjectURL(blob);
        const prevUrl = currentUrl;
        currentUrl = nextUrl;
        setBedCamUrl(nextUrl);
        setBedCamStale(stale);
        if (prevUrl) URL.revokeObjectURL(prevUrl);
        setBedCamLoading(false);
        setBedCamError(null);
        if (stale) timer = setTimeout(() => void grab(), 150);
      } catch (err) {
        if (cancelled || (err instanceof DOMException && err.name === "AbortError")) return;
        setBedCamLoading(false);
        setBedCamError(err instanceof Error ? err.message : "Camera check failed.");
      }
    };

    void grab();
    return () => {
      cancelled = true;
      controller.abort();
      if (timer) clearTimeout(timer);
      if (currentUrl) URL.revokeObjectURL(currentUrl);
    };
  }, [bedCamOpen, bedCamTick, job.printerId]);

  const toggleBedLight = async () => {
    const next = !bedLightOn;
    const r = await fetch("/api/printer/control", {
      method: "POST",
      headers: { "content-type": "application/json", "x-printer-control": "1" },
      body: JSON.stringify({ action: "set_light", on: next, ...(job.printerId ? { printer: job.printerId } : {}) }),
    }).catch(() => null);
    if (r?.ok) {
      setBedLightOn(next);
      setTimeout(() => setBedCamTick((n) => n + 1), 400);
    }
  };

  const live = useQuery({
    queryKey: key,
    queryFn: async (): Promise<PrintJobDraft | null> => {
      const r = await fetch(`${base}?id=${encodeURIComponent(job.id)}`);
      if (r.status === 404) return null;
      const data = (await r.json().catch(() => ({}))) as { job?: PrintJobDraft };
      return data.job ?? null;
    },
    refetchInterval: (q) => (q.state.data?.status === "sending" ? 2000 : false),
  });

  const confirm = useMutation({
    mutationFn: async (modeOverride?: PrintDeliveryMode): Promise<PrintJobDraft> => {
      setStaleError(null);
      const mode = modeOverride ?? selectedMode ?? (live.data ?? job).mode;
      const r = await fetch(base, {
        method: "POST",
        headers: { "content-type": "application/json", "x-print-confirm": "1" },
        body: JSON.stringify({
          draftId: job.id,
          mode,
          ...(plateCleared ? { plateCleared: true } : {}),
        }),
      });
      const data = (await r.json().catch(() => ({}))) as { job?: PrintJobDraft; error?: string };
      if (r.status === 409) {
        const msg = data.error ?? "this staged print job is no longer valid — stage a fresh one";
        setStaleError(msg);
        throw new Error(msg);
      }
      if (!r.ok && !data.job) throw new Error(data.error ?? `the print API answered ${r.status}`);
      if (!data.job) throw new Error(data.error ?? "no job status returned");
      return data.job;
    },
    onSuccess: (updated) => {
      queries.setQueryData(key, updated);
      setSelectedMode(updated.mode);
      if (updated.status === "opened" && updated.connectUrl) {
        launchProtocolUrl(updated.connectUrl);
      }
      void queries.invalidateQueries({ queryKey: ["printer"] });
      void queries.invalidateQueries({ queryKey: ["print-send-list", job.sessionId] });
    },
  });

  const dismiss = useMutation({
    mutationFn: async (): Promise<PrintJobDraft | null> => {
      const r = await fetch(`${base}?id=${encodeURIComponent(job.id)}`, { method: "DELETE" });
      if (r.status === 404) return null;
      const data = (await r.json().catch(() => ({}))) as { job?: PrintJobDraft; error?: string };
      if (!r.ok) throw new Error(data.error ?? `the print API answered ${r.status}`);
      return data.job ?? null;
    },
    onSuccess: (updated) => {
      queries.setQueryData(key, updated ?? { ...job, status: "dismissed" });
      void queries.invalidateQueries({ queryKey: ["print-send-list", job.sessionId] });
    },
  });

  const current = live.data ?? job;
  const activeMode: PrintDeliveryMode = selectedMode ?? current.mode;
  // A card that already started or handed off stays visible even after the in-memory draft TTL expires.
  const settled = job.status === "sent" || job.status === "opened";
  const expired = live.data === null && !settled;
  const status = expired ? "dismissed" : current.status;
  const busy = confirm.isPending || dismiss.isPending || status === "sending";
  const grams = fmt(current.totalGrams, current.totalGrams < 10 ? 1 : 0);
  const errorMessage = staleError ?? confirm.error?.message ?? dismiss.error?.message ?? current.error;
  const needsPlateCheck = activeMode === "lan" && current.needsPlateClear;
  const canConfirm = !busy && !staleError && (!needsPlateCheck || plateCleared);
  const canSwitchMode =
    (status === "draft" || status === "failed") &&
    Number(current.connectSupported) + Number(current.lanReady) + Number(Boolean(current.bridgeConfigured)) > 1;
  const offerConnectFallback =
    status === "failed" &&
    current.mode === "lan" &&
    (current.connectSupported || Boolean(current.bridgeConfigured)) &&
    (current.errorCode === "mqtt_verification_failed" ||
      current.errorCode === "unconfirmed" ||
      current.errorCode === "auth_control_required");

  const heading =
    status === "sent"
      ? "Printing started"
      : status === "opened"
        ? "Ready in Bambu Connect"
        : status === "sending"
          ? activeMode === "connect"
            ? "Preparing for Bambu Connect…"
            : "Sending to printer…"
          : expired
            ? "Print job expired"
            : status === "dismissed"
              ? "Dismissed"
              : "Ready to print";

  return (
    <div
      data-testid="print-send-card"
      className={cn(
        "my-1.5 rounded-lg border px-3 py-2.5 text-body",
        status === "sent"
          ? "border-success/40 bg-success/5"
          : status === "opened"
            ? "border-primary/40 bg-primary/5"
            : "border-border bg-surface-2",
      )}
    >
      <div className="flex items-center gap-2">
        {status === "sent" ? (
          <CheckIcon className="size-4 shrink-0 text-success" />
        ) : status === "opened" ? (
          <ExternalLinkIcon className="size-4 shrink-0 text-primary" />
        ) : (
          <PrinterIcon className="size-4 shrink-0 text-dim" />
        )}
        <span className="min-w-0 flex-1 truncate font-medium text-foreground">{heading}</span>
        <span className="shrink-0 font-mono text-meta text-muted-foreground">
          {grams} g · {printTime(current.seconds)}
        </span>
      </div>

      <p className="mt-1 text-meta text-muted-foreground">
        {current.printer}
        {current.printerLabel ? ` (${current.printerLabel})` : ""} · Plate {current.plate}
        {current.totalPlates > 1 ? ` of ${current.totalPlates}` : ""}
        {current.pieces.length ? ` (${current.pieces.join(", ")})` : ""}
        {" · "}
        {activeMode === "connect" ? "Bambu Connect" : activeMode === "bridge" ? "FULU Bridge" : "Direct LAN"}
      </p>

      {current.preflight && (
        <p className="mt-1 font-mono text-dim text-meta">
          {[
            current.preflight.nozzleDiameters?.length ? `${current.preflight.nozzleDiameters.join("/")} mm nozzle` : "",
            current.preflight.bedType ? current.preflight.bedType.replace(/_/g, " ") : "",
            current.preflight.maxNozzleTemp ? `max ${current.preflight.maxNozzleTemp}°C` : "",
            current.preflight.maxBedTemp ? `bed ${current.preflight.maxBedTemp}°C` : "",
          ]
            .filter(Boolean)
            .join(" · ")}
        </p>
      )}

      <ul className="mt-2 space-y-1">
        {current.slots.map((sl) => (
          <li key={`${sl.filamentIndex}-${sl.slot}`} className="flex items-center gap-2 text-meta text-foreground">
            <span
              className="inline-block size-3 shrink-0 rounded-full border border-border-strong"
              style={sl.spoolColor ?? sl.color ? { background: sl.spoolColor ?? sl.color ?? undefined } : undefined}
            />
            <span className="font-medium">
              {sl.slot === "external" ? "External" : sl.slot === "auto" ? `T${sl.filamentIndex + 1}` : `Slot ${sl.slot}`}
            </span>
            <span className="min-w-0 flex-1 truncate text-muted-foreground">
              {sl.slot === "auto" ? `${sl.material} · ${sl.spoolLabel}` : `${sl.spoolLabel} → ${sl.material}`}
            </span>
            <span className="shrink-0 font-mono text-muted-foreground">
              {fmt(sl.grams, sl.grams < 10 ? 1 : 0)} g{sl.remainGrams !== undefined ? ` / ~${sl.remainGrams} g left` : ""}
            </span>
          </li>
        ))}
      </ul>

      {current.warnings.length > 0 && (
        <div className="mt-2 space-y-1">
          {current.warnings.map((w, i) => (
            <p key={`${i}-${w}`} className="flex items-start gap-1.5 text-meta text-warning">
              <TriangleAlertIcon className="mt-0.5 size-3.5 shrink-0" />
              <span>{w}</span>
            </p>
          ))}
        </div>
      )}

      {errorMessage && (
        <p role="alert" className="mt-2 text-destructive text-meta">
          {errorMessage}
        </p>
      )}

      {status === "opened" && current.connectUrl?.startsWith("bambu-connect://") && (
        <div className="mt-2.5 space-y-1.5" data-testid="print-send-connect-ready">
          <p className="text-meta text-muted-foreground">
            Confirm the printer and AMS slots in Bambu Connect to start printing.
            {!current.connectInstalled && (
              <>
                {" "}
                <a
                  href={BAMBU_CONNECT_DOCS_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-foreground underline underline-offset-2"
                >
                  Download Bambu Connect
                </a>
                .
              </>
            )}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <a
              href={current.connectUrl}
              data-testid="print-send-open-connect"
              className="inline-flex h-7 items-center gap-1.5 rounded-md bg-primary px-2.5 font-medium text-meta text-primary-foreground hover:bg-primary-strong"
            >
              <ExternalLinkIcon className="size-3.5" />
              Open in Bambu Connect
            </a>
            <Button size="xs" variant="outline" disabled={busy} onClick={() => dismiss.mutate()} data-testid="print-send-dismiss">
              Done
            </Button>
          </div>
        </div>
      )}

      {(status === "draft" || status === "failed") && !expired && !staleError && (
        <div className="mt-2.5 space-y-2">
          {canSwitchMode && !offerConnectFallback && (
            <div className="flex flex-wrap items-center gap-1.5 text-meta">
              <span className="text-muted-foreground">Via:</span>
              {current.connectSupported && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setSelectedMode("connect")}
                  data-testid="print-send-mode-connect"
                  className={cn(
                    "rounded border px-2 py-0.5 text-meta",
                    activeMode === "connect"
                      ? "border-primary bg-primary/15 font-medium text-foreground"
                      : "border-border bg-background text-muted-foreground hover:text-foreground",
                  )}
                >
                  Bambu Connect
                </button>
              )}
              {current.lanReady && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setSelectedMode("lan")}
                  data-testid="print-send-mode-lan"
                  className={cn(
                    "rounded border px-2 py-0.5 text-meta",
                    activeMode === "lan"
                      ? "border-primary bg-primary/15 font-medium text-foreground"
                      : "border-border bg-background text-muted-foreground hover:text-foreground",
                  )}
                >
                  Direct LAN (Dev)
                </button>
              )}
              {current.bridgeConfigured && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setSelectedMode("bridge")}
                  data-testid="print-send-mode-bridge"
                  className={cn(
                    "rounded border px-2 py-0.5 text-meta",
                    activeMode === "bridge"
                      ? "border-primary bg-primary/15 font-medium text-foreground"
                      : "border-border bg-background text-muted-foreground hover:text-foreground",
                  )}
                >
                  FULU Bridge
                </button>
              )}
            </div>
          )}

          {needsPlateCheck && (
            <div className="space-y-2 rounded border border-warning/35 bg-warning/5 p-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label className="flex cursor-pointer items-center gap-2 text-meta text-foreground">
                  <input
                    type="checkbox"
                    checked={plateCleared}
                    onChange={(e) => setPlateCleared(e.target.checked)}
                    data-testid="print-send-plate-clear"
                    className="size-3.5 rounded border-border"
                  />
                  <span>Build plate is clear (last job: {current.printerStateCode ?? "FINISH"})</span>
                </label>
                {activeMode === "lan" && (
                  <Button
                    size="xs"
                    variant="outline"
                    type="button"
                    onClick={() => setBedCamOpen((v) => !v)}
                    data-testid="print-send-bed-camera"
                  >
                    <CameraIcon className="size-3" /> {bedCamOpen ? "Hide bed" : "Check bed"}
                  </Button>
                )}
              </div>
              {bedCamOpen && (
                <div className="relative flex min-h-32 items-center justify-center overflow-hidden rounded border border-border bg-black/90">
                  {bedCamError ? (
                    <p className="p-2 text-meta text-warning">{bedCamError}</p>
                  ) : bedCamUrl ? (
                    <>
                      <img src={bedCamUrl} alt="Build plate check camera" className="block max-h-44 w-full object-contain" />
                      <span className="pointer-events-none absolute top-1.5 left-1.5 rounded bg-black/65 px-1.5 py-0.5 font-mono text-[10px] text-white/90">
                        {bedCamStale ? "UPDATING…" : "LIVE BED CHECK"}
                      </span>
                      <div className="absolute top-1.5 right-1.5 flex items-center gap-1">
                        <button
                          type="button"
                          title={bedLightOn ? "Turn light off" : "Turn light on"}
                          onClick={() => void toggleBedLight()}
                          className={cn(
                            "inline-flex size-6 items-center justify-center rounded bg-black/65 hover:bg-black/85",
                            bedLightOn ? "text-warning" : "text-white/80 hover:text-white",
                          )}
                        >
                          <LightbulbIcon className="size-3.5" />
                        </button>
                        <button
                          type="button"
                          title="Refresh bed snapshot"
                          onClick={() => setBedCamTick((n) => n + 1)}
                          className="inline-flex size-6 items-center justify-center rounded bg-black/65 text-white/80 hover:bg-black/85 hover:text-white"
                        >
                          <RefreshCwIcon className="size-3.5" />
                        </button>
                      </div>
                    </>
                  ) : (
                    <div className="flex items-center gap-2 p-3 text-meta text-muted-foreground">
                      <RefreshCwIcon className={cn("size-3.5", bedCamLoading && "animate-spin")} />
                      <span>Checking build plate camera…</span>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2">
            {offerConnectFallback ? (
              <>
                {current.connectSupported && (
                  <Button
                    size="xs"
                    disabled={busy}
                    onClick={() => confirm.mutate("connect")}
                    data-testid="print-send-fallback-connect"
                  >
                    Send via Bambu Connect
                  </Button>
                )}
                {current.bridgeConfigured && (
                  <Button
                    size="xs"
                    variant={current.connectSupported ? "outline" : "default"}
                    disabled={busy}
                    onClick={() => confirm.mutate("bridge")}
                    data-testid="print-send-fallback-bridge"
                  >
                    Send via FULU Bridge
                  </Button>
                )}
                <Button
                  size="xs"
                  variant="outline"
                  disabled={!canConfirm}
                  onClick={() => confirm.mutate("lan")}
                  data-testid="print-send-confirm"
                >
                  Retry Direct LAN
                </Button>
              </>
            ) : (
              <Button size="xs" disabled={!canConfirm} onClick={() => confirm.mutate(activeMode)} data-testid="print-send-confirm">
                {activeMode === "connect"
                  ? status === "failed"
                    ? "Retry Bambu Connect"
                    : "Send via Bambu Connect"
                  : activeMode === "bridge"
                    ? status === "failed"
                      ? "Retry FULU Bridge"
                      : "Send via FULU Bridge"
                    : status === "failed"
                      ? "Retry Direct LAN"
                      : "Send to printer"}
              </Button>
            )}
            <Button size="xs" variant="outline" disabled={busy} onClick={() => dismiss.mutate()} data-testid="print-send-dismiss">
              Dismiss
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
