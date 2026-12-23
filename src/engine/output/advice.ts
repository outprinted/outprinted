import { PRINTING } from "../../cad/print/advice";

/**
 * Advice a plugin's diagnostics carry, said apart from the faults and
 * observations: print's printing advice applies by default unless explicitly
 * ruled out (`byDefault`, `ruledOut`), while opt-in advice applies only where
 * asked. A build's report has a key and a heading of lines for each
 * (output/report.ts `reported`), a check may run under its advice (check.ts
 * `advice`, with an optional `quick` check when neither asked nor ruled out),
 * and the doors say which are asked: the app's agent by its turn's request and
 * its project (`adviceAsked`), MCP every one, its client's request not known to
 * it.
 */
export interface Advice {
  /** The report's key for it, a check's `advice` and what a door asks ("printing"). */
  readonly key: string;
  /** The heading of its lines ("printing advice"). */
  readonly title: string;
  /** The diagnostics it collects, by their category ("printing"). */
  readonly category: string;
  /** Whether this advice applies by default unless explicitly ruled out (`ruledOut`). */
  readonly byDefault?: true;
  /** Whether a request asks for it (print's: one that reads like printing) or rules it out; undefined where it says nothing of it. */
  asked(request: string): boolean | undefined;
  /** Whether the project is made for it as it stands, which holds whatever language it was asked for in, and turns after. */
  made(project: Project): Promise<boolean>;
}

/** A program and the files beside it. */
export interface Project {
  code: string;
  filesId?: string;
}

/** Every advice, in order. */
export const advice = (): readonly Advice[] => [PRINTING];

/** Key carried in `asked` when a request explicitly rules an advice out (e.g. `"not for 3D printing"` → `"!printing"`). */
export const ruledOut = (key: string): string => `!${key}`;

/** Whether `a` applies under `asked`: explicitly asked, or default-on and not ruled out. */
export const adviceApplies = (a: Pick<Advice, "key" | "byDefault">, asked: ReadonlySet<string>): boolean =>
  asked.has(a.key) || (!!a.byDefault && !asked.has(ruledOut(a.key)));

/** The keys of the advice a request asks for (or its project is made for where the request does not say), or explicitly rules out (`ruledOut`), in the list's order. */
export async function adviceAsked(request: string, project: Project): Promise<string[]> {
  const asked = await Promise.all(
    advice().map(async (a) => {
      const said = a.asked(request);
      if (said === false) return [ruledOut(a.key)];
      return (said ?? (await a.made(project).catch(() => false))) ? [a.key] : [];
    }),
  );
  return asked.flat();
}

/** Every advice's key: what a door whose request is not known asks (MCP's). */
export const everyAdvice = (): ReadonlySet<string> => new Set(advice().map((a) => a.key));
