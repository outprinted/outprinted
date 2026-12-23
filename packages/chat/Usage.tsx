import { useEffect, useState } from "react";
import type { TurnRecord, TurnUsage } from "@platform/agent/protocol.ts";
import { Button } from "@platform/ui/button.tsx";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@platform/ui/hover-card.tsx";
import { fmt, plural } from "@platform/shared/fmt.ts";
import { LimitBrief } from "./Limits";

/** "12.3k", "1.25M": a count of tokens in a label's width. */
export const tokens = (n: number) => (n >= 1_000_000 ? `${fmt(n / 1_000_000, 2)}M` : n >= 1000 ? `${fmt(n / 1000, 1)}k` : String(n));
/** "4.2 s", "3 min 5 s": how long something took, in a label's width. */
export const seconds = (ms: number) => (ms >= 60_000 ? `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s` : `${fmt(ms / 1000, ms < 10_000 ? 1 : 0)} s`);

/** A turn's record as the usage line shows it, with what the server looks up of its model (`@platform/agent/models`). */
export interface TurnInfo extends TurnRecord {
  /** The model without its provider and maker: "gemini-3.8-flash". */
  name: string;
  /** Its window in tokens, as the coding agent that ran it says it runs the model, else as its maker publishes it; absent when unknown. */
  window?: number;
  /** Token cost breakdown at published list prices; absent for unpublished models. */
  price?: { rows: Array<{ label: string; tokens: number; usd: number }>; models: Array<{ name: string; usd: number }>; usd: number };
}

/**
 * Context gauge and cost hover card under an answer: shows the last call's
 * window usage, per-kind token breakdown at maker list prices (a coding
 * agent's subscription pays for it), per-model shares on multi-model ACP
 * turns, elapsed time, counts, and live subscription limits.
 */
export function UsageLine({ info }: { info: TurnInfo }) {
  const running = info.state === "running";
  const now = useNow(running);
  const took = (info.endedAt ?? now) - info.startedAt;
  const model = [info.name, info.effort].filter(Boolean).join(" · ");
  if (!info.usage && !running) return null;
  return (
    <div className="flex items-start gap-x-1" data-testid={running ? "turn-running" : undefined}>
      {info.usage && <Gauge info={info} usage={info.usage} />}
      {/* Each piece a whole, after its dot; the line's first piece's dot is outside the box, so a narrow rail's second line starts with words, not a dot. */}
      <div className="min-w-0 overflow-hidden">
        <div className="-ml-3 flex flex-wrap text-dim text-meta leading-6">
          {model && <Piece testId="turn-model">{model}</Piece>}
          <Piece testId="turn-progress">{running ? clock(took) : seconds(took)}</Piece>
          {!!info.builds && <Piece>{plural(info.builds, "build")}</Piece>}
          {running && !!info.limits?.length && (
            <span className="whitespace-nowrap tabular-nums">
              <span className="inline-block w-3 text-center">{" · "}</span>
              <LimitBrief limits={info.limits} />
            </span>
          )}
        </div>
      </div>
    </div>
  );
}

/** A piece of the usage line, after the dot that parts it from the one before. */
function Piece({ testId, children }: { testId?: string; children: string }) {
  return (
    <span className="whitespace-nowrap tabular-nums" data-testid={testId}>
      <span className="inline-block w-3 text-center">{" · "}</span>
      {children}
    </span>
  );
}

