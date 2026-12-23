import { CircleCheckIcon, MinusIcon, TriangleAlertIcon } from "lucide-react";
import { brand } from "../../shared/built";
import { onlyDraws, REACH_WORDS, type ReachKind, type Reaches } from "../../shared/reaches";
import { cn } from "@platform/ui/utils.ts";

/** Names as a sentence lists them: "build123d", "build123d and math", "build123d, math and 2 more". */
const listed = (names: string[]) => (names.length <= 2 ? names.join(" and ") : names.length === 3 ? `${names[0]}, ${names[1]} and ${names[2]}` : `${names.slice(0, 2).join(", ")} and ${names.length - 2} more`);

/**
 * What someone else's code reaches, as the app read it (src/shared/reaches.ts),
 * in the box the Open and Install dialogs show before it runs here: what it
 * draws with, then each thing it reaches beyond that, most worrying first,
 * or that it reaches nothing else.
 */
export function WhatItUses({ reaches }: { reaches: Reaches }) {
  const beyond = (Object.keys(REACH_WORDS) as ReachKind[]).filter((k) => reaches[k].length);
  return (
    <div className="space-y-1.5 rounded-lg border border-border bg-surface px-3 py-2.5 text-body" data-reaches={onlyDraws(reaches) ? "draws" : "further"}>
      <p className="font-medium text-dim text-meta">What its code uses</p>
      {reaches.draws.length > 0 && (
        <Line icon={CircleCheckIcon} tone="text-success">
          {listed(reaches.draws)} <span className="text-muted-foreground">to draw shapes</span>
        </Line>
      )}
      {beyond.length ? (
        beyond.map((k) => (
          <Line key={k} icon={TriangleAlertIcon} tone="text-warning">
            {REACH_WORDS[k]} <span className="text-muted-foreground">{listed(reaches[k])}</span>
          </Line>
        ))
      ) : (
        <Line icon={MinusIcon} tone="text-dim">
          <span className="text-muted-foreground">Nothing else: no files, no internet, no other programs</span>
        </Line>
      )}
    </div>
  );
}

function Line({ icon: Icon, tone, children }: { icon: typeof CircleCheckIcon; tone: string; children: React.ReactNode }) {
  return (
    <div className="flex gap-2">
      <Icon className={cn("mt-0.5 size-4 shrink-0", tone)} />
      <div className="min-w-0 text-foreground">{children}</div>
    </div>
  );
}

/** What the dialog says under the box: that the code runs here unchecked, and, where it reaches further, to read it first unless its author is known. */
export function YourCall({ reaches, what, who }: { reaches: Reaches; what: "kit" | "part"; who: string }) {
  const { name } = brand();
  const said = onlyDraws(reaches)
    ? what === "kit"
      ? `Kits are code that runs on this computer. ${name} doesn't check them for harm, so install the ones you trust.`
      : `A shared program runs on this computer when it builds. ${name} doesn't check shared parts for harm, so open the ones you trust.`
    : `This ${what === "kit" ? "kit" : "part's program"} does more than draw shapes. That may be exactly what it's for, but ${name} doesn't check ${what === "kit" ? "kits" : "shared parts"} for harm: if you don't know ${who}, read the code first.`;
  return <p className="text-meta text-muted-foreground">{said}</p>;
}

/** Every file of the code, to read before it runs: each text file in full, anything else by its name and size. */
export function TheCode({ files }: { files: Array<{ path: string; text?: string; size?: number }> }) {
  return (
    <div className="thin-scrollbar max-h-80 space-y-3 overflow-y-auto rounded-lg border border-border bg-surface p-2" data-testid="the-code">
      {files.map((f) => (
        <div key={f.path}>
          <p className="font-medium font-mono text-foreground text-meta">{f.path}</p>
          {f.text === undefined ? (
            <p className="text-dim text-meta">Not text{f.size === undefined ? "" : `, ${f.size} bytes`}</p>
          ) : (
            <pre className="mt-1 overflow-x-auto whitespace-pre rounded bg-surface-2 p-2 font-mono text-[12px] text-muted-foreground leading-4">{f.text}</pre>
          )}
        </div>
      ))}
    </div>
  );
}
