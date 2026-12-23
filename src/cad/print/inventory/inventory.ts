import { z } from "zod";
import { OK, type Result } from "../../../commands/commands";
import type { PlacedSection } from "../../../commands/guide";
import { json } from "@platform/shared/response.ts";
import { isOwn, printerNow, readPrinterStatus } from "../chosen";
import { formatHmsSummary } from "../bambu/hms";
import { isExternalSlot, slotWords, spoolWords } from "../spools";
import { amountOf, amountWords, byKind } from "./stock";
import { colorsFromPrinter, dropStock, printerLanEnabled, putStock, readInventory, setColorsFromPrinter, setPrinterLan, stockFrom } from "./store";

/**
 * What the person has on hand — magnets, screws, springs, filament — one
 * list for every part, which the agent reads with the `inventory` command,
 * the person keeps on its page through /api/inventory, and the BOM and /shop
 * read.
 */

/**
 * The person's inventory: what they have on hand, the same list for every
 * part, so a part can be sized around a magnet they own and declared by
 * the name the BOM finds it under; and what is loaded in their printer, slot
 * by slot, read from it now, with whether a part in more than one color
 * takes its colors from there, as the person set on the Inventory page.
 */
async function inventory(): Promise<Result> {
  const kinds = byKind(await readInventory());
  const { loaded, printers } = await readPrinterStatus();
  const on = await colorsFromPrinter();
  // A part in several colors prints from the changer's assigned slots, not empty, unassigned, or external spools.
  const pick = on && "spools" in loaded && loaded.spools.some((s) => !s.empty && !s.unassigned && !isExternalSlot(s.slot));
  const now = printerNow();
  const bed = `${now.printer.bed[0]} × ${now.printer.bed[1]} × ${now.printer.bed[2]} mm`;
  const materials = !isOwn(now.printer) ? Object.keys(now.printer.filaments).join(", ") : undefined;
  const printerLine = `Active printer: ${now.printer.name}${now.assumed ? " (assumed default)" : ""} — bed ${bed}${materials ? `; presets: ${materials}` : ""}.`;
  const next = [
    kinds.length &&
      "where the request leaves a bought part open, take one listed here: a parameter that defaults to its size (where several would do, one choice of the listed sizes, not one per dimension), declared for the BOM by the name as written, as the guide declares a bought part, so the BOM finds it among what the person has; say in the reply which one the part takes",
    pick && 'for a part in more than one color, default each color parameter to the color of a loaded slot, as written here (`label_color = "#000000"  # Label`), and say in the reply which slot each color uses',
    !on && "spools" in loaded && "choose a part's colors as the request asks and suits the part, not by what is loaded, and name no slot in the reply",
  ].filter(Boolean);
  return {
    lines: [
      printerLine,
      ...(printers.length > 1
        ? [`Configured Bambu printers: ${printers.map((p) => `${p.name}${p.active ? " [active]" : ""}`).join(", ")}.`]
        : []),
      ...(kinds.length
        ? ["What the person has on hand, the same list for every part:", ...kinds.flatMap(([kind, items]) => [`${kind}:`, ...items.map((s) => `- "${s.name}" — ${amountWords(s.amount)}`)])]
        : ["The person's inventory is empty: nothing is listed as on hand."]),
      ...("spools" in loaded
        ? loaded.spools.length
          ? [
              ...(loaded.state
                ? [
                    `Printer status: ${loaded.state.ready ? "ready" : "busy"} (${loaded.state.code}${loaded.state.progress !== undefined ? `, ${loaded.state.progress}%` : ""}${loaded.state.layer !== undefined && loaded.state.totalLayers ? `, layer ${loaded.state.layer}/${loaded.state.totalLayers}` : ""}${loaded.state.job ? `, ${loaded.state.job}` : ""}${loaded.state.needsPlateClear ? "; confirm build plate is clear before printing" : ""}).`,
                    ...(loaded.state.hms?.length ? [`Active HMS alerts: ${formatHmsSummary(loaded.state.hms)}.`] : []),
                  ]
                : []),
              "Loaded in the printer now:",
              ...loaded.spools.map(
                (s) =>
                  `- ${slotWords(s)}: ${
                    s.empty
                      ? "empty"
                      : [
                          spoolWords(s),
                          s.color,
                          s.left !== undefined && (s.remainGrams !== undefined ? `${s.left}% (~${s.remainGrams} g) left` : `${s.left}% left`),
                        ]
                          .filter(Boolean)
                          .join(", ")
                  }`,
              ),
              ...(pick ? ["The person wants a part in more than one color in the colors of the filament changer's slots, unless they name others."] : []),
              ...(on ? [] : ["The person chooses colors themselves: this is what is loaded, for reference, not colors to use."]),
            ]
          : // A printer with no filament changer and nothing on its holder: a heading with no slot under it read as a list cut short.
            ["Nothing is loaded in the printer: it reports no filament changer and no spool on its holder."]
        : [`What is loaded in the printer is not known. ${loaded.unavailable}`]),
    ],
    exit: OK,
    ...(next.length ? { next: next.join("; ") } : {}),
  };
}