/** A running clock: whole seconds, so it ticks rather than flickers; also used for reasoning duration. */
export const clock = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  return s >= 60 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${s} s`;
};

/** The time, once a second while `on`: what a running turn's clock reads. */
function useNow(on: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!on) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [on]);
  return now;
}

/** Dollars, to a tenth of a cent under a dollar: a turn's rows are often fractions of a cent, and rounded to cents they would not add up to their total. */
export const usdText = (n: number) => new Intl.NumberFormat("en-US", { currency: "USD", style: "currency", ...(n < 1 ? { minimumFractionDigits: 3, maximumFractionDigits: 3 } : {}) }).format(n);

const percent = (n: number) => new Intl.NumberFormat("en-US", { maximumFractionDigits: 1, style: "percent" }).format(n);
const compact = (n: number) => new Intl.NumberFormat("en-US", { notation: "compact" }).format(n);

function Gauge({ info, usage: u }: { info: TurnInfo; usage: TurnUsage }) {
  const maxTokens = info.window ?? 0;
  // Older records have no per-call figure; they show the sum, as they always did.
  const usedTokens = info.context?.last ?? u.inputTokens + u.outputTokens;
  const share = maxTokens ? usedTokens / maxTokens : 0;
  const price = info.price;
  const rows: Array<{ label: string; tokens: number; usd?: number }> = price?.rows ?? [
    { label: "Input", tokens: u.inputTokens },
    { label: "Output", tokens: u.outputTokens },
  ];
  return (
    <HoverCard closeDelay={0} openDelay={0}>
      <HoverCardTrigger asChild>
        {maxTokens ? (
          <Button className="h-6 self-start px-1.5 text-meta" data-testid="usage-line" variant="ghost">
            <span className="font-medium text-muted-foreground">{percent(share)}</span>
            <Ring share={share} />
          </Button>
        ) : (
          <Button className="h-6 self-start px-1.5 font-mono text-dim text-meta" data-testid="usage-line" variant="ghost">
            {tokens(usedTokens)} tokens
          </Button>
        )}
      </HoverCardTrigger>
      <HoverCardContent align="start" data-testid="usage-card" className="min-w-60 divide-y overflow-hidden border-border-strong bg-surface-2 p-0">
        {maxTokens > 0 && (
          <div className="space-y-2 p-3">
            <div className="flex items-center justify-between gap-3 text-xs">
              <p>{percent(share)}</p>
              <p className="font-mono text-muted-foreground">
                {compact(usedTokens)} / {compact(maxTokens)}
              </p>
            </div>
            <div className="h-2 overflow-hidden rounded-full bg-muted">
              <div className="h-full bg-primary" style={{ width: `${Math.min(1, share) * 100}%` }} />
            </div>
          </div>
        )}
        <div className="space-y-1 p-3">
          {rows
            .filter((r) => r.tokens > 0)
            .map((r) => (
              <div className="flex items-center justify-between text-xs" key={r.label}>
                <span className="text-muted-foreground">{r.label}</span>
                <span>
                  {compact(r.tokens)}
                  {r.usd !== undefined && <span className="ml-2 text-muted-foreground">• {usdText(r.usd)}</span>}
                </span>
              </div>
            ))}
        </div>
        {price && price.models.length > 1 && (
          <div className="space-y-1 p-3">
            {price.models.map((m) => (
              <div className="flex items-center justify-between text-xs" key={m.name}>
                <span className="text-muted-foreground">{m.name}</span>
                <span>{usdText(m.usd)}</span>
              </div>
            ))}
          </div>
        )}
        {price && (
          <div className="flex items-center justify-between gap-3 bg-surface-3 p-3 text-xs">
            <span className="text-muted-foreground">List price · paid by subscription</span>
            <span>{usdText(price.usd)}</span>
          </div>
        )}
      </HoverCardContent>
    </HoverCard>
  );
}

/** The share of the window as a ring, filled clockwise from the top. */
function Ring({ share }: { share: number }) {
  const round = 2 * Math.PI * 10;
  return (
    <svg aria-label="Model context usage" height="20" role="img" viewBox="0 0 24 24" width="20">
      <circle cx="12" cy="12" fill="none" opacity="0.25" r="10" stroke="currentColor" strokeWidth="2" />
      <circle
        cx="12"
        cy="12"
        fill="none"
        opacity="0.7"
        r="10"
        stroke="currentColor"
        strokeDasharray={`${round} ${round}`}
        strokeDashoffset={round * (1 - share)}
        strokeLinecap="round"
        strokeWidth="2"
        style={{ transform: "rotate(-90deg)", transformOrigin: "center" }}
      />
    </svg>
  );
}

/**
 * Under the message box: how full the model's window is now — the input of
 * the document's latest model call, which moves while a turn runs.
 */
export function ContextNow({ turns }: { turns: TurnInfo[] }) {
  const latest = [...turns].reverse().find((t) => t.context?.last);
  if (!latest?.context) return null;
  const used = latest.context.last;
  const max = latest.window ?? 0;
  const share = max ? ` (${percent(used / max)})` : "";
  return (
    <span className="px-1 font-mono text-dim text-meta tabular-nums" data-testid="context-now" title={`The model's last call held ${used.toLocaleString()}${max ? ` of its ${max.toLocaleString()}` : ""} tokens`}>
      {tokens(used)}
      {share}
    </span>
  );
}
