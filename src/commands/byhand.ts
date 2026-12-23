import { z } from "zod";
import type { ByHand } from "../document/changes";

/** The most settings, and versions, named; past them, how many more. */
const NAMED = 12;

const some = <T,>(list: T[], said: (one: T) => string) => [...list.slice(0, NAMED).map(said), ...(list.length > NAMED ? [`${list.length - NAMED} more`] : [])];

const named = (v: ByHand["versions"][number]) => `version ${v.version}, "${v.label}"`;

/**
 * What the person changed by hand (document/changes.ts byHand), as an agent
 * is told it through either door: it wrote the values before and, where it
 * is not told, takes theirs for a step of its own that went wrong and puts
 * its own back. `since` says since when, and `read` that its files are to be
 * read again. Files they only added, as a photo with a message, leave the
 * agent's as they were, with nothing in them to keep.
 */
export function byHandLines({ settings, versions, added }: ByHand, since: string, read: boolean): string[] {
  const changed = [...some(settings, (c) => `${c.name} ${c.from} → ${c.to}`), ...some(versions, named)].join("; ");
  return [
    ...(changed ? [`${since} the person changed by hand in the app: ${changed}. Keep it as they set it unless they ask otherwise.${read ? " The files are as that left them: read them before you edit." : ""}`] : []),
    ...(added.length ? [`${since} the person added files in the app: ${some(added, named).join("; ")}.`] : []),
  ];
}

/** A value the person set by hand that a version an agent would make does not keep: theirs, and the one it has. */
export interface Unkept {
  name: string;
  value: string;
  now: string;
}

/** The parameters an agent says the person asked to change, by name, as the calls that make a version take them. */
export const ASKED = z.array(z.string()).optional().describe("user-requested params overriding hand edits");

/**
 * Why a version an agent would make was not made (commands/draft.ts
 * `unkept`): the person's values it does not keep, what to write to keep
 * them where it was a program written (`write`), and how to go on where the
 * person did ask (`asked`, the call again with the names). A value of theirs
 * that what they now ask cannot be made with is theirs to change: asked.
 */
const pyValue = (v: string) => (v === "true" ? "True" : v === "false" ? "False" : v);

export function unkeptLine(unkept: Unkept[], asked: (names: string) => string, write: boolean): string {
  const names = JSON.stringify(unkept.map((u) => u.name));
  return [
    `No version was made: the person set ${some(unkept, (u) => `${u.name} to ${u.value}`).join(", ")} by hand, and this has ${some(unkept, (u) => `${u.name} ${u.now}`).join(", ")}.`,
    ...(write ? [`Unless they asked for that, write ${some(unkept, (u) => `${u.name} = ${pyValue(u.value)}`).join(", ")} back.`] : []),
    `If they asked for it, ${asked(names)}; if what they ask cannot be made with their value, ask them.`,
  ].join(" ");
}
