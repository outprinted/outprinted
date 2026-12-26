import { SHOP } from "../cad/print/bom/shop";
import { AMS } from "../cad/print/requests";
import { SAFETY, STEPS, STUDY, TRY } from "../cad/requests";
import { afterRead, type Session, viewOf } from "../document/session";
import { fixRequest, NOTHING_TO_FIX, problemsOf } from "../engine/checks/checks";

export interface Worded {
  readonly name: string;
  /** The command it takes: not offered at a door that has it off (Labs, table.ts). */
  readonly needs?: string;
  readonly prompt: { readonly description: string; readonly text?: { readonly name: string; readonly describe: string } };
  words(s: Session, text: string): Promise<{ text: string } | { refused: string }>;
}

const FIX: Worded = {
  name: "fix",
  prompt: {
    description: "Fix every problem the checks flag on a document's part as built, in the words the app's report gives them.",
  },
  async words(s) {
    await afterRead(s);
    const problems = problemsOf((await viewOf(s)).checks);
    return problems.length ? { text: fixRequest(problems, s.history.length) } : { refused: NOTHING_TO_FIX };
  },
};

export const requests = (): readonly Worded[] => [FIX, SHOP, AMS, TRY, STEPS, STUDY, SAFETY];

export const requestNamed = (name: string): Worded | undefined => requests().find((r) => r.name === name);
