import type { Command } from "@platform/chat/Composer.tsx";
import { brand } from "../../shared/built";
import { CAD_PAGE_WORDS } from "../../ui/cad/words";
import { CAD_COMMANDS, CAD_LINKS, CAD_REQUESTS } from "../../ui/cad/workbench";
import { CAD_EXPORTS, CAD_OPENERS } from "../../ui/workbench/exports";

/**
 * The message box's commands, typed after a / (Composer): each one a
 * shortcut to something a button already does, run by the same code — the
 * workbench's own as it hands them over (src/ui/workbench/rail.ts
 * `Commands`), the conversation's here — and offered only while that
 * button would do it; one that cannot run while the model works is refused
 * then, not queued as words. The export menu's openers (/bambu) and its
 * downloads that have a command (/3mf, /stl, /zip) are its entries'
 * (src/ui/workbench/exports.ts), in the menu's order. Some ask the agent
 * something (agent.ts prepare): /adversarial-review, a review of the part
 * as built, the words after it saying where to look first; /shop, a
 * shop's page for each part to buy that has none, the words after it naming
 * the shop, which the BOM offers too (Bom.tsx); /ams, the Print
 * tab's "Optimize for AMS", for a part that prints in more than one filament; /try,
 * /steps, /study and /safety, what the bar over the stage adds
 * (src/ui/cad/tabs/StageTabs.tsx), the words after each saying what of it; and
 * /bug, a report to the people who build the app, written up from the
 * words after it and the conversation, which the agent also sends unasked
 * (report_issue). /picture and /clip say what they save as the stage's
 * pictures are named (words.ts). /publish and /kits open the part menu's
 * Publish and Kits (src/ui/workbench/siteDialogs.ts).
 */
const commandsOf = () => [
  ...CAD_OPENERS.map((o) => o.command),
  ...CAD_EXPORTS.flatMap((e) => (e.command ? [e.command] : [])),
  ...CAD_COMMANDS.map((c) => ({ name: c.name, description: c.description })),
  ...CAD_REQUESTS.map((r) => ({ name: r.name, ...r.command })),
  { name: "picture", description: CAD_PAGE_WORDS.pictures.picture },
  { name: "clip", description: CAD_PAGE_WORDS.pictures.clip },
  { name: "draw", description: "Draw a 3D sketch or annotate the part in the viewport" },
  { name: "adversarial-review", description: "The agent hunts for what is wrong with the part; words after it say where to look first", takesText: true },
  { name: "bug", description: `The agent reports a problem with ${brand().name} itself to the people who build it; words after it say what went wrong`, takesText: true },
  { name: "undo", description: "Back one version, as Undo" },
  { name: "redo", description: "Forward again over what Undo went back over, as Redo" },
  { name: "revert", description: "Take back the last turn that changed the part, as its revert this turn" },
  { name: "continue", description: "Carry on where the last turn stopped" },
  { name: "duplicate", description: "Copy this document into a new one and open it" },
  { name: "publish", description: `Put the part on a page at ${brand().domain ?? "the site"} anyone with its link can open, as the part's menu does` },
  { name: "kits", description: "Find a kit people published, and install it into this part" },
  { name: "new", description: "Start a new document" },
  { name: "clear", description: "Start a new conversation: this one stays in the conversation's menu, to go back to" },
];

type SlashName = "picture" | "clip" | "draw" | "adversarial-review" | "bug" | "undo" | "redo" | "revert" | "continue" | "duplicate" | "publish" | "kits" | "new" | "clear";

/**
 * Every command, with what it runs now, or none while it cannot: the box
 * offers only those that can, and knows the rest by name. A plugin's link
 * that names a command (src/ui/cad/workbench.tsx `CAD_LINKS`) opens its page in a tab of its
 * own, as the app bar's menu does, and sits after the commands that run on
 * the workbench (/print, /bom), with the views — after the downloads where
 * there are none; one that takes a name the box has already is refused.
 */
export function slashCommands(run: Record<SlashName, ((text: string) => void) | undefined> & { readonly [download: string]: ((text: string) => void) | undefined }): Command[] {
  const own = commandsOf().map((c): Command => ({ ...c, run: run[c.name] }));
  const links = CAD_LINKS.flatMap((l): Command[] => (l.command ? [{ ...l.command, run: () => window.open(l.href, "_blank") }] : []));
  for (const p of links) if (own.some((c) => c.name === p.name) || links.filter((q) => q.name === p.name).length > 1) throw new Error(`two commands of the message box are named /${p.name}`);
  const after = new Set([...CAD_OPENERS.map((o) => o.command.name), ...CAD_EXPORTS.flatMap((e) => (e.command ? [e.command.name] : [])), ...CAD_COMMANDS.map((c) => c.name)]);
  const at = own.reduce((last, c, i) => (after.has(c.name) ? i + 1 : last), 0);
  return [...own.slice(0, at), ...links, ...own.slice(at)];
}
