import { CheckIcon, ChevronDownIcon, RotateCcwIcon, SearchIcon, SlidersHorizontalIcon } from "lucide-react";
import { type KeyboardEvent, type ReactNode, useState } from "react";
import { Button } from "@platform/ui/button.tsx";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@platform/ui/collapsible.tsx";
import { DropdownMenu, DropdownMenuContent, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from "@platform/ui/dropdown-menu.tsx";
import { Popover } from "@platform/ui/popover.tsx";
import { cn } from "@platform/ui/utils.ts";
import { capital, plural } from "@platform/shared/fmt.ts";
import type { PrintPlan } from "../../../cad/print/file";
import type { PresetsFor, PrintFilament } from "../../../cad/print/jobs";
import { FILAMENT_TABS, optionOf, optionValue, type ValueOf } from "../../../cad/print/options";
import type { FilamentProfile } from "../../../cad/print/printers";
import { grams, presetSaid } from "../../../cad/print/shared";
import { sliceAt } from "../../../cad/print/sliced";
import { colorName, runwayWarning, slotWords, type Spool, spoolFor, spoolWords } from "../../../cad/print/spools";
import { linearLight, rgbOf } from "../../../cad/mesh/triangles";
import { type PrintJob, usePresets, usePresetValues, usePrintSettings } from "./job";
import { LoadedSpools, type useLoaded } from "./Loaded";
import { Part } from "./Part";
import { useActivePrinter, usePickFilamentProfile, usePrinterChosen } from "./Printer";
import { SettingList } from "./SettingList";

/**
 * What the print prints in: a row for each filament, the number it has in
 * the slicer and in the printer's changer, the preset it prints with and
 * its own settings, how much of it the plate chosen takes, and the loaded
 * spool that prints it.
 */
export function Filaments({ job, plan, plate, printer, colorNames, onAms, busy }: { job: PrintJob; plan: PrintPlan; plate: number; printer: ReturnType<typeof useLoaded>; colorNames: Record<string, string>; onAms?: () => void; busy: boolean }) {
  const presets = usePresets();
  const spools = printer.loaded && "spools" in printer.loaded ? printer.loaded.spools : undefined;
  const slice = sliceAt(job.slices, plate);
  const several = plan.plates.length > 1;
  const wasted = slice ? slice.flushed + slice.tower : 0;
  const changes = plan.plates.some((_, i) => plan.filaments.filter((f) => f.plates.includes(i)).length > 1);
  return (
    <Part title="Filament" testid="print-filaments" aside={<StartsFrom plan={plan} />}>
      <ul className="-mx-3">
        {plan.filaments.map(
          (slot, i) =>
            // The number of a piece left off stays its own in the slicer, with nothing to print in it.
            slot.plates.length > 0 && (
              <Slot
                key={slot.key}
                n={i + 1}
                job={job}
                plan={plan}
                slot={slot}
                presets={presets}
                spools={spools}
                type={job.slices?.projectFilaments[i]?.type ?? slot.material}
                weight={slice?.grams[i]}
                here={slot.plates.includes(plate)}
                called={slot.color ? colorNames[slot.color.toLowerCase()] : undefined}
              />
            ),
        )}
      </ul>
      {slice && slice.swaps > 0 && (
        <p className="mt-1.5 text-meta text-muted-foreground" data-testid="print-swaps">
          {plural(slice.swaps, "filament change")}
          {several ? ` on plate ${plate + 1}` : ""}: {grams(wasted)} flushed out and in the prime tower, counted above.
        </p>
      )}
      {onAms && changes && (
        <div className="mt-1.5 flex items-center gap-2">
          <p className="min-w-0 flex-1 text-dim text-meta">Every layer in two colors costs a change. The agent can keep the colors to fewer layers.</p>
          <Button size="xs" variant="outline" disabled={busy} onClick={onAms}>
            Optimize for AMS
          </Button>
        </div>
      )}
      {!printer.none && (
        <Collapsible className="-mx-3 mt-1.5">
          <CollapsibleTrigger className="group flex w-full cursor-pointer items-center gap-1 px-3 py-1 text-left text-meta text-muted-foreground hover:text-foreground">
            <ChevronDownIcon className="-rotate-90 size-3.5 transition-transform group-data-[state=open]:rotate-0" />
            Loaded in the printer
          </CollapsibleTrigger>
          <CollapsibleContent>
            <LoadedSpools {...printer} editable showState={!printer.optIn?.enabled} />
          </CollapsibleContent>
        </Collapsible>
      )}
    </Part>
  );
}

/** Whose presets a filament nobody picked one for starts from, for a printer that has both (printers.ts FilamentProfile). */
function StartsFrom({ plan }: { plan: PrintPlan }) {
  const active = useActivePrinter();
  const from = usePrinterChosen().data?.filamentProfile ?? "auto";
  const pick = usePickFilamentProfile();
  const [refused, setRefused] = useState<string | null>(null);
  if (!active?.genericFilaments) return null;
  const now = plan.material?.profile === "generic" ? "Generic" : "Bambu";
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button size="xs" variant="ghost" data-testid="print-filament-profile" title="Whose presets a filament starts from, until you pick one for it">
          {from === "auto" ? `Auto: ${now}` : now}
          <ChevronDownIcon />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-64">
        <DropdownMenuLabel className="font-normal text-meta text-muted-foreground">{refused ?? "Filaments start from the presets of"}</DropdownMenuLabel>
        <DropdownMenuRadioGroup value={from} onValueChange={(to) => void pick(to as FilamentProfile).then(setRefused)}>
          <DropdownMenuRadioItem value="auto">The loaded spool's maker, else Bambu</DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="bambu">Bambu</DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="generic">Generic</DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Dark ink on a light color, light on a dark one. */
function inkOn(color: string): string {
  const [r, g, b] = (rgbOf(color) ?? [0, 0, 0]).map(linearLight) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.3 ? "#16181c" : "#f4f3ef";
}

interface SlotProps {
  /** Its number, from 1. */
  n: number;
  job: PrintJob;
  plan: PrintPlan;
  slot: PrintFilament;
  presets: PresetsFor | undefined;
  spools: Spool[] | undefined;
  /** Its kind as the slicer names it, which is what a printer says of a spool of it. */
  type: string;
  /** Grams of it on the plate chosen, once that is sliced. */
  weight: number | undefined;
  /** It prints on the plate chosen. */
  here: boolean;
  /** What the program calls its color: "Label". */
  called: string | undefined;
}

function Slot({ n, job, plan, slot, presets, spools, type, weight, here, called }: SlotProps) {
  const [open, setOpen] = useState(false);
  const own = job.choices.filaments?.[slot.key];
  const count = Object.keys(own?.changed ?? {}).length;
  const matched = spools && spoolFor({ color: slot.color, type }, spools);
  const low = matched && weight ? runwayWarning(weight, matched) : undefined;
  const prints = [slot.support ? "supports" : called, slot.color && colorName(slot.color)].filter(Boolean).join(", ");
  // One picked for another printer is here the one of its family this one prints: what the plan is by.
  const preset = own?.preset && presets?.filaments.some((p) => p.name === own.preset) ? own.preset : slot.preset;
  const name = presetSaid(preset);
  return (
    <li className={cn("px-3 py-1", !here && "opacity-55")} title={here ? undefined : "Not on the plate chosen"} data-testid="print-filament" data-key={slot.key}>
      <div className="flex items-center gap-2">
        <span className="inline-flex size-7 shrink-0 items-center justify-center rounded-md border border-border-strong font-medium text-meta tabular-nums" style={slot.color ? { background: slot.color, color: inkOn(slot.color) } : undefined} title={slot.color ?? "No color set"}>
          {n}
        </span>
        <Popover
          align="start"
          className={cn("flex h-9 min-w-0 flex-1 items-center gap-1.5 rounded-md border bg-surface-2 px-2 text-left hover:border-border-strong", own?.preset ? "border-primary/60" : "border-border")}
          // As tall however few are found: one that shrank as it is searched would turn to the button's other side.
          panelClassName="h-110 w-[min(360px,calc(100vw-24px))] p-0"
          title={`Filament ${n}: ${name}`}
          disabled={!presets}
          label={
            <>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-body text-foreground leading-tight">{name}</span>
                {prints && <span className="block truncate text-[11px] text-dim leading-tight">{prints}</span>}
              </span>
              <ChevronDownIcon className="size-4 shrink-0 text-dim" />
            </>
          }
        >
          {(close) => <PresetPicker job={job} plan={plan} slot={slot} presets={presets!} spools={spools} close={close} />}
        </Popover>
        <span className="w-14 shrink-0 text-right font-mono text-foreground text-meta tabular-nums" data-testid="print-filament-grams">
          {here && weight !== undefined ? grams(weight) : ""}
        </span>
        <button
          type="button"
          aria-expanded={open}
          aria-label={`Settings of filament ${n}`}
          title={count ? `${plural(count, "setting")} of it changed` : "Its temperatures, flow, cooling and retraction"}
          onClick={() => setOpen(!open)}
          className={cn("inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md hover:bg-surface-3 pointer-coarse:size-control", count ? "text-primary" : "text-dim hover:text-foreground", open && "bg-surface-3")}
        >
          <SlidersHorizontalIcon className="size-3.5" />
        </button>
      </div>
      {low ? (
        <p className="mt-0.5 pl-9 text-meta text-warning" data-testid="print-filament-runway">
          {capital(low)}
        </p>
      ) : (
        spools &&
        slot.color &&
        here && (
          <p className="mt-0.5 truncate pl-9 text-dim text-meta" data-testid="print-filament-slot">
            {matched ? `In ${slotWords(matched)}: ${spoolWords(matched)}` : `No ${colorName(slot.color)} ${type} is loaded`}
          </p>
        )
      )}
      {open && <SlotSettings job={job} plan={plan} slot={slot} n={n} />}
    </li>
  );
}

/** A filament's own settings, over its preset's. */
function SlotSettings({ job, plan, slot, n }: { job: PrintJob; plan: PrintPlan; slot: PrintFilament; n: number }) {
  const preset = usePresetValues("filament", slot.preset);
  const { now } = usePrintSettings(job, plan);
  const under: ValueOf = (key) => {
    const option = optionOf(key, "filament");
    if (!option) return now(key);
    const value = slot.asked[key] ?? preset?.[key] ?? option.otherwise;
    return optionValue(option, value) ?? value;
  };
  return (
    <div className="mt-1.5 -mr-3 ml-6 border-border border-l">
      <SettingList job={job} tabs={FILAMENT_TABS} scope="filament" whose={`filament ${n}`} own={job.choices.filaments?.[slot.key]?.changed ?? {}} asked={slot.asked} under={under} onChange={(changed) => job.change({ filaments: { [slot.key]: { changed } } })} />
    </div>
  );
}

/** What a preset is found by as it is searched for. */
const wordsOf = (p: PresetsFor["filaments"][number]) => `${p.name} ${p.type} ${p.maker}`.toLowerCase();

/** The printer's filament presets to pick a filament's from: those of the spools loaded first, then by kind, the filament's own kind and the printer's maker before the rest. */
function PresetPicker({ job, plan, slot, presets, spools, close }: { job: PrintJob; plan: PrintPlan; slot: PrintFilament; presets: PresetsFor; spools: Spool[] | undefined; close: () => void }) {
  const [search, setSearch] = useState("");
  const alike = plan.filaments.filter((f) => f.preset === slot.preset);
  const [every, setEvery] = useState(alike.length > 1);
  const make = useActivePrinter()?.make;
  const own = presets.filaments.find((p) => p.name === slot.preset)?.type ?? slot.material;

  const pick = (preset: string | null) => {
    job.change({ filaments: Object.fromEntries((every ? alike : [slot]).map((f) => [f.key, { preset }])) });
    close();
  };
  const words = search.toLowerCase().split(/\s+/).filter(Boolean);
  const found = presets.filaments.filter((p) => words.every((w) => wordsOf(p).includes(w)));
  const makers = [make, "Generic"];
  const rank = (maker: string) => (makers.includes(maker) ? makers.indexOf(maker) : makers.length);
  const types = [...new Set(found.map((p) => p.type))].sort((a, b) => Number(b === own) - Number(a === own) || a.localeCompare(b));
  const loaded = words.length
    ? []
    : (spools ?? []).flatMap((spool) => {
        const said = (spool.preset ?? "").toLowerCase();
        const preset = said && presets.filaments.find((p) => presetSaid(p.name).toLowerCase() === said);
        return preset ? [{ spool, preset }] : [];
      });
  const picked = job.choices.filaments?.[slot.key]?.preset;

  /** Down and Up go through the presets from the search and back to it. */
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const stops = [...e.currentTarget.querySelectorAll<HTMLElement>("input[role=searchbox], button[data-preset]")];
    const next = stops[stops.indexOf(document.activeElement as HTMLElement) + (e.key === "ArrowDown" ? 1 : -1)];
    if (!next) return;
    e.preventDefault();
    next.focus();
  };
  const row = (key: string, preset: string, children: ReactNode) => (
    <button key={key} type="button" data-preset onClick={() => pick(preset)} className="flex w-full cursor-pointer items-center gap-2 px-3 py-1.5 text-left text-body text-foreground outline-none hover:bg-surface-3 focus-visible:bg-surface-3">
      {children}
      {preset === slot.preset && <CheckIcon className="size-4 shrink-0 text-primary" />}
    </button>
  );
  const heading = (said: string) => <p className="px-3 pt-2 pb-0.5 font-medium text-[11px] text-dim uppercase tracking-wide">{said}</p>;
  return (
    <div onKeyDown={onKeyDown}>
      <div className="sticky top-0 z-10 border-border border-b bg-surface-2 p-2">
        <span className="relative block">
          <SearchIcon className="-translate-y-1/2 pointer-events-none absolute top-1/2 left-2 size-3.5 text-dim" />
          <input type="text" role="searchbox" aria-label="Search the filaments" placeholder={`Search ${presets.filaments.length} filaments`} value={search} onChange={(e) => setSearch(e.target.value)} className="h-control w-full rounded-md border border-border bg-background pr-2 pl-7 text-body text-foreground outline-none placeholder:text-dim focus:border-border-strong" />
        </span>
        {alike.length > 1 && (
          <label className="mt-2 flex cursor-pointer items-center gap-1.5 px-1 text-meta text-muted-foreground">
            <input type="checkbox" checked={every} onChange={(e) => setEvery(e.target.checked)} className="size-3.5 accent-[var(--accent)]" />
            For all {alike.length} filaments in {presetSaid(slot.preset)}
          </label>
        )}
      </div>
      <div className="pb-1.5">
        {picked && (
          <button type="button" data-preset onClick={() => pick(null)} className="flex w-full cursor-pointer items-center gap-2 px-3 py-1.5 text-left text-body text-primary outline-none hover:bg-surface-3 focus-visible:bg-surface-3">
            <RotateCcwIcon className="size-3.5" />
            Back to what the print starts from
          </button>
        )}
        {loaded.length > 0 && heading("Loaded in the printer")}
        {loaded.map(({ spool, preset }) =>
          row(
            `loaded ${spool.slot}`,
            preset.name,
            <>
              <span className="size-3.5 shrink-0 rounded-full border border-border-strong" style={spool.color ? { background: spool.color } : undefined} />
              <span className="min-w-0 flex-1 truncate">{presetSaid(preset.name)}</span>
              <span className="shrink-0 text-dim text-meta">{slotWords(spool)}</span>
            </>,
          ),
        )}
        {types.map((type) => (
          <section key={type} aria-label={type}>
            {heading(type)}
            {found
              .filter((p) => p.type === type)
              .sort((a, b) => rank(a.maker) - rank(b.maker))
              .map((p) => row(p.name, p.name, <span className="min-w-0 flex-1 truncate">{presetSaid(p.name)}</span>))}
          </section>
        ))}
        {!found.length && <p className="px-3 py-4 text-center text-dim text-meta">The slicer has no filament called that for this printer.</p>}
      </div>
    </div>
  );
}