/** The route's answer: the inventory as it is then, and its printer switches. */
const answer = async (items: Awaited<ReturnType<typeof readInventory>>) =>
  json({ ok: true, items, colorsFromPrinter: await colorsFromPrinter(), printerLan: printerLanEnabled() });

export const INVENTORY_COMMAND = {
  schema: z.object({}),
  description: "List the user's on-hand hardware/filament inventory and currently loaded printer spools.",
  readOnly: true,
  anyDocument: true as const,
  run: inventory,
};

export const INVENTORY_SECTION: PlacedSection = {
  id: "inventory",
  text: () =>
    "## What the person has\nBefore you choose a bought part's size, the material, or the colors of a part in more than one color, read inventory: what the person has on hand, and what is loaded in their printer. Where the request leaves the size open, build around one they have: a parameter that defaults to its size — where several would do, one choice of their sizes, not one per dimension, so every setting is one they own — declared by the inventory's name as written, so the BOM finds it among what they have; and say in the reply which one the part takes. A material the use calls for is one the inventory lists, where one suits. Where it says the person wants colors from the printer, take them from the loaded slots unless the request names others, and say in the reply which slot each color uses; where it says they choose colors themselves, what is loaded does not choose them.",
};

/**
 * /api/inventory, as the Inventory page reads it: GET lists it; POST
 * adds a line, or changes the one its id names, the amount as typed
 * ("10", or "" for some); DELETE `?id=` removes one; PATCH updates
 * `{ colorsFromPrinter }` and/or `{ printerLan }`.
 */
export const INVENTORY_ROUTE = {
  GET: async () => answer(await readInventory()),

  POST: async ({ request }: { request: Request }) => {
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body) return json({ ok: false, error: "body is not JSON" }, 400);
    const amount = typeof body.amount === "string" ? amountOf(body.amount) : body.amount === undefined ? undefined : null;
    if (amount === null) return json({ ok: false, error: 'amount is a count ("10"), or empty for some' }, 400);
    const line = stockFrom({ ...body, amount });
    if ("refused" in line) return json({ ok: false, error: line.refused }, 400);
    const items = await putStock(line);
    return "refused" in items ? json({ ok: false, error: items.refused }, 409) : answer(items);
  },

  PATCH: async ({ request }: { request: Request }) => {
    const body = (await request.json().catch(() => null)) as { colorsFromPrinter?: unknown; printerLan?: unknown } | null;
    if (!body || typeof body !== "object" || Array.isArray(body)) return json({ ok: false, error: "body is not JSON" }, 400);
    const hasColors = "colorsFromPrinter" in body && body.colorsFromPrinter !== undefined;
    const hasLan = "printerLan" in body && body.printerLan !== undefined;
    if (!hasColors && !hasLan) return json({ ok: false, error: "colorsFromPrinter or printerLan is required" }, 400);
    if (hasColors && typeof body.colorsFromPrinter !== "boolean") return json({ ok: false, error: "colorsFromPrinter is true or false" }, 400);
    if (hasLan && typeof body.printerLan !== "boolean") return json({ ok: false, error: "printerLan is true or false" }, 400);
    if (hasColors) await setColorsFromPrinter(body.colorsFromPrinter as boolean);
    if (hasLan) setPrinterLan(body.printerLan as boolean);
    return answer(await readInventory());
  },

  DELETE: async ({ request }: { request: Request }) => {
    const id = new URL(request.url).searchParams.get("id");
    if (!id) return json({ ok: false, error: "id names the line to remove" }, 400);
    return answer(await dropStock(id));
  },
};
