import { plural } from "@platform/shared/fmt.ts";
import { Popover } from "@platform/ui/popover.tsx";
import { tokens, usdText, type TurnInfo } from "./Usage";

/**
 * The document's model usage summary beside the composer: compact trigger at
 * rest (`2 turns · $0.256`), opening a popover with token totals, list price
 * (which a coding agent's subscription paid), and any app-supplied extra metric.
 * Hidden until the document has at least one turn.
 */
export function UsageButton({ turns, noun = "document", extra }: { turns: TurnInfo[]; noun?: string; extra?: string }) {
  if (!turns.length) return null;
  const input = turns.reduce((a, t) => a + (t.usage?.inputTokens ?? 0), 0);
  const output = turns.reduce((a, t) => a + (t.usage?.outputTokens ?? 0), 0);
  const used = turns.filter((t) => t.usage);
  const cost = used.length > 0 && used.every((t) => t.price) ? used.reduce((a, t) => a + t.price!.usd, 0) : undefined;
  const count = plural(turns.length, "turn");
  const brief = cost !== undefined ? `${count} · ${usdText(cost)}` : `${count} · ${tokens(input + output)}`;
  return (
    <Popover
      align="start"
      side="top"
      panelClassName="w-72 p-2.5"
      title={`Model usage on this ${noun}`}
      label={
        <span className="inline-flex cursor-pointer items-center rounded px-1 text-dim text-meta tabular-nums transition-colors hover:bg-surface-3 hover:text-foreground" data-testid="usage-totals">
          {brief}
        </span>
      }
    >
      <p className="font-medium text-body text-foreground">Model usage on this {noun}</p>
      <p className="mt-1 text-meta text-muted-foreground tabular-nums">
        {count} · {tokens(input)} tokens in · {tokens(output)} out{cost !== undefined && ` · ${usdText(cost)} at list price`}
        {extra && ` · ${extra}`}
      </p>
    </Popover>
  );
}
