import { execFile } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { openExternalBrowser } from "@platform/desktop/core.ts";

/**
 * A star on GitHub for the app's repository, asked for in a terminal: once,
 * as the app keeps that it asked, and given only where the person says yes.
 * Enter is a no, and so is a minute without an answer.
 */

const GITHUB = "https://github.com/";
const ANSWER_MS = 60_000;
const GH_MS = 15_000;

/** Whether GitHub's own command did what it is told; what it prints is read by nobody, as it may be the person's token. */
const gh = (...told: string[]): Promise<boolean> => new Promise((resolve) => execFile("gh", told, { timeout: GH_MS, windowsHide: true }, (error) => resolve(!error)));

type Terminal = { readonly input: NodeJS.ReadableStream & { isTTY?: boolean }; readonly output: NodeJS.WritableStream & { isTTY?: boolean } };

/** An agent or a script that runs the command has no terminal, or one that says it is none to a person (`dumb`): there is nobody to ask. */
const person = ({ input, output }: Terminal) => !!input.isTTY && !!output.isTTY && process.env.TERM !== "dumb";

/** Whether the person answers yes: any other answer, none in time, and leaving with Ctrl+C or Ctrl+D are a no. */
async function yes(question: string, { input, output }: Terminal): Promise<boolean> {
  const asking = createInterface({ input, output });
  const left = new AbortController();
  asking.once("close", () => left.abort());
  try {
    return /^y(es)?$/i.test((await asking.question(question, { signal: AbortSignal.any([left.signal, AbortSignal.timeout(ANSWER_MS)]) })).trim());
  } catch {
    output.write("\n");
    return false;
  } finally {
    asking.close();
  }
}

/** Ask for it where there is a person to ask, a repository on GitHub, and it is `due`: the app then keeps that it was asked for, before it is. */
export async function askForStar({ name, repo }: { readonly name: string; readonly repo?: string }, due: () => Promise<boolean>, say: (line: string) => void, terminal: Terminal = { input: process.stdin, output: process.stdout }): Promise<void> {
  if (!repo?.startsWith(GITHUB) || !person(terminal) || !(await due())) return;
  const signedIn = await gh("auth", "token", "--hostname", "github.com");
  if (!(await yes(`\nStar ${name} on GitHub${signedIn ? " with your gh login" : ""}? It helps others find it. [y/N] `, terminal))) return;
  if (signedIn && (await gh("api", "--hostname", "github.com", "--method", "PUT", "--silent", `user/starred/${repo.slice(GITHUB.length)}`))) return say("Starred. Thank you!");
  say(`Star it at ${repo}`);
  openExternalBrowser(repo);
}
