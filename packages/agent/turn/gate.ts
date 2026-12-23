import { abandonOnAbort } from "./run";

/** What the checks said of a project: what is wrong with it, for the model to repair, and what they could not check, for the person to know. */
export interface Verdict {
  state: string;
  unmet: string[];
  unchecked: string[];
}

/**
 * The completion gate checked whenever the model (or an ACP coding agent) tries
 * to finish. A project still as `start` marks it passes unchecked: the turn
 * changed nothing, nor built what it found unbuilt. No `start` holds a turn
 * that was asked to finish the work to the checks, whatever it changed.
 * Refusing the same project state a second time lets the model's explanation
 * stand and ends the turn incomplete.
 */
export function unmetOnce(project: () => string, unmet: () => Promise<Verdict> | Verdict, start: string | undefined) {
  let refused: string | undefined;
  return async (): Promise<Omit<Verdict, "state"> & { again: boolean }> => {
    if (start !== undefined && project() === start) return { unmet: [], unchecked: [], again: false };
    const { state, ...found } = await abandonOnAbort(Promise.resolve(unmet()));
    if (state === refused) return { ...found, again: true };
    refused = found.unmet.length ? state : undefined;
    return { ...found, again: false };
  };
}

/** What the model is told when it tries to finish with something unmet. */
export const notDone = (unmet: string[], again: string) => `Not done yet:\n${unmet.map((f) => `- ${f}`).join("\n")}\n${again}`;

/** The gate's verdict as handed to the model on the follow-up step or ACP prompt. */
export const heldOpen = (verdict: string) =>
  `(The system checked the project as you finished. Your reply stands and the person has read it, but the turn goes on until this is resolved: say what you change, not your reply again. ${verdict})`;
