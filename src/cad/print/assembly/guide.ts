import { memo, perProcess } from "@platform/shared/process.ts";
import type { Session } from "../../../document/session";
import { madeOnce, readMade } from "../../../engine/build/outputs";
import { renderProgram, timeoutFrom } from "../../../engine/build/runner";
import { refOf, withProject } from "../../../store/project";
import { listOf, partKey } from "../bom/lists";
import { inferTools } from "../bom/tools";
import type { Bought } from "../bom/types";
import { readInventory } from "../inventory/store";
import { parseFastenerProfile, renderFastener1to1Svg } from "./fastenerSvg";
import type { AssemblyGuide, GuideKitItem, GuideStep } from "./types";

/**
 * Generates and caches progressive HLR assembly guides per build (`runner.py`
 * `format: "guide"`), enriching them with BOM purchase status, auto-inferred
 * tools, and 1:1 actual-size fastener silhouettes.
 */

interface RawGuide {
  title: string;
  items: Array<{
    letter: string;
    name: string;
    kind: "printed" | "bought";
    count: number;
    steps: number[];
    thumbSvg: string;
  }>;
  steps: GuideStep[];
}

/** Remember guide generation failures per build output key so refetches do not re-run a failing Python program. */
const failedGuides = perProcess("assembly-guide-failures", () => memo<string, string>({ most: 64 }));

/** Generate (or load cached) progressive HLR vector SVGs for the session's current build. */
async function rawGuideOf(s: Session): Promise<RawGuide | { refused: string } | null> {
  const { shown } = s;
  if (!shown) return null;
  const empty = shown.report.diagnostics.find((d) => d.code === "empty-geometry");
  if (empty) return { refused: `there is nothing to draw: ${empty.message}` };

  const priorFailure = failedGuides.peek(shown.output);
  if (priorFailure) return { refused: priorFailure.value };

  const cacheName = `${shown.output}.guide.json`;
  const readCached = async (): Promise<RawGuide | null> => {
    const raw = await readMade(cacheName);
    if (!raw) return null;
    try {
      return JSON.parse(new TextDecoder().decode(raw)) as RawGuide;
    } catch {
      return null;
    }
  };

  const cached = await readCached();
  if (cached) return cached;

  let refused: string | undefined;
  await madeOnce(cacheName, async () => {
    const ran = await withProject(refOf(shown), () => renderProgram(shown.code, { format: "guide", timeoutMs: timeoutFrom(shown.ms), now: true }));
    if (!ran.ok || !ran.output.length) {
      refused = ran.errors[0] ?? "could not generate the assembly guide for this build";
      throw new Error(refused);
    }
    return new Uint8Array(ran.output);
  }).catch((err) => {
    if (!refused) refused = err instanceof Error ? err.message : String(err);
  });

  if (refused) {
    failedGuides.get(shown.output, () => refused!);
    return { refused };
  }
  return (await readCached()) ?? { refused: "the assembly guide could not be read back from cache" };
}

/** Assemble the complete guide for `s`, combining cached HLR SVGs with live BOM stock and ticks. */
export async function assemblyGuideOf(s: Session): Promise<AssemblyGuide | { refused: string } | null> {
  const { shown } = s;
  if (!shown) return null;
  const raw = await rawGuideOf(s);
  if (!raw || "refused" in raw) return raw;

  const bought = (shown.read.bought as Bought[] | undefined) ?? [];
  const stock = bought.length ? await readInventory() : [];
  const byKey = new Map<string, Bought>();
  for (const b of bought) byKey.set(partKey(b.name), b);

  const items: GuideKitItem[] = raw.items.map((item) => {
    if (item.kind !== "bought") return item;
    const matched = byKey.get(partKey(item.name));
    const status = matched ? listOf(matched, s.purchases, stock) : undefined;
    const profile = parseFastenerProfile({ name: item.name, specs: matched?.specs });
    const trueSize = profile ? renderFastener1to1Svg(profile) : null;
    return {
      ...item,
      ...(status ? { status } : {}),
      ...(trueSize ? { trueSizeSvg: trueSize.svg } : {}),
    };
  });

  // Infer tools only from bought hardware that actually appears in post-print assembly steps.
  const shownBoughtKeys = new Set(items.filter((i) => i.kind === "bought").map((i) => partKey(i.name)));
  const tools = inferTools(bought.filter((b) => shownBoughtKeys.has(partKey(b.name))));
  return {
    title: s.title?.trim() || raw.title || "Part",
    rev: s.rev,
    items,
    tools,
    steps: raw.steps,
    ticked: s.ticked ?? [],
  };
}
