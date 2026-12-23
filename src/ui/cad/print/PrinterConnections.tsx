import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CheckIcon, PlugIcon, PlusIcon, RadarIcon, Trash2Icon } from "lucide-react";
import { type FormEvent, useState } from "react";
import { Button } from "@platform/ui/button.tsx";
import { getJson } from "@platform/ui/fetch.ts";
import { Input } from "@platform/ui/input.tsx";
import type { BambuPrinterView, DiscoveredBambuPrinter } from "../../../shared/printJob";

/**
 * Standalone Bambu Lab printer credentials (multi-printer support without
 * requiring Bambu Studio) and optional FULU BambuNetwork bridge configuration
 * rendered in the Inventory page's printer section.
 */

interface PrinterConfigPayload {
  ok: boolean;
  printers: BambuPrinterView[];
  activePrinterId: string | null;
  bridge: {
    configured: boolean;
    available: boolean;
    command?: string;
    pluginDir?: string;
    mode: "lan" | "cloud";
    reason?: string;
  };
}

async function postConfig(body: Record<string, unknown>, extraHeaders?: Record<string, string>): Promise<PrinterConfigPayload> {
  const r = await fetch("/api/printer/config", {
    method: "POST",
    headers: { "content-type": "application/json", ...extraHeaders },
    body: JSON.stringify(body),
  });
  const data = (await r.json().catch(() => ({}))) as PrinterConfigPayload & { error?: string };
  if (!r.ok || data.ok === false) throw new Error(data.error ?? `printer config failed (${r.status})`);
  return data;
}

