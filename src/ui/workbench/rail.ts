import type { ComponentType, ReactNode, RefObject } from "react";
import type { Example } from "../../shared/examples";
import type { DocumentView } from "../../shared/types";
import type { StageHandle } from "../cad/stage";
import type { DocumentEvent } from "../state/document";
import type { PanelEdits } from "../state/panel";
import type { DocumentSummary } from "./AppBar";
import type { Layout } from "./layout";

/** Props passed from the inspector to a document tab (Print tab and its BOM). */
export interface TabProps {
  sessionId: string;
  view: DocumentView | null;
  build: string | null | undefined;
  project?: string;
  edits: PanelEdits;
  busy: boolean;
  ask(a: Ask): void;
  /** No rail takes a button's request: it is copied for the person's own agent (`useOwnAgent`, copy.tsx). */
  own: boolean;
  asks: boolean;
}

/**
 * What the workbench offers whatever answers its buttons (src/routes/index.tsx):
 * a rail beside the model (the agent's conversation), and one way for a button
 * to ask. Where no rail is active, a button copies the request it would have
 * sent, for the person to paste into an agent of their own (`useOwnAgent`,
 * copy.tsx). What the person points at on the stage, and what a turn is sent
 * with of it, the rail reads from the stage (src/ui/cad/stage.tsx).
 */

/**
 * What a button of the workbench asks: one of the requests the server words
 * for the document as it stands, by its name (src/commands/requests.ts; the
 * copy route, src/routes/api/session/$id/request.ts, and the MCP prompt of
 * the same name) — Fix, and the page's (`CAD_REQUESTS`), with `text` the words
 * that go with it — or words of the button's own: put in the message box for
 * the person to go on from, `add` after what they are writing rather than in
 * its place, or, with `send`, sent as they are, being the person's own.
 */
export type Ask = { request: string; text?: string } | { words: string; add?: boolean; send?: true };

/** What the agent is at, as a turn runs: the few words the stage shows by the part, and the text of its edits since it last built, which say what it is writing. */
export interface Doing {
  said: string;
  writing: string;
}

/** On a phone, the view showing: the model, the rail, or the program's controls. */
export type Pane = "model" | "rail" | "controls";

/**
 * The workbench's commands, by name, each with what it runs now or none
 * while it cannot: what a message box may offer as shortcuts to its
 * buttons. Besides its own, the export menu's openers and downloads
 * (`CAD_OPENERS`, `CAD_EXPORTS`), and workbench tab commands (`CAD_COMMANDS`:
 * /print, /bom).
 */
export type Commands = Record<"picture" | "clip" | "draw" | "undo" | "redo" | "duplicate" | "publish" | "kits" | "new", (() => void) | undefined> & { readonly [command: string]: (() => void) | undefined };

/** What the workbench is and has, as it draws the document open, handed to the rail. */
export interface Bench {
  sessionId: string | null;
  view: DocumentView | null;
  /** The document has a build on screen. */
  onScreen: boolean;
  /** What the document waits on the person for (`CAD_WAIT`: a measuring sheet out, not done); none while nothing does. */
  waiting: ReactNode;
  /** The person's documents, the examples, and opening one. */
  documents: DocumentSummary[];
  examples: Example[];
  openExample: (id: string) => void;
  /** Open another document of the person's: where a message from another part of the project links it. */
  openDocument: (id: string) => void;
  /** Where the rail is: its width and whether it is open, kept in this browser; on a phone, the view showing. */
  layout: Layout;
  setLayout: (patch: Partial<Layout>) => void;
  phone: boolean;
  pane: Pane;
  setPane: (pane: Pane) => void;
  /** What the stage gives the rail: what is pointed at, what a turn is sent with, a picture of it. Read as the rail draws (`aside`) and as it sends, never as `useRail` runs: the stage's hook runs after the rail's. */
  stage: RefObject<StageHandle | null>;
  /** Opens a project file in the Files tab. */
  showFile: (path: string) => void;
  /** Opens the Parameters tab in the inspector. */
  showParams: () => void;
}

/** What the rail gives the workbench back, made anew in each of its renders. */
export interface Rail {
  /** Work this page sent is under way on the document: the workbench's own edits wait until it ends. */
  busy: boolean;
  /** Work from another tab or window is: nothing new is asked meanwhile. */
  elsewhere: boolean;
  /** What the agent is at, while it works on the document. */
  doing?: Doing;
  /** The server answers a message on the document: it has it, so a reload finds the turn. */
  answering: boolean;
  /** Each change event of the document's, as the page hears it. */
  onEvent: (ev: DocumentEvent) => void;
  /** A button's request, sent the rail's way. */
  ask: (a: Ask) => void;
  /** The rail beside the model, with what resizes it, told the workbench's commands as they stand. */
  aside: (commands: Commands) => ReactNode;
}

/** A rail, as the page loads it (src/agent/ui/Conversation.tsx). */
export interface RailModule {
  /** What the rail is called, as its toggle in the app bar says: "Hide the conversation". */
  name: string;
  /** The phone's tab for it. */
  tab: ReactNode;
  /** What the rail keeps whichever document is open, drawn around the workbench, which is made anew for each document. */
  Around: ComponentType<{ children: ReactNode; enabled?: boolean }>;
  /** The rail on the document open: a hook, called in every render of the workbench. */
  useRail: (bench: Bench) => Rail;
}
