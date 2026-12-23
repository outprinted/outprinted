import { BUILD123D } from "../cad/build123d/names";
import { buildIfChanged, refusedByHand } from "../commands/draft";
import { letGo } from "../document/session";
import { news, notesOf, readerOf, reported } from "../engine/output/report";
import type { AgentDoc } from "./document";
import type { UIMessageChunk } from "@platform/agent/protocol.ts";

/**
 * After an ACP turn ends with unbuilt workspace changes, builds the project
 * and reports what the build says that its agent was not told before.
 */

interface Observation {
  notes: string[];
  ended?: string;
}

const LET_GO = "Another process of the app wrote this document during this turn, so the turn ended here: nothing more it made could be saved, and what was saved before stays. Send your message again.";

/** `reader`: the ACP session the notes go to, as its tool calls name it (routes.ts). */
export function observer(s: AgentDoc, emit: (chunk: UIMessageChunk) => void, reader: string) {
  return async ({ label, asked }: { label: string; asked: ReadonlySet<string> }): Promise<Observation> => {
    const notes: string[] = [];
    const before = s.report;
    const made = s.shown?.output;
    const had = s.history.length;
    const built = await buildIfChanged(s, label);
    if (letGo(s)) return { notes, ended: LET_GO };
    if (built && refusedByHand(built)) {
      notes.push(`(Your changes — ${label} — were not built. ${built.error})`);
    } else if (built?.ok && had && s.history.length === had) {
      notes.push(`(The project is version ${had} again after your changes — ${label} — so no version was made, and the build that failed is gone.)`);
    } else if (built?.ok && made && s.shown?.output === made) {
      const said = (await notesOf(s)).map((n) => `\n${n.text}`).join("");
      notes.push(`(Saved as a version after your changes — ${label}. A note is not built, so the part is as it was.)${said}`);
    } else if (built) {
      const said = await reported(s, built, before, asked);
      emit({ type: "data-build", data: { label, report: said.report } });
      notes.push([`(The project was built after your changes — ${label} — ${said.report.ok ? "ok" : "it did not build"}.)`, ...news(said, readerOf(s, reader))].join("\n"));
    }
    if (s.repeatedCheck) notes.push(`(check_params has answered twice for this program. It will not change until ${BUILD123D.main} does: edit the line it names, or say in your reply why the range is right.)`);
    s.repeatedCheck = false;
    return { notes };
  };
}
