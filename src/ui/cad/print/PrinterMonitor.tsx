import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  BellIcon,
  BellRingIcon,
  CameraIcon,
  CameraOffIcon,
  DownloadIcon,
  LightbulbIcon,
  Maximize2Icon,
  MessageSquareIcon,
  PauseIcon,
  PlayIcon,
  RefreshCwIcon,
  ShieldAlertIcon,
  SkipForwardIcon,
  SquareIcon,
  ThermometerIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "@platform/ui/button.tsx";
import { getJson } from "@platform/ui/fetch.ts";
import { cn } from "@platform/ui/utils.ts";
import type { Loaded } from "../../../cad/print/spools";
import {
  type PlateObjectInfo,
  PRINT_SPEED_MODES,
  type PrintSpeedMode,
} from "../../../shared/printJob";
import type { Ask } from "../../workbench/rail";
import { useLoaded } from "./Loaded";

/**
 * Live post-send Bambu printer monitor rendered in the Print tab: shows
 * progress, layers, ETA, single- or dual-nozzle temps, decoded HMS alerts with
 * Clear and Diagnose-in-chat actions, Pause / Resume / Cancel / Speed /
 * Skip-object controls, chamber light toggle, optional finish/fault desktop
 * alerts, and an instant-feel chamber camera viewer with expandable lightbox.
 */

const SPEED_FROM_LEVEL: Record<number, PrintSpeedMode> = {
  1: "silent",
  2: "standard",
  3: "sport",
  4: "ludicrous",
};

const ACTIVE_STATES = new Set(["RUNNING", "PAUSE", "PREPARE"]);

/** Whether the printer is at what the person should see before anything else: a print under way, paused or failed, or an alert of its own. */
export function atWork(loaded: Loaded | undefined): boolean {
  const state = loaded && "spools" in loaded ? loaded.state : undefined;
  return !!state && (ACTIVE_STATES.has(state.code) || state.code === "FAILED" || !!state.hms?.length);
}

async function postControl(body: Record<string, unknown>): Promise<{ ok: boolean; message?: string; error?: string }> {
  const r = await fetch("/api/printer/control", {
    method: "POST",
    headers: { "content-type": "application/json", "x-printer-control": "1" },
    body: JSON.stringify(body),
  });
  const data = (await r.json().catch(() => ({}))) as { ok?: boolean; message?: string; error?: string };
  if (!r.ok || data.ok === false) throw new Error(data.error ?? `printer control failed (${r.status})`);
  return { ok: true, message: data.message };
}