export function PrinterConnections() {
  const queries = useQueryClient();
  const cfg = useQuery({
    queryKey: ["printer-config"],
    queryFn: () => getJson<PrinterConfigPayload>("/api/printer/config"),
  });

  const [addOpen, setAddOpen] = useState(false);
  const [name, setName] = useState("");
  const [serial, setSerial] = useState("");
  const [code, setCode] = useState("");
  const [host, setHost] = useState("");

  const [bridgeOpen, setBridgeOpen] = useState(false);
  const [bridgeCmd, setBridgeCmd] = useState<string | null>(null);
  const [bridgePluginDir, setBridgePluginDir] = useState<string | null>(null);
  const [bridgeMode, setBridgeMode] = useState<"lan" | "cloud" | null>(null);
  const [probeMsg, setProbeMsg] = useState<string | null>(null);
  const [discovered, setDiscovered] = useState<DiscoveredBambuPrinter[] | null>(null);

  const invalidate = () => {
    void queries.invalidateQueries({ queryKey: ["printer-config"] });
    void queries.invalidateQueries({ queryKey: ["printer"] });
  };

  const mutate = useMutation({
    mutationFn: ({ body, headers }: { body: Record<string, unknown>; headers?: Record<string, string> }) => postConfig(body, headers),
    onSuccess: (updated) => {
      queries.setQueryData(["printer-config"], updated);
      invalidate();
    },
  });

  const remove = useMutation({
    mutationFn: async (id: string) => {
      const r = await fetch(`/api/printer/config?id=${encodeURIComponent(id)}`, { method: "DELETE" });
      const data = (await r.json().catch(() => ({}))) as PrinterConfigPayload & { error?: string };
      if (!r.ok || data.ok === false) throw new Error(data.error ?? `delete failed (${r.status})`);
      return data;
    },
    onSuccess: (updated) => {
      queries.setQueryData(["printer-config"], updated);
      invalidate();
    },
  });

  const probe = useMutation({
    mutationFn: async () => {
      const r = await fetch("/api/printer/config", {
        method: "POST",
        headers: { "content-type": "application/json", "x-printer-control": "1" },
        body: JSON.stringify({
          action: "probe_bridge",
          ...(effectiveCmd ? { command: effectiveCmd } : {}),
          ...(effectivePluginDir ? { pluginDir: effectivePluginDir } : {}),
          mode: effectiveMode,
        }),
      });
      const data = (await r.json().catch(() => ({}))) as { ok?: boolean; version?: string; error?: string };
      if (!r.ok || !data.ok) throw new Error(data.error ?? `bridge probe failed (${r.status})`);
      return data.version ?? "ok";
    },
    onSuccess: (ver) => setProbeMsg(`Bridge responded (${ver}).`),
    onError: (err) => setProbeMsg(err instanceof Error ? err.message : String(err)),
  });

  const scanLan = useMutation({
    mutationFn: async (): Promise<DiscoveredBambuPrinter[]> => {
      const r = await fetch("/api/printer/config", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "scan_lan" }),
      });
      const data = (await r.json().catch(() => ({}))) as { ok?: boolean; discovered?: DiscoveredBambuPrinter[]; error?: string };
      if (!r.ok || data.ok === false) throw new Error(data.error ?? `LAN scan failed (${r.status})`);
      return data.discovered ?? [];
    },
    onSuccess: (foundList) => setDiscovered(foundList),
  });

  const printers = cfg.data?.printers ?? [];
  const bridge = cfg.data?.bridge;
  const effectiveCmd = bridgeCmd ?? bridge?.command ?? "";
  const effectivePluginDir = bridgePluginDir ?? bridge?.pluginDir ?? "";
  const effectiveMode = bridgeMode ?? bridge?.mode ?? "lan";

  const submitPrinter = (e: FormEvent) => {
    e.preventDefault();
    if (!serial.trim() || !code.trim()) return;
    mutate.mutate(
      {
        body: {
          action: "save_printer",
          name: name.trim() || undefined,
          serial: serial.trim(),
          code: code.trim(),
          host: host.trim() || undefined,
        },
      },
      {
        onSuccess: () => {
          setName("");
          setSerial("");
          setCode("");
          setHost("");
          setAddOpen(false);
        },
      },
    );
  };

  const submitBridge = (e: FormEvent) => {
    e.preventDefault();
    setProbeMsg(null);
    mutate.mutate({
      body: {
        action: "save_bridge",
        command: effectiveCmd.trim(),
        pluginDir: effectivePluginDir.trim() || undefined,
        mode: effectiveMode,
      },
      headers: { "x-printer-control": "1" },
    });
  };

  return (
    <div className="space-y-2 border-border/70 border-t px-3 py-2.5 text-meta" data-testid="printer-connections">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-medium text-foreground">Bambu printers &amp; connections</span>
        <div className="flex items-center gap-1.5">
          <Button
            size="xs"
            variant="outline"
            disabled={scanLan.isPending}
            onClick={() => scanLan.mutate()}
            data-testid="printer-scan-lan"
          >
            <RadarIcon className="size-3" /> {scanLan.isPending ? "Scanning…" : "Scan LAN"}
          </Button>
          <Button size="xs" variant="outline" onClick={() => setAddOpen((v) => !v)} data-testid="printer-add-toggle">
            <PlusIcon className="size-3" /> {addOpen ? "Close" : "Add printer"}
          </Button>
          <Button size="xs" variant="outline" onClick={() => setBridgeOpen((v) => !v)} data-testid="printer-bridge-toggle">
            <PlugIcon className="size-3" /> FULU bridge
          </Button>
        </div>
      </div>

      {discovered !== null && (
        <div className="space-y-1.5 rounded border border-border bg-background p-2" data-testid="printer-scan-results">
          <div className="flex items-center justify-between gap-2">
            <span className="font-medium text-foreground">
              {discovered.length > 0 ? `Found ${discovered.length} printer${discovered.length === 1 ? "" : "s"} on LAN` : "No Bambu printers answered on LAN"}
            </span>
            <button type="button" onClick={() => setDiscovered(null)} className="text-dim hover:text-foreground">
              Dismiss
            </button>
          </div>
          {discovered.map((d) => (
            <div key={d.serial} className="flex items-center justify-between gap-2 rounded border border-border/60 bg-surface-2 px-2 py-1">
              <span className="min-w-0 flex-1 truncate text-foreground">
                {d.model ?? "Bambu Lab"} · <span className="font-mono text-muted-foreground">{d.host}</span> ·{" "}
                <span className="font-mono text-dim">{d.serial}</span>
              </span>
              {d.alreadyConfigured ? (
                <span className="shrink-0 text-success">configured</span>
              ) : (
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => {
                    setName(d.model ? `${d.model} (${d.serial.slice(-4)})` : d.serial);
                    setSerial(d.serial);
                    setHost(d.host);
                    setCode("");
                    setAddOpen(true);
                  }}
                >
                  Use
                </Button>
              )}
            </div>
          ))}
        </div>
      )}

      {printers.length > 0 && (
        <ul className="space-y-1">
          {printers.map((p) => (
            <li key={p.id} className="flex items-center gap-2 rounded border border-border/70 bg-background px-2 py-1.5" data-testid="printer-config-row">
              <button
                type="button"
                disabled={mutate.isPending || p.active}
                onClick={() => mutate.mutate({ body: { action: "set_active", id: p.id } })}
                className="flex min-w-0 flex-1 items-center gap-2 text-left"
              >
                <span className={p.active ? "text-success" : "text-dim"}>
                  <CheckIcon className={p.active ? "size-3.5" : "size-3.5 opacity-25"} />
                </span>
                <span className="min-w-0 flex-1 truncate text-foreground">
                  {p.name}
                  {p.model ? ` · ${p.model}` : ""}
                  {p.host ? ` · ${p.host}` : ""}
                </span>
                <span className="shrink-0 font-mono text-dim">
                  {p.source === "saved" ? "saved" : "Studio"}
                </span>
              </button>
              {p.source === "saved" && (
                <button
                  type="button"
                  title={`Remove ${p.name}`}
                  disabled={remove.isPending}
                  onClick={() => remove.mutate(p.id)}
                  className="inline-flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-surface-3 hover:text-destructive"
                >
                  <Trash2Icon className="size-3.5" />
                </button>
              )}
            </li>
          ))}
        </ul>
      )}

      {addOpen && (
        <form onSubmit={submitPrinter} className="space-y-2 rounded border border-border bg-background p-2.5" data-testid="printer-add-form">
          <p className="text-muted-foreground">
            Connect directly over LAN without Bambu Studio. Find Serial and LAN Access Code under Settings → WLAN / Network on the printer.
          </p>
          <div className="grid grid-cols-2 gap-2">
            <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Label (optional, e.g. Workshop H2D)" aria-label="Printer name" />
            <Input value={host} onChange={(e) => setHost(e.target.value)} placeholder="IP address (optional, skips scan)" aria-label="Printer IP address" />
            <Input value={serial} onChange={(e) => setSerial(e.target.value)} placeholder="Serial number (e.g. 09400A…)" aria-label="Printer serial number" required />
            <Input value={code} onChange={(e) => setCode(e.target.value)} type="password" placeholder="LAN access code" aria-label="LAN access code" required />
          </div>
          <div className="flex items-center gap-2">
            <Button size="xs" type="submit" disabled={mutate.isPending || !serial.trim() || !code.trim()} data-testid="printer-add-save">
              Save printer
            </Button>
            <Button size="xs" variant="outline" type="button" onClick={() => setAddOpen(false)}>
              Cancel
            </Button>
          </div>
        </form>
      )}

      {bridgeOpen && (
        <form onSubmit={submitBridge} className="space-y-2 rounded border border-border bg-background p-2.5" data-testid="printer-bridge-form">
          <p className="text-muted-foreground">
            Optional FULU OrcaSlicer-bambulab networking host for LAN or Cloud printing without Developer Mode. Leave command blank to disable.
          </p>
          <Input
            value={effectiveCmd}
            onChange={(e) => setBridgeCmd(e.target.value)}
            placeholder="Bridge host binary path (e.g. /path/to/pjarczak_bambu_linux_host)"
            aria-label="FULU bridge command"
          />
          <div className="flex flex-wrap items-center gap-2">
            <Input
              value={effectivePluginDir}
              onChange={(e) => setBridgePluginDir(e.target.value)}
              placeholder="Networking plug-in folder (optional)"
              aria-label="Bridge plug-in folder"
              className="min-w-44 flex-1"
            />
            <select
              aria-label="Bridge mode"
              value={effectiveMode}
              onChange={(e) => setBridgeMode(e.target.value as "lan" | "cloud")}
              className="h-control rounded-md border border-border bg-surface-2 px-2 text-meta text-foreground"
            >
              <option value="lan">Bridge LAN</option>
              <option value="cloud">Bridge Cloud</option>
            </select>
          </div>
          {bridge?.reason && !bridge.available && <p className="text-warning">{bridge.reason}</p>}
          {probeMsg && <p className={probe.isError ? "text-destructive" : "text-success"}>{probeMsg}</p>}
          <div className="flex flex-wrap items-center gap-2">
            <Button size="xs" type="submit" disabled={mutate.isPending}>
              Save bridge
            </Button>
            <Button size="xs" variant="outline" type="button" disabled={probe.isPending || !effectiveCmd.trim()} onClick={() => probe.mutate()}>
              {probe.isPending ? "Testing…" : "Test bridge"}
            </Button>
          </div>
        </form>
      )}

      {(mutate.isError || remove.isError || scanLan.isError) && (
        <p role="alert" className="text-destructive">
          {mutate.error?.message ?? remove.error?.message ?? scanLan.error?.message}
        </p>
      )}
    </div>
  );
}
