import type { Worded } from "../../commands/requests";
import { printsInColors } from "./shared";

/** "Optimize for AMS printing": the part reworked so its filament changes waste less, print's request (src/commands/requests.ts), offered for a part that prints in more than one filament. */
export const AMS: Worded = {
  name: "ams",
  prompt: { description: "Rework a document's part so an AMS wastes less filament on it, measured with check_print before and after." },
  async words(s) {
    return printsInColors(s.shown?.report) ? { text: amsRequest() } : { refused: ONE_FILAMENT };
  },
};

/** What /ams answers for a part that prints in one filament: the app's refusal and the MCP prompt's. */
export const ONE_FILAMENT = "The part as built prints in one filament: there is no filament change to cut.";

/**
 * "Optimize for AMS" on the Print tab and /ams: the part reworked
 * so an AMS wastes less filament on it — the app's request (the agent's
 * agent.ts prepare) and the MCP server's prompt, in the same words. Every layer
 * that holds more than one color costs a swap per extra color, each with
 * its flush and its prime tower, so what saves most is a color kept to the
 * few layers it is seen in, on layer lines, and layers of one color each:
 * a planetary fidget with its top band one color over a body of another
 * prints with one swap. What the agent compares is check_print's, read
 * from the slicer's G-code (slice.ts), before and after. The request
 * names an AMS and filament, so the build reports keep their printing
 * advice (advice.ts).
 */
export function amsRequest(): string {
  return [
    "Rework the part so an AMS wastes less filament printing it, without changing what it looks like from where it is seen.",
    "First run check_print and note its filament changes: the swaps, the grams flushed and in the prime tower, and the layer height the slice uses.",
    "Each layer that holds more than one color costs a swap per extra color, each with its flush. So: keep each color to the few layers it is seen in — the top or bottom layers of the face it shows on, an inlay three layers deep rather than through the part; put every color boundary on a layer line, a whole number of layers up from the bed at that layer height, the first layer at its own; and give each layer as few colors as you can — details of one color on the same layers, and where a whole band of the part can take one color, the color changing once, at a layer line, rather than on every layer.",
    "Keep the part's outside shape and sizes, and what it looks like from where it is used; how deep a color goes into the part is not seen, so change it as the layers need, its parameter's range with it. Change the program where it makes the colors, then run check_print again on the new build.",
    "Then reply, as text the person reads, with check_print's numbers before and after — swaps, grams flushed, grams in the prime tower — and what you changed to save them; this turn that is the reply, not the short handover. Where nothing can be saved without changing how the part looks, say so and change nothing.",
  ].join("\n\n");
}