export function PrinterMonitor({
  sessionId,
  title,
  plate,
  printerTarget,
  enabled,
  prominent = false,
  onAsk,
  busy = false,
}: {
  sessionId: string;
  title?: string;
  plate: number;
  printerTarget?: string;
  enabled: boolean;
  prominent?: boolean;
  onAsk?: (a: Ask) => void;
  busy?: boolean;
}) {
  const queries = useQueryClient();
  const [cameraOpen, setCameraOpen] = useState(false);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [cameraUrl, setCameraUrl] = useState<string | null>(null);
  const [cameraStale, setCameraStale] = useState(false);
  const [cameraLoading, setCameraLoading] = useState(false);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [cameraRetry, setCameraRetry] = useState(0);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [skipOpen, setSkipOpen] = useState(false);
  const [selectedSkipIds, setSelectedSkipIds] = useState<number[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  const [lightOptimistic, setLightOptimistic] = useState<boolean | null>(null);
  const [notifyArmed, setNotifyArmed] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  const live = useLoaded(enabled, printerTarget);
  // Retain the last known valid printer snapshot so a transient network hiccup never makes the monitor vanish.
  const lastGoodRef = useRef<Extract<Loaded, { spools: unknown }> | undefined>(undefined);
  const liveGood = live.loaded && "spools" in live.loaded ? live.loaded : undefined;
  if (liveGood) lastGoodRef.current = liveGood;
  const loaded = liveGood ?? lastGoodRef.current;
  const staleWarning = live.loaded && "unavailable" in live.loaded ? live.loaded.unavailable : live.error ?? null;
  const state = loaded?.state;
  const active = Boolean(state && ACTIVE_STATES.has(state.code));
  const serial = loaded?.serial;
  const lightOn = lightOptimistic ?? state?.chamberLightOn ?? false;

  // Clear optimistic light override once live telemetry echoes back.
  useEffect(() => {
    if (state?.chamberLightOn !== undefined) setLightOptimistic(null);
  }, [state?.chamberLightOn]);

  // Fire an optional browser Notification when an active job finishes, stops, or raises a new HMS alert.
  const prevRef = useRef<{ code?: string; hmsKey?: string }>({});
  useEffect(() => {
    if (!state) return;
    const hmsKey = (state.hms ?? []).map((h) => h.code).join(",");
    const prev = prevRef.current;
    prevRef.current = { code: state.code, hmsKey };
    if (!notifyArmed || typeof Notification === "undefined" || Notification.permission !== "granted") return;
    const printerLabel = loaded?.printerName ?? loaded?.model ?? "Bambu printer";
    if (prev.code && ACTIVE_STATES.has(prev.code) && (state.code === "FINISH" || state.code === "FAILED")) {
      new Notification(state.code === "FINISH" ? `${printerLabel}: print finished` : `${printerLabel}: print stopped`, {
        body: state.job ?? title ?? "Check the build plate.",
      });
    } else if (hmsKey && hmsKey !== prev.hmsKey && state.hms?.[0]) {
      new Notification(`${printerLabel}: HMS alert`, {
        body: `${state.hms[0].code}: ${state.hms[0].message}`,
      });
    }
  }, [loaded?.model, loaded?.printerName, notifyArmed, state, title]);

  // Close lightbox on Escape key.
  useEffect(() => {
    if (!lightboxOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setLightboxOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [lightboxOpen]);

  // Fetch camera frames sequentially while open: grabs the initial frame immediately (`instant=1`), then upgrades seamlessly to live.
  useEffect(() => {
    if (!cameraOpen) {
      setLightboxOpen(false);
      setCameraUrl((prev) => {
        if (prev) URL.revokeObjectURL(prev);
        return null;
      });
      setCameraStale(false);
      setCameraLoading(false);
      setCameraError(null);
      return;
    }

    let cancelled = false;
    let activeController: AbortController | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let currentUrl: string | null = null;
    let wantInstant = true;

    setCameraLoading(true);
    setCameraError(null);

    const fetchFrame = async () => {
      if (cancelled) return;
      const controller = new AbortController();
      activeController = controller;
      const useInstant = wantInstant;
      wantInstant = false;
      try {
        const qs = new URLSearchParams({ stream: "1", t: String(Date.now()) });
        if (useInstant) qs.set("instant", "1");
        if (printerTarget) qs.set("printer", printerTarget);
        const res = await fetch(`/api/printer/camera?${qs.toString()}`, {
          signal: controller.signal,
          cache: "no-store",
        });
        if (cancelled) return;
        if (!res.ok) {
          const data = (await res.json().catch(() => ({}))) as { error?: string };
          setCameraLoading(false);
          setCameraError(
            data.error ??
              (state?.rtspEnabled === false
                ? "LAN Liveview is disabled on this printer — enable LAN Only Liveview on the printer touchscreen."
                : `Chamber camera unavailable (HTTP ${res.status}).`),
          );
          return;
        }
        const stale = res.headers.get("x-camera-stale") === "1";
        const blob = await res.blob();
        if (cancelled) return;
        const nextUrl = URL.createObjectURL(blob);
        const prevUrl = currentUrl;
        currentUrl = nextUrl;
        setCameraUrl(nextUrl);
        setCameraStale(stale);
        if (prevUrl) URL.revokeObjectURL(prevUrl);
        setCameraLoading(false);
        setCameraError(null);
        // When showing a cached initial frame, immediately request the fresh live frame instead of waiting 2.5 s.
        timer = setTimeout(() => void fetchFrame(), stale ? 150 : 2500);
      } catch (err) {
        if (cancelled || (err instanceof DOMException && err.name === "AbortError")) return;
        setCameraLoading(false);
        setCameraError(err instanceof Error ? err.message : "Chamber camera request failed.");
      }
    };

    void fetchFrame();
    return () => {
      cancelled = true;
      activeController?.abort();
      if (timer) clearTimeout(timer);
      if (currentUrl) URL.revokeObjectURL(currentUrl);
      if (serial) void fetch(`/api/printer/camera?serial=${encodeURIComponent(serial)}`, { method: "DELETE" }).catch(() => {});
    };
  }, [cameraOpen, cameraRetry, printerTarget, serial, state?.rtspEnabled]);

  const plateObjects = useQuery({
    queryKey: ["print-objects", sessionId, plate],
    queryFn: () => getJson<{ objects: PlateObjectInfo[] }>(`/api/session/${encodeURIComponent(sessionId)}/print/objects?plate=${plate}`),
    enabled: skipOpen && active,
  });

  const control = useMutation({
    mutationFn: (payload: Record<string, unknown>) =>
      postControl({ ...payload, ...(printerTarget ? { printer: printerTarget } : {}) }),
    onMutate: (vars) => {
      if (vars.action === "set_light" && typeof vars.on === "boolean") {
        setLightOptimistic(vars.on);
      }
    },
    onSuccess: (res, vars) => {
      if (vars.action === "set_light" && typeof vars.on === "boolean") {
        setLightOptimistic(vars.on);
        // Patch the shared printer cache directly so toggling the light never triggers a full refetch or flicker.
        queries.setQueryData(
          ["printer", printerTarget ?? ""],
          (prev: { loaded?: Loaded } | undefined) => {
            if (!prev?.loaded || !("spools" in prev.loaded) || !prev.loaded.state) return prev;
            return {
              ...prev,
              loaded: {
                ...prev.loaded,
                state: { ...prev.loaded.state, chamberLightOn: vars.on as boolean },
              },
            };
          },
        );
      } else {
        void queries.invalidateQueries({ queryKey: ["printer"] });
        void queries.invalidateQueries({ queryKey: ["print-send-list", sessionId] });
      }
      setNotice(res.message ?? "Command sent.");
      setConfirmCancel(false);
      setSelectedSkipIds([]);
    },
    onError: (_err, vars) => {
      if (vars.action === "set_light") setLightOptimistic(null);
      setNotice(null);
    },
  });

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await live.refresh();
    } finally {
      setRefreshing(false);
    }
  };

  if (!enabled || !loaded || !state) return null;

  const currentSpeed: PrintSpeedMode = (state.speedLevel && SPEED_FROM_LEVEL[state.speedLevel]) || "standard";
  const skippedSet = new Set(state.skippedObjects ?? []);
  const statusLabel =
    state.code === "RUNNING"
      ? "Printing"
      : state.code === "PAUSE"
        ? "Paused"
        : state.code === "PREPARE"
          ? "Preparing"
          : state.code === "FINISH"
            ? "Finished"
            : state.code === "FAILED"
              ? "Stopped"
              : state.code === "IDLE"
                ? "Ready"
                : state.code;

  const toggleNotify = async () => {
    if (notifyArmed) {
      setNotifyArmed(false);
      return;
    }
    if (typeof Notification === "undefined") {
      setNotice("Browser notifications are not supported in this window.");
      return;
    }
    const perm = Notification.permission === "granted" ? "granted" : await Notification.requestPermission();
    if (perm === "granted") {
      setNotifyArmed(true);
      setNotice("Alerts enabled for print finish and HMS faults.");
    } else {
      setNotice("Notification permission was not granted.");
    }
  };

  const inspectInChat = (focusHms?: { code: string; message: string }) => {
    if (!onAsk) return;
    const printerDesc = loaded.printerName ?? loaded.model ?? "Bambu printer";
    const partLabel = title ? `"${title}"` : "the current part";
    const layerText = state.layer !== undefined && state.totalLayers ? `layer ${state.layer}/${state.totalLayers}` : statusLabel.toLowerCase();
    const tempText = [
      state.temps?.nozzle !== undefined ? `nozzle ${state.temps.nozzle}°C` : "",
      state.temps?.bed !== undefined ? `bed ${state.temps.bed}°C` : "",
    ]
      .filter(Boolean)
      .join(", ");
    const words = focusHms
      ? `My ${printerDesc} raised HMS alert ${focusHms.code} (${focusHms.message}) during ${partLabel} (${layerText}${tempText ? `, ${tempText}` : ""}). Check printer_status and printer_camera, explain what went wrong, and tell me whether to clear the fault, skip an object, or adjust the CAD/print settings.`
      : `Inspect my live print of ${partLabel} on ${printerDesc} (${layerText}${tempText ? `, ${tempText}` : ""}) using printer_camera and printer_status. Check for bed adhesion, lifting, stringing, or detached parts — tell me if I should skip an object, change print speed, or tweak the CAD model/print settings for the next run.`;
    setLightboxOpen(false);
    onAsk({ words });
  };

  const downloadSnapshot = () => {
    if (!cameraUrl) return;
    const a = document.createElement("a");
    a.href = cameraUrl;
    a.download = `${(loaded.model ?? "bambu").toLowerCase().replace(/\s+/g, "-")}-camera-${Date.now()}.jpg`;
    document.body.appendChild(a);
    a.click();
    a.remove();
  };

  return (
    <>
      <div
        data-testid="printer-monitor"
        className={cn(
          "space-y-2 rounded-md border p-2.5 text-meta",
          prominent ? "border-primary/40 bg-primary/5" : "border-border bg-surface-2",
        )}
      >
        <div className="flex items-center gap-1.5">
          <span
            className={cn(
              "inline-block size-2 shrink-0 rounded-full",
              state.code === "RUNNING" || state.code === "PREPARE"
                ? "bg-primary"
                : state.code === "PAUSE"
                  ? "bg-warning"
                  : state.hms?.length || state.code === "FAILED"
                    ? "bg-destructive"
                    : "bg-success",
            )}
          />
          <span className="min-w-0 flex-1 truncate font-medium text-foreground">
            {loaded.printerName ?? loaded.model ?? "Bambu printer"} · {statusLabel}
            {state.progress !== undefined ? ` ${state.progress}%` : ""}
            {state.needsPlateClear && !active ? <span className="ml-1.5 font-normal text-muted-foreground">(clear plate)</span> : null}
          </span>
          {active && (
            <button
              type="button"
              title={notifyArmed ? "Disable finish & fault alerts" : "Notify when print finishes or faults"}
              onClick={() => void toggleNotify()}
              data-testid="printer-notify-toggle"
              className={cn(
                "inline-flex size-6 items-center justify-center rounded hover:bg-surface-3",
                notifyArmed ? "text-primary" : "text-muted-foreground hover:text-foreground",
              )}
            >
              {notifyArmed ? <BellRingIcon className="size-3.5" /> : <BellIcon className="size-3.5" />}
            </button>
          )}
          <button
            type="button"
            title={lightOn ? "Turn chamber light off" : "Turn chamber light on"}
            disabled={control.isPending}
            onClick={() => control.mutate({ action: "set_light", on: !lightOn })}
            data-testid="printer-light-toggle"
            className={cn(
              "inline-flex size-6 items-center justify-center rounded hover:bg-surface-3",
              lightOn ? "text-warning" : "text-muted-foreground hover:text-foreground",
            )}
          >
            <LightbulbIcon className="size-3.5" />
          </button>
          <button
            type="button"
            title="Refresh printer status"
            disabled={live.isFetching || refreshing}
            onClick={() => void handleRefresh()}
            className="inline-flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-surface-3 hover:text-foreground"
          >
            <RefreshCwIcon className={cn("size-3.5", (live.isFetching || refreshing) && "animate-spin")} />
          </button>
        </div>

        {staleWarning && (
          <p className="text-warning">
            Connection hiccup: {staleWarning}
          </p>
        )}

        {active && state.progress !== undefined && (
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-surface-3">
            <div className="h-full bg-primary transition-all" style={{ width: `${Math.min(100, Math.max(0, state.progress))}%` }} />
          </div>
        )}

        {(state.job || state.layer !== undefined || state.remainingMin !== undefined) && (
          <p className="truncate text-muted-foreground">
            {[
              state.job,
              state.layer !== undefined && state.totalLayers ? `Layer ${state.layer}/${state.totalLayers}` : "",
              state.remainingMin !== undefined ? `~${state.remainingMin}m left` : "",
            ]
              .filter(Boolean)
              .join(" · ")}
          </p>
        )}

        {state.temps && (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-muted-foreground">
            <ThermometerIcon className="size-3.5 shrink-0 text-dim" />
            {state.temps.nozzles?.length ? (
              state.temps.nozzles.map((n) => (
                <span key={n.id} className={n.active ? "text-foreground" : undefined}>
                  {n.role === "main" ? "R" : "L"} {n.actual ?? "?"}°/{n.target ?? 0}°
                </span>
              ))
            ) : state.temps.nozzle !== undefined ? (
              <span>
                Nozzle {state.temps.nozzle}°/{state.temps.nozzleTarget ?? 0}°
              </span>
            ) : null}
            {state.temps.bed !== undefined && (
              <span>
                Bed {state.temps.bed}°/{state.temps.bedTarget ?? 0}°
              </span>
            )}
            {state.temps.chamber !== undefined && (
              <span>
                Chamber {state.temps.chamber}°{state.temps.chamberTarget ? `/${state.temps.chamberTarget}°` : ""}
              </span>
            )}
          </div>
        )}

        {state.hms && state.hms.length > 0 && (
          <div className="space-y-1.5 rounded border border-destructive/40 bg-destructive/10 p-2" data-testid="printer-hms-alerts">
            {state.hms.map((h) => (
              <div key={h.code} className="flex items-start gap-1.5 text-destructive">
                <ShieldAlertIcon className="mt-0.5 size-3.5 shrink-0" />
                <div className="min-w-0 flex-1">
                  <span className="font-mono font-medium">{h.code}</span>{" "}
                  <span className="uppercase opacity-75">[{h.severity}]</span>: {h.message}
                </div>
              </div>
            ))}
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                size="xs"
                variant="outline"
                disabled={control.isPending}
                onClick={() => control.mutate({ action: "clear_hms" })}
                data-testid="printer-clear-hms"
              >
                Clear HMS error
              </Button>
              {onAsk && state.hms[0] && (
                <Button
                  size="xs"
                  variant="outline"
                  disabled={busy}
                  onClick={() => inspectInChat(state.hms![0])}
                  data-testid="printer-diagnose-hms"
                >
                  <MessageSquareIcon className="size-3" /> Diagnose in chat
                </Button>
              )}
            </div>
          </div>
        )}

        <div className="flex flex-wrap items-center gap-1.5">
          {state.code === "RUNNING" && (
            <Button size="xs" variant="outline" disabled={control.isPending} onClick={() => control.mutate({ action: "pause" })} data-testid="printer-pause">
              <PauseIcon className="size-3" /> Pause
            </Button>
          )}
          {state.code === "PAUSE" && (
            <Button size="xs" disabled={control.isPending} onClick={() => control.mutate({ action: "resume" })} data-testid="printer-resume">
              <PlayIcon className="size-3" /> Resume
            </Button>
          )}
          {active && !confirmCancel && (
            <Button size="xs" variant="outline" disabled={control.isPending} onClick={() => setConfirmCancel(true)} data-testid="printer-cancel-ask">
              <SquareIcon className="size-3" /> Cancel
            </Button>
          )}
          {active && confirmCancel && (
            <>
              <Button size="xs" variant="destructive" disabled={control.isPending} onClick={() => control.mutate({ action: "cancel" })} data-testid="printer-cancel-confirm">
                Confirm stop
              </Button>
              <Button size="xs" variant="outline" disabled={control.isPending} onClick={() => setConfirmCancel(false)}>
                Keep printing
              </Button>
            </>
          )}
          {active && (
            <select
              aria-label="Print speed"
              data-testid="printer-speed"
              value={currentSpeed}
              disabled={control.isPending}
              onChange={(e) => control.mutate({ action: "set_speed", speed: e.target.value as PrintSpeedMode })}
              className="h-6 rounded border border-border bg-background px-1.5 text-meta text-foreground"
            >
              {PRINT_SPEED_MODES.map((m) => (
                <option key={m} value={m}>
                  {m[0]!.toUpperCase() + m.slice(1)}
                </option>
              ))}
            </select>
          )}
          {(state.code === "RUNNING" || state.code === "PAUSE") && (
            <Button size="xs" variant="outline" disabled={control.isPending} onClick={() => setSkipOpen((v) => !v)} data-testid="printer-skip-toggle">
              <SkipForwardIcon className="size-3" /> Skip object
            </Button>
          )}
          <Button size="xs" variant="outline" onClick={() => setCameraOpen((v) => !v)} data-testid="printer-camera-toggle">
            {cameraOpen ? <CameraOffIcon className="size-3" /> : <CameraIcon className="size-3" />}
            {cameraOpen ? "Hide camera" : "Camera"}
          </Button>
          {onAsk && (cameraOpen || active || state.code === "FAILED") && (
            <Button size="xs" variant="outline" disabled={busy} onClick={() => inspectInChat()} data-testid="printer-inspect-chat">
              <MessageSquareIcon className="size-3" /> Inspect in chat
            </Button>
          )}
        </div>

        {skipOpen && active && (
          <div className="space-y-1.5 rounded border border-border bg-background p-2" data-testid="printer-skip-panel">
            <p className="font-medium text-foreground">Skip failed objects on plate {plate}</p>
            {plateObjects.isLoading && <p className="text-muted-foreground">Reading plate object IDs…</p>}
            {plateObjects.error && <p className="text-destructive">{plateObjects.error.message}</p>}
            {plateObjects.data && plateObjects.data.objects.length === 0 && (
              <p className="text-muted-foreground">No individual object IDs were reported for this plate.</p>
            )}
            {plateObjects.data && plateObjects.data.objects.length > 0 && (
              <>
                <div className="max-h-32 space-y-1 overflow-y-auto">
                  {plateObjects.data.objects.map((obj) => {
                    const already = skippedSet.has(obj.id);
                    const checked = selectedSkipIds.includes(obj.id);
                    return (
                      <label key={obj.id} className="flex cursor-pointer items-center gap-2 text-foreground">
                        <input
                          type="checkbox"
                          disabled={already || control.isPending}
                          checked={already || checked}
                          onChange={(e) =>
                            setSelectedSkipIds((prev) =>
                              e.target.checked ? [...prev, obj.id] : prev.filter((id) => id !== obj.id),
                            )
                          }
                        />
                        <span className={cn("truncate", already && "line-through opacity-60")}>
                          {obj.name} <span className="font-mono text-dim">#{obj.id}</span>
                          {already ? " (skipped)" : ""}
                        </span>
                      </label>
                    );
                  })}
                </div>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={control.isPending || selectedSkipIds.length === 0}
                  onClick={() => control.mutate({ action: "skip_objects", objectIds: selectedSkipIds })}
                  data-testid="printer-skip-submit"
                >
                  Skip selected ({selectedSkipIds.length})
                </Button>
              </>
            )}
          </div>
        )}

        {cameraOpen && (
          <div
            className="group relative flex min-h-40 items-center justify-center overflow-hidden rounded border border-border bg-black/90"
            data-testid="printer-camera-view"
          >
            {cameraError ? (
              <div className="space-y-2 p-3 text-center">
                <p className="text-warning">{cameraError}</p>
                <Button size="xs" variant="outline" onClick={() => setCameraRetry((n) => n + 1)}>
                  Retry
                </Button>
              </div>
            ) : cameraUrl ? (
              <>
                <img
                  src={cameraUrl}
                  alt="Printer chamber camera"
                  onClick={() => setLightboxOpen(true)}
                  className="block max-h-56 w-full cursor-zoom-in object-contain"
                />
                <span
                  className={cn(
                    "pointer-events-none absolute top-1.5 left-1.5 flex items-center gap-1 rounded px-1.5 py-0.5 font-mono text-[10px]",
                    cameraStale ? "bg-black/75 text-warning" : "bg-black/65 text-white/90",
                  )}
                >
                  <span className={cn("inline-block size-1.5 rounded-full", cameraStale ? "bg-warning animate-pulse" : "bg-success")} />
                  {cameraStale ? "UPDATING…" : "LIVE"}
                </span>
                <div className="absolute top-1.5 right-1.5 flex items-center gap-1 opacity-90 transition-opacity group-hover:opacity-100">
                  <button
                    type="button"
                    title={lightOn ? "Turn chamber light off" : "Turn chamber light on"}
                    disabled={control.isPending}
                    onClick={() => control.mutate({ action: "set_light", on: !lightOn })}
                    className={cn(
                      "inline-flex size-6 items-center justify-center rounded bg-black/65 hover:bg-black/85",
                      lightOn ? "text-warning" : "text-white/80 hover:text-white",
                    )}
                  >
                    <LightbulbIcon className="size-3.5" />
                  </button>
                  <button
                    type="button"
                    title="Expand camera view"
                    onClick={() => setLightboxOpen(true)}
                    data-testid="printer-camera-expand"
                    className="inline-flex size-6 items-center justify-center rounded bg-black/65 text-white/80 hover:bg-black/85 hover:text-white"
                  >
                    <Maximize2Icon className="size-3.5" />
                  </button>
                </div>
              </>
            ) : (
              <div className="flex items-center gap-2 p-4 text-muted-foreground">
                <RefreshCwIcon className={cn("size-3.5", cameraLoading && "animate-spin")} />
                <span>Connecting to chamber camera…</span>
              </div>
            )}
          </div>
        )}

        {control.isError && (
          <p role="alert" className="text-destructive">
            {control.error.message}
          </p>
        )}
        {notice && !control.isError && <p className="text-success">{notice}</p>}
      </div>

      {lightboxOpen && cameraUrl && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Chamber camera"
          data-testid="printer-camera-lightbox"
          onClick={() => setLightboxOpen(false)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4 backdrop-blur-xs"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="flex max-h-[92vh] w-full max-w-4xl flex-col overflow-hidden rounded-lg border border-border bg-surface-1 shadow-2xl"
          >
            <div className="flex flex-wrap items-center justify-between gap-2 border-border border-b px-3 py-2 text-meta">
              <div className="flex items-center gap-2">
                <span className={cn("inline-block size-2 rounded-full", cameraStale ? "bg-warning animate-pulse" : "bg-success")} />
                <span className="font-medium text-foreground">
                  {loaded.printerName ?? loaded.model ?? "Bambu printer"} · {statusLabel}
                  {state.progress !== undefined ? ` ${state.progress}%` : ""}
                </span>
                {state.layer !== undefined && state.totalLayers ? (
                  <span className="text-muted-foreground">
                    Layer {state.layer}/{state.totalLayers}
                  </span>
                ) : null}
                {state.temps?.nozzle !== undefined && (
                  <span className="font-mono text-muted-foreground">
                    Nozzle {state.temps.nozzle}°/{state.temps.nozzleTarget ?? 0}°
                    {state.temps.bed !== undefined ? ` · Bed ${state.temps.bed}°/${state.temps.bedTarget ?? 0}°` : ""}
                  </span>
                )}
              </div>
              <div className="flex items-center gap-1.5">
                <Button
                  size="xs"
                  variant="outline"
                  disabled={control.isPending}
                  onClick={() => control.mutate({ action: "set_light", on: !lightOn })}
                >
                  <LightbulbIcon className={cn("size-3", lightOn && "text-warning")} />
                  {lightOn ? "Light on" : "Light off"}
                </Button>
                {onAsk && (
                  <Button size="xs" variant="outline" disabled={busy} onClick={() => inspectInChat()}>
                    <MessageSquareIcon className="size-3" /> Inspect in chat
                  </Button>
                )}
                <Button size="xs" variant="outline" onClick={downloadSnapshot}>
                  <DownloadIcon className="size-3" /> Save JPEG
                </Button>
                <button
                  type="button"
                  aria-label="Close camera"
                  onClick={() => setLightboxOpen(false)}
                  className="inline-flex size-7 items-center justify-center rounded text-muted-foreground hover:bg-surface-3 hover:text-foreground"
                >
                  <XIcon className="size-4" />
                </button>
              </div>
            </div>
            <div className="flex min-h-0 flex-1 items-center justify-center bg-black p-2">
              <img src={cameraUrl} alt="Printer chamber camera full size" className="max-h-[76vh] w-full object-contain" />
            </div>
          </div>
        </div>
      )}
    </>
  );
}
