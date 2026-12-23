/**
 * What the shell's front (front.ts) and the app's pages say to each other at
 * the app's address, ahead of any server: written once for both sides, so a
 * page never listens at a path, reads a header or takes a shape the front no
 * longer has.
 */

/** The header the front answers with while no server does, as while it switches to a new version. */
export const UPDATING_HEADER = "x-app-updating";

/** The path a page listens to the front at: never the server's, which the front answers before it. */
export const EVENTS = "/api/desktop/events";

/** The path a page or a program on this computer asks the app at to start its server again, POSTed: after a start that failed, or as it rests. */
export const RETRY = "/api/desktop/retry";

/** The path a program on this computer asks the front at how the app is (`AppState`): asking starts nothing. */
export const STATE = "/api/desktop/state";

/** How the app is at its address. */
export interface AppState {
  /** The brand's id: whose address it is. */
  readonly app: string;
  /** `resting`: nothing used it for a while, and it starts again by itself with the next request, or at `RETRY`; `failed`: it did not start, `step` says why, and `RETRY` starts it again. */
  readonly state: "ready" | "starting" | "resting" | "failed";
  /** What it is doing, in words, where it does not answer yet. */
  readonly step?: string;
  readonly percent?: number;
}

/** The path a page asks the app to update at (`UpdateAsked`), POSTed as JSON: the front's too, as an update may be what a server that does not start needs. */
export const UPDATE = "/api/desktop/update";

/** What a page asks of the app's updates: to look for one, to install the one there (`stopTurn`, an agent's turn running or not), or to turn Update automatically on or off. */
export type UpdateAsked = { readonly do: "check" } | { readonly do: "install"; readonly stopTurn?: boolean } | { readonly do: "automatic"; readonly on: boolean };

/** Where the app's updates stand (update.ts): all a page says of them. */
export interface UpdateState {
  /** The version that runs. */
  readonly runs: string;
  /** Whether updates are downloaded, and installed while the app is not in use, without being asked for. */
  readonly automatic: boolean;
  /** The version there is to update to. */
  readonly version?: string;
  /** It is downloaded: installing it only switches. */
  readonly ready?: boolean;
  /** It was asked for while an agent's turn ran, and is installed once none does. */
  readonly waiting?: boolean;
  /** What is being done about updates now, in words: "Downloading 0.5.4…". */
  readonly doing?: string;
  readonly checkedAt?: number;
  /** Why the last look, download or install went wrong. */
  readonly failed?: string;
}

/**
 * What the front tells pages at `EVENTS`: the server getting ready (its step, its share where it has one) and ready,
 * with the page to go to, none where each stays where it is; a move between places on its way, and done; and, with each of them, where the app's updates
 * stand, none in an app that takes none (a checkout).
 */
export interface Told {
  /** With `failed`, it did not start: `step` says why, `failed` what the person does about it. */
  readonly starting?: { readonly step: string; readonly percent?: number; readonly failed?: string };
  readonly ready?: { readonly to?: string };
  readonly moving?: { readonly to: string; readonly title: string; readonly step: string; readonly percent?: number };
  readonly moved?: { readonly to: string; readonly title: string };
  readonly failed?: { readonly title: string; readonly error: string };
  readonly update?: UpdateState;
}

/** Where the desktop app's server runs, and where it may (`core.ts` `runs`): none listed where it runs in one place alone. */
export interface DesktopRuns {
  /** The place it runs on, by its id. */
  on: string;
  /** As a person reads it. */
  title: string;
  places: Array<{ id: string; title: string }>;
}

/** What `/api/about` returns (`about.ts`), read by `AboutView.tsx`. */
export interface AboutInfo {
  name: string;
  version: string;
  desktop?: {
    app?: string;
    system?: string;
    runs?: string;
  };
  links?: { terms: string; privacy: string; notices: string };
  /** The app's public repository, where it has one. */
  source?: string;
}
