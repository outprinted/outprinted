import "../../../styles.css";
import { ExternalLinkIcon, Maximize2Icon, Minimize2Icon, PaperclipIcon } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { Button } from "@platform/ui/button.tsx";
import { cn } from "@platform/ui/utils.ts";
import { brand } from "../../../shared/built";
import { plural } from "@platform/shared/fmt.ts";
import type { ParamValue } from "../../../shared/types";
import { useStore } from "@platform/ui/store.ts";
import { groupsShown } from "../../workbench/groups";
import { ParamRow } from "../../workbench/ParamRow";
import { asSent, base64Of, type CadAppView, connectMcpHost, type ControlEdit, FILE_CHUNK, type HostState, LET_GO_MS, type ListedDocument, type McpHost, saidOf, valueOf } from "./host";
import { CadStage } from "./stage";

/**
 * Single-file MCP App entry point bundled via `?page` (`scripts/page.ts`).
 * Renders the CAD part view, parameter controls, file uploads, and document picker
 * inside a sandboxed host iframe, communicating solely through the MCP App host.
 */
function McpAppView({ host }: { host: McpHost }) {
  const { app, state, read } = host;
  const { document, view, failed, host: hostCtx, picking } = useStore(state);
  // Hold uncommitted control values synchronously because ParamRow fires onCommit right after onChange.
  const pending = useRef<Record<string, ParamValue>>({});
  const [, drawAgain] = useState(0);
  const hold = (name: string, value?: ParamValue) => {
    const { [name]: _was, ...rest } = pending.current;
    pending.current = value ? { ...rest, [name]: value } : rest;
    drawAgain((n) => n + 1);
  };
  const [busy, setBusy] = useState(0);
  const [sending, setSending] = useState<{ name: string; sent: number } | null>(null);
  const [dropping, setDropping] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const full = hostCtx?.displayMode === "fullscreen";
  const canFull = !!hostCtx?.availableDisplayModes?.includes("fullscreen");

  useEffect(() => {
    if (document) void read();
  }, [document]);

  const edit = async (edits: ControlEdit[], settles?: { name: string; value: ParamValue }) => {
    if (!document || !view) return;
    setBusy((n) => n + 1);
    try {
      const v = await host.edit(edits);
      state.set({ view: v, failed: undefined });
      if (v.made) host.tell("edit", `the person ${saidOf(edits)}: that is version ${v.made}${v.line ? `, ${v.line}` : ""}.`);
    } catch (e) {
      state.set({ failed: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy((n) => n - 1);
      if (settles && pending.current[settles.name] === settles.value) hold(settles.name);
    }
  };

  const add = async (file: File) => {
    if (!document || sending) return;
    setSending({ name: file.name, sent: 0 });
    try {
      const { name, bytes } = await asSent(file);
      const data = base64Of(bytes);
      const upload = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
      for (let from = 0; ; ) {
        setSending({ name, sent: data.length ? from / data.length : 0 });
        const r = await host.addFileChunk({ name, upload, size: data.length, from, data: data.slice(from, from + FILE_CHUNK) });
        if (!("version" in r) || typeof r.version !== "number") {
          from = Number((r as { from: number }).from);
          continue;
        }
        const v: CadAppView = r;
        state.set({ view: v, failed: undefined });
        if (v.added) host.tell("file", `the person added ${v.added} to the project: ${v.made ? `that is version ${v.made}` : "the next build has it, with the changes not built yet"}.`);
        break;
      }
    } catch (e) {
      state.set({ failed: e instanceof Error ? e.message : String(e) });
    } finally {
      setSending(null);
    }
  };

  if (!document && picking) return <Picker documents={host.listDocuments} onPick={(id) => state.set({ document: id, picking: false })} />;
  if (!document) return <Note>{failed ?? "Waiting for part data…"}</Note>;
  if (!view) return <Note>{failed ?? "Opening the document…"}</Note>;

  const { groups, advanced } = groupsShown(view.panel);
  const listed = (gs: typeof groups) =>
    gs.map((g) => (
      <div key={g.name}>
        {g.name && <h3 className="pt-2 text-meta font-medium text-muted-foreground">{g.name}</h3>}
        {g.params.map((p) => (
          <ParamRow
            key={p.name}
            p={pending.current[p.name] ? { ...p, value: pending.current[p.name] } : p}
            disabled={false}
            resetTitle={p.was ? `Back to ${p.was}, as the program was written` : undefined}
            onReset={() => void edit([{ op: "reset", name: p.name }])}
            onChange={(value) => hold(p.name, value)}
            onCommit={() => {
              const value = pending.current[p.name];
              if (value) void edit([{ op: "set", name: p.name, value: valueOf(value) }], { name: p.name, value });
            }}
            onCancel={() => hold(p.name)}
            onRange={(r) => void edit([{ op: "range", name: p.name, ...r }])}
          />
        ))}
      </div>
    ));
  const controls = view.panel.params.length > 0 && (
    <section className={cn("min-h-0 overflow-y-auto px-3", full ? "max-h-[45%] shrink-0 border-t border-border py-2 md:max-h-none md:w-80 md:border-t-0 md:border-l" : "max-h-72 border-t border-border py-1")} aria-label="Controls">
      {listed(groups)}
      {advanced.length > 0 && (
        <details open={!groups.length}>
          <summary className="cursor-pointer py-2 text-meta font-medium text-muted-foreground">Advanced</summary>
          {listed(advanced)}
        </details>
      )}
    </section>
  );

  return (
    <div
      className={cn("relative flex flex-col bg-background text-foreground", full && "h-screen")}
      onDragOver={(e) => {
        if (![...e.dataTransfer.types].includes("Files")) return;
        e.preventDefault();
        setDropping(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setDropping(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setDropping(false);
        const file = e.dataTransfer.files[0];
        if (file) void add(file);
      }}
    >
      <header className="flex min-w-0 items-center gap-2 border-b border-border px-3 py-2">
        <span className="min-w-0 truncate text-body font-medium">{view.title ?? "Untitled"}</span>
        <span className="shrink-0 text-meta text-dim">{view.version ? `version ${view.version}` : "nothing built yet"}</span>
        {busy > 0 && <span className="shrink-0 text-meta text-primary">building…</span>}
        <span className="flex-1" />
        {view.problems > 0 && <span className={cn("shrink-0 text-meta", view.level === "error" ? "text-destructive" : "text-warning")}>{view.problems} to look at</span>}
        <Button size="icon-sm" variant="ghost" aria-label="Add a file" title="Add a photo or a file to the project (or drop one here)" disabled={!!sending} onClick={() => picker.current?.click()}>
          <PaperclipIcon />
        </Button>
        <input
          ref={picker}
          type="file"
          hidden
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = "";
            if (file) void add(file);
          }}
        />
        <Button size="xs" variant="ghost" onClick={() => void app.openLink({ url: view.url })} title={`Open this document in ${brand().name}`}>
          <ExternalLinkIcon />
          {brand().name}
        </Button>
        {canFull && (
          <Button size="icon-sm" variant="ghost" aria-label={full ? "Back into the chat" : "Full screen"} title={full ? "Back into the chat" : "Full screen"} onClick={() => void app.requestDisplayMode({ mode: full ? "inline" : "fullscreen" }).catch(() => undefined)}>
            {full ? <Minimize2Icon /> : <Maximize2Icon />}
          </Button>
        )}
      </header>
      {(view.line || view.error || view.said || view.added || sending || failed) && (
        <div className="space-y-0.5 px-3 py-1.5 text-meta">
          {view.line && <p className="text-muted-foreground">{view.line}</p>}
          {view.error && <p className="text-destructive">The latest version did not build: {view.error}. This is the last one that did.</p>}
          {view.said && <p className="text-warning">Change could not be applied: {view.said}.</p>}
          {sending ? <p className="text-primary">Adding {sending.name}… {Math.round(sending.sent * 100)}%</p> : view.added && <p className="text-muted-foreground">Added {view.added}.</p>}
          {failed && <p className="text-destructive">{failed}</p>}
        </div>
      )}
      {!view.version ? (
        <p className="px-3 py-3 text-meta text-muted-foreground">Nothing is built yet: call build_project, then show_document.</p>
      ) : (
        <div className={cn("flex min-h-0", full ? "flex-1 flex-col md:flex-row" : "flex-col")}>
          <Seen state={state} className={cn("relative bg-[var(--viewport)]", full ? "min-h-0 min-w-0 flex-1" : "h-90")}>
            <CadStage
              document={document}
              version={view.version}
              stage={view.stage}
              askMesh={host.askMesh}
              askDerived={host.askDerived}
              askPicture={host.askPicture}
              again={() => void read()}
              point={host.point}
              annotate={host.annotate}
              expose={host.expose}
            />
          </Seen>
          {controls}
        </div>
      )}
      {dropping && <div className="pointer-events-none absolute inset-0 grid place-items-center border-2 border-dashed border-primary bg-background/80 text-body text-foreground">Drop to add it to the project</div>}
    </div>
  );
}

function Picker({ documents, onPick }: { documents: () => Promise<ListedDocument[]>; onPick: (id: string) => void }) {
  const [listed, setListed] = useState<ListedDocument[] | string>();
  useEffect(() => {
    documents().then(setListed, (e: unknown) => setListed(e instanceof Error ? e.message : String(e)));
  }, []);
  if (!listed) return <Note>Reading your documents…</Note>;
  if (typeof listed === "string") return <Note>{listed}</Note>;
  if (!listed.length) return <Note>{`Nothing made yet: ask for something, and ${brand().name} builds it here.`}</Note>;
  return (
    <div className="bg-background text-foreground">
      <header className="border-b border-border px-3 py-2 text-body font-medium">{brand().name}: your documents</header>
      <ul className="max-h-[480px] overflow-y-auto py-1">
        {listed.map((d) => (
          <li key={d.id}>
            <button className="flex w-full items-baseline gap-2 px-3 py-1.5 text-left hover:bg-surface-3" onClick={() => onPick(d.id)}>
              <span className="min-w-0 flex-1 truncate text-body">{d.title ?? "Untitled"}</span>
              <span className="shrink-0 text-meta text-dim">{`${plural(d.versions, "version")} · ${new Date(d.updatedAt).toLocaleDateString(undefined, { day: "numeric", month: "short" })}`}</span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

function Note({ children }: { children: string }) {
  return <p className="bg-background px-3 py-6 text-center text-meta text-muted-foreground">{children}</p>;
}

/** Releases the WebGL stage after it scrolls out of view, preserving its last canvas frame as an image. */
function Seen({ state, className, children }: { state: HostState; className: string; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const { drawn } = useStore(state);
  const [picture, setPicture] = useState<string>();
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const seen = new IntersectionObserver(([entry]) => {
      clearTimeout(timer);
      if (entry.isIntersecting) return state.set({ drawn: true });
      timer = setTimeout(() => {
        const canvas = el.querySelector("canvas");
        if (canvas) setPicture(canvas.toDataURL("image/png"));
        state.set({ drawn: false });
      }, LET_GO_MS);
    });
    seen.observe(el);
    return () => {
      clearTimeout(timer);
      seen.disconnect();
    };
  }, []);
  return (
    <div ref={box} className={className}>
      {drawn ? children : picture ? <img src={picture} alt="" className="h-full w-full object-contain" /> : null}
    </div>
  );
}

void connectMcpHost().then((host) => {
  createRoot(document.getElementById("root")!).render(<McpAppView host={host} />);
});
