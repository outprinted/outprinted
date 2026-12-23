import type * as NodeHttp from "node:http";

/**
 * What an app tells the desktop shell of itself beside its brand (built.ts),
 * given to `startElectron` and `runLauncher` by the app's own two programs
 * (release.ts `programs`). Each has a default, so an app says only what is its own.
 */
export interface ShellApp {
  /** What the shell calls the server while it starts or stops, a noun ("engine": "starting the engine for the first time"): default "server". */
  readonly server?: string;
  /** What a person keeps in the app, a plural noun ("notes": "never your notes"): default "files". */
  readonly things?: string;
  /** The page a window opens on when none is asked for: default "/". An app link that came (its scheme the brand's id) goes with it as it came, `?link=<link>`, for the server to take or refuse. */
  readonly home?: string;
  /** The page that says what the app is, which the menus' About opens: default "/". */
  readonly about?: string;
  /** What goes with the person as the app moves from one place it runs to another (this computer, WSL): what they chose, from the server it leaves (`from`) to the one it moves to (`to`). */
  readonly carry?: (from: string, to: string) => Promise<void>;
  /** What the server is started with beside what the shell gives it (home.ts `runtimePaths`, its port and address). */
  readonly serverEnv?: Readonly<Record<string, string>>;
  /** Routes of the app's own the front answers ahead of any server, at the app's address. */
  readonly doors?: readonly Door[];
  /** Links' protocols a window hands to the system's program for them, beside the web's and mail's: another program's, which opens a file the app made. */
  readonly protocols?: readonly string[];
  /** The menus of Linux's desktop entry the app is listed under (freedesktop.org's categories): default Utility. */
  readonly categories?: readonly string[];
}

/** `ShellApp` with every default in place. */
export type Shell = Required<ShellApp>;

/** `app` with what it leaves unsaid the shell's defaults. */
export const shellOf = (app: ShellApp = {}): Shell => ({
  server: "server",
  things: "files",
  home: "/",
  about: "/",
  carry: async () => {},
  serverEnv: {},
  doors: [],
  protocols: [],
  categories: ["Utility"],
  ...app,
});

/**
 * A route the front answers itself (front.ts), at a path of the app's own:
 * one that must answer at the app's address whichever server runs, or while
 * none does. The front answers a request from another host than the app's
 * with 421 and one another site's page sent with 403 before the door sees
 * it, and tells it of every request the server answered well, which may end
 * what the door opened.
 */
export interface Door {
  /** The path it answers. */
  readonly path: string;
  /** What it answers with, made once the front holds the app's address at `origin`. */
  readonly open: (front: { readonly origin: string; readonly log: (line: string) => void }) => DoorOpen;
}

export interface DoorOpen {
  /** A request at the door's path: `sameOrigin` whether a page of the app's own origin sent it, `reply` its answer as JSON. */
  readonly answer: (request: NodeHttp.IncomingMessage, url: URL, asked: { readonly sameOrigin: boolean; readonly reply: (status: number, body: object) => void }) => void | Promise<void>;
  /** A request the server answered well, through the front. */
  readonly passed?: (method: string | undefined, path: string) => void;
  /** The front closing. */
  readonly close?: () => Promise<void>;
}
