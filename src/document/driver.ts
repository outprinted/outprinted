import { perProcess } from "@platform/shared/process.ts";
import type { Sender } from "@platform/agent/protocol.ts";
import type { Author } from "@platform/agent/author.ts";
import { registerDriverKeys } from "../store/storage";
import type { Session } from "./session";

/**
 * Seam between the document core and the in-app agent (`src/agent/`).
 * Defaults to a no-op driver so the core never imports `src/agent/`; the agent
 * installs its implementation at startup (`registerDriver`) to track turn
 * locks, attribution, metrics, and opaque persisted state (`session.bag`).
 */

/** What the driver keeps on a document, by its own keys: stored and restored as written, read by nothing of the core (session.ts `bag`). */
export type Bag = Record<string, unknown>;

/** The work holding a document now: its id, and when it began, which the one-writer rule's refusal says. */
interface Holder {
  work: string;
  since: number;
}

/** What a piece of work spent, told to the driver as it is spent: a render of one of its changes and how long it took, a build of its workspace, a parameter check's time. */
interface Count {
  renderMs?: number;
  build?: true;
  sweepMs?: number;
}

export interface Driver {
  /** The work holding the document now, in this process; undefined when none does. */
  holder(s: Session): Holder | undefined;
  /** Whether work holds the document by this id in this process, whether or not the document is held in memory here. */
  held(doc: string): boolean;
  /** Hear work take a document (`true`) or let it go, on any document; the function returned stops hearing. */
  listen(fn: (doc: string, held: boolean) => void): () => void;
  /** A piece of work done on the document, by its id: who did it, the model by its full name, whether it has ended, what it was asked and answered, each on a line, and who sent what it was asked where another document did, where the driver kept them (History's header of a turn). Undefined for an id the driver has no record of. */
  work(s: Session, id: string): { by: Author; ended: boolean; asked?: string; answered?: string; from?: Sender[] } | undefined;
  /** What a piece of work on the document spent (`Count`), as the driver keeps it. */
  counted(s: Session, id: string, count: Count): void;
  /** A model's name where a line has little room, as History shows who made each version. */
  modelName(model: string): string;
  /** What a copy of a document starts with of the original's bag. */
  copy(bag: Bag): Bag;
  /** The keys it keeps on a document, by name: a document holding one is one work was done in, even while its program is empty (store/storage.ts `driverKept`). */
  keys: readonly string[];
}

/** No driver: what the core answers itself. */
export const NONE: Driver = {
  holder: () => undefined,
  held: () => false,
  listen: () => () => {},
  work: () => undefined,
  counted: () => {},
  modelName: (model) => model,
  copy: () => ({}),
  keys: [],
};

const driverSlot = perProcess<{ current: Driver }>("document-driver", () => ({ current: NONE }));

export const driver = (): Driver => driverSlot.current;

export function registerDriver(d: Driver): void {
  driverSlot.current = d;
  registerDriverKeys({ keys: d.keys });
}

/**
 * What the person finished on a page of their own for a chat turn that
 * left it to them (a command whose result asks, commands.ts Result
 * `asks`: a measuring sheet), done: the document; the next message of that
 * conversation, in words, with its pictures in the order the words name
 * them; the model and effort of the turn that asked, which it goes to; and
 * the request that said Done, whose body the core reads nothing of.
 */
export interface Answered {
  doc: Session;
  message: { text: string; files: Array<{ url: string; mediaType: string }> };
  model?: string;
  effort?: string;
  request: Request;
}

type AnswersSender = (answered: Answered) => Promise<{ sent: boolean; error?: string }> | undefined;

const answersSlot = perProcess<{ current: AnswersSender }>("document-answers-sender", () => ({ current: () => undefined }));

/** Sends measuring sheet answers on as the next message of the conversation when an agent is registered. */
export const sendAnswersOn = (answered: Answered): Promise<{ sent: boolean; error?: string }> | undefined => answersSlot.current(answered);

export function registerAnswersSender(fn: AnswersSender): void {
  answersSlot.current = fn;
}

/** A brief for a part's agent from its project's lead (projects.ts), as the lead or the person's own agent gives it (commands/project.ts brief_part). */
export interface Briefing {
  part: Session;
  project: Session;
  text: string;
}

/** Whether the part's agent took the brief: started now, or queued behind the turn running on it or the turns running at once; else why not. */
export type Briefed = { started: true } | { queued: string } | { refused: string };

type Briefer = (briefing: Briefing) => Promise<Briefed>;

const brieferSlot = perProcess<{ current: Briefer | undefined }>("document-briefer", () => ({ current: undefined }));

/** Brief a part's agent where the app's agent is installed (src/agent/lead.ts). */
export const briefOn = (briefing: Briefing): Promise<Briefed> => brieferSlot.current?.(briefing) ?? Promise.resolve({ refused: "the app's own agent is off, so no part's agent can be briefed: work on the part yourself (open_document with its id)" });

export function registerBriefer(fn: Briefer): void {
  brieferSlot.current = fn;
}
