import { RotateCcwIcon, SearchIcon, XIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "@platform/ui/button.tsx";
import { cn } from "@platform/ui/utils.ts";
import { type Changed, idle, NONE, type Option, type OptionScope, type OptionTab, optionOf, settingTo, type ValueOf } from "../../../cad/print/options";
import { type PrintJob, resetOf } from "./job";
import { RESET } from "./Part";
import { SettingRow } from "./SettingRow";

/**
 * The slicer's settings under OrcaSlicer's tabs, as the person sets them of
 * the print, a piece or a filament. A tab shows what its window shows: the
 * settings of its advanced mode once that is turned on, and one that does
 * nothing with the others as they are once it does (options.ts `idle`).
 * Those changed, and those the program asks for, always show, and the search
 * goes through all there are.
 */
export function SettingList({
  job,
  tabs,
  scope,
  whose,
  own,
  asked,
  under,
  onChange,
}: {
  job: PrintJob;
  tabs: readonly OptionTab[];
  scope: OptionScope;
  /** What they are set of, in words: "the whole print". */
  whose: string;
  /** What the person set of them. */
  own: Changed;
  /** What the part's program asks for of them. */
  asked: Changed;
  /** What each is where the person does not set it, and whatever else of the print they go by. */
  under: ValueOf;
  onChange: (changed: Record<string, string | null>) => void;
}) {
  const { advanced, switchAdvanced } = job;
  const [tab, setTab] = useState(tabs[0]!.name);
  const [search, setSearch] = useState("");
  const [only, setOnly] = useState(false);
  const changed = Object.keys(own).length;
  useEffect(() => {
    if (!changed) setOnly(false);
  }, [changed]);

  const valueOf: ValueOf = (key) => own[key] ?? under(key);
  const words = search.toLowerCase().split(/\s+/).filter(Boolean);
  const finding = words.length > 0 || only;
  const wanted = (o: Option, where: string) => {
    if (!optionOf(o.key, scope) || (only && !(o.key in own))) return false;
    const text = `${where} ${o.label} ${o.key.replaceAll("_", " ")}`.toLowerCase();
    if (words.length) return words.every((w) => text.includes(w));
    return o.key in own || o.key in asked || ((advanced || !o.advanced) && !idle(o.key, valueOf));
  };
  const shown = tabs.map((t) => ({ ...t, groups: t.groups.map((g) => ({ ...g, options: g.options.filter((o) => wanted(o, `${t.name} ${g.name}`)) })).filter((g) => g.options.length) })).filter((t) => t.groups.length);
  const here = shown.find((t) => t.name === tab) ?? shown[0];
  const groups = finding ? shown.flatMap((t) => t.groups.map((g) => ({ ...g, name: `${t.name} · ${g.name}` }))) : (here?.groups ?? []);

  // Those searched for show from the top, wherever the panel was scrolled to.
  const head = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (finding) head.current?.scrollIntoView({ block: "start", behavior: "smooth" });
  }, [finding]);

  return (
    <div ref={head}>
      <div className="sticky top-0 z-10 border-border border-b bg-surface">
        <div className="flex items-center gap-1.5 px-3 pb-1.5">
          <span className="relative min-w-0 flex-1">
            <SearchIcon className="-translate-y-1/2 pointer-events-none absolute top-1/2 left-2 size-3.5 text-dim" />
            <input
              type="text"
              role="searchbox"
              aria-label={`Search the settings of ${whose}`}
              placeholder="Search settings"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={(e) => {
                if (e.key !== "Escape" || !search) return;
                e.stopPropagation();
                setSearch("");
              }}
              className="h-7 w-full rounded-md border border-border bg-background pr-7 pl-7 text-meta text-foreground outline-none placeholder:text-dim focus:border-border-strong pointer-coarse:h-9"
            />
            {search && (
              <button type="button" onClick={() => setSearch("")} aria-label="Clear the search" className="-translate-y-1/2 absolute top-1/2 right-1 inline-flex size-5 cursor-pointer items-center justify-center rounded text-dim hover:text-foreground">
                <XIcon className="size-3.5" />
              </button>
            )}
          </span>
          {changed > 0 && (
            <>
              <Button size="sm" variant={only ? "active" : "outline"} aria-pressed={only} onClick={() => setOnly(!only)} title={only ? "Show every setting" : "Show what you changed alone"} data-testid="print-changed">
                {changed} changed
              </Button>
              <button type="button" onClick={() => onChange(resetOf(own) as Record<string, null>)} title={`Put back every setting changed of ${whose}`} aria-label={`Reset every changed setting of ${whose}`} className={RESET}>
                <RotateCcwIcon className="size-3.5" />
              </button>
            </>
          )}
          <Button size="sm" variant={advanced ? "active" : "outline"} aria-pressed={advanced} onClick={() => switchAdvanced(!advanced)} title={advanced ? "Show the simple settings alone, as OrcaSlicer does out of its advanced mode" : "Show every setting, as OrcaSlicer does in its advanced mode"}>
            Advanced
          </Button>
        </div>
        {!finding && (
          <div role="tablist" aria-label={`Kinds of settings of ${whose}`} className="flex gap-4 overflow-x-auto px-3 [scrollbar-width:none]">
            {shown.map((t) => (
              <button key={t.name} type="button" role="tab" aria-selected={t === here} onClick={() => setTab(t.name)} className={cn("-mb-px relative shrink-0 cursor-pointer border-b-2 pt-1 pb-1.5 text-meta transition-colors", t === here ? "border-primary font-medium text-foreground" : "border-transparent text-muted-foreground hover:text-foreground")}>
                {t.name}
                {t.groups.some((g) => g.options.some((o) => o.key in own)) && <span role="img" aria-label="with changes" className="-right-2 absolute top-1 size-1.5 rounded-full bg-primary" />}
              </button>
            ))}
          </div>
        )}
      </div>
      <div className="pb-3">
        {groups.map((g) => (
          <fieldset key={g.name} className="pt-2">
            <legend className="contents">
              <span className="block px-3 pb-0.5 font-medium text-foreground text-meta">{g.name}</span>
            </legend>
            {g.options.map((o) => (
              <SettingRow
                key={`${whose} ${o.key}`}
                option={o}
                valueOf={valueOf}
                under={under(o.key)}
                changed={o.key in own}
                asked={o.key in asked}
                // A filament's is named for the setting of the printer's or the process's it stands in place of.
                stands={o.own && valueOf(o.key) === NONE ? under(o.key.slice("filament_".length)).split(",")[0] : undefined}
                onChange={(to) => onChange(settingTo(o.key, to, valueOf, under))}
              />
            ))}
          </fieldset>
        ))}
        {!groups.length && <p className="px-3 py-4 text-center text-dim text-meta">{only && words.length ? "None of the changed settings is called that." : "No setting is called that."}</p>}
      </div>
    </div>
  );
}
