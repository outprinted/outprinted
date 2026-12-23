import { CheckIcon, CircleAlertIcon, CircleArrowUpIcon, ClockArrowUpIcon, LoaderIcon } from "lucide-react";
import type { ReactNode } from "react";
import { WhatsNew } from "@platform/desktop/AboutView.tsx";
import { UPDATE, type UpdateAsked, type UpdateState } from "@platform/desktop/protocol.ts";
import { compareVersions } from "@platform/desktop/version.ts";
import { Button } from "@platform/ui/button.tsx";
import { sendJson } from "@platform/ui/fetch.ts";
import { store, useStore } from "@platform/ui/store.ts";
import { SwitchRow } from "@platform/ui/switch.tsx";
import { Toast } from "@platform/ui/toast.tsx";
import { brand } from "../../shared/built";

/**
 * The app's updates, as its pages show them and the person asks for them:
 * the app bar's button, there while an update is (`UpdateButton`); what a
 * click on it came to, and the version after an update (`UpdateNotice`);
 * and Settings' About's lines (`UpdateLines`). The launcher says where they
 * stand and does what is asked (packages/desktop/front.ts).
 */

/** Where the launcher last said the updates stand, heard by the page's one listener (src/ui/workbench/NotRunning.tsx); none in an app that takes none. */
const STANDS = store<UpdateState | undefined>(undefined);
export const useUpdate = () => useStore(STANDS);

/** Ask the launcher. One that does not answer is not running, which the page says over everything (src/ui/workbench/NotRunning.tsx). */
const askUpdate = (asked: UpdateAsked): Promise<unknown> => sendJson(UPDATE, asked).catch(() => undefined);

/** Whether the button was clicked in this page, which then says what came of it until that is closed. */
const CLICKED = store(false);

/** The version this page was loaded on, where this browser was last open on an older one; none once that is closed. */
const NEW = store<string | undefined>(undefined);
let loaded = false;

/** Take where the launcher says the updates stand. */
export function setUpdate(update: UpdateState | undefined) {
  // The first alone: a page open through an update is the old version's, and loads again on the new one, which says so.
  if (update && !loaded) {
    loaded = true;
    NEW.set(newSinceLast(update.runs));
  }
  // Nothing came of the click: a look that goes wrong later, by itself, is not its.
  if (!update?.version && !update?.doing) CLICKED.set(false);
  STANDS.set(update);
}

const waitingWords = (version: string) => `Version ${version} installs once the agent's turn ends.`;
const STOP_TURN = "Stop the turn and update now";

/** The app bar's button to the update there is: an arrow to install it, a clock while it waits for a turn to end, turning while it is under way. */
export function UpdateButton() {
  const update = useUpdate();
  if (!update?.version) return null;
  const { version, doing, waiting, automatic } = update;
  const title = doing ?? (waiting ? waitingWords(version) : `Update to ${version}.${automatic ? " It also installs by itself while the app is not in use." : ""}`);
  const Icon = doing ? LoaderIcon : waiting ? ClockArrowUpIcon : CircleArrowUpIcon;
  const click = () => {
    if (doing) return;
    if (!waiting) {
      // What went wrong the time before is not said of this one.
      STANDS.set({ ...update, failed: undefined });
      void askUpdate({ do: "install" });
    }
    CLICKED.set(true);
  };
  return (
    <Button size="icon" variant="ghost" className="text-primary hover:text-primary-strong" onClick={click} title={title} aria-label={`Update to ${version}`} aria-disabled={doing ? true : undefined}>
      <Icon className={doing ? "animate-spin" : undefined} />
    </Button>
  );
}

/** What a click on the button came to, where it is not the update itself; else, after an update, the version the app is on now; with none of that to say, `otherwise`, as one notice covers another. */
export function UpdateNotice({ otherwise }: { otherwise: ReactNode }) {
  const update = useUpdate();
  const clicked = useStore(CLICKED);
  const now = useStore(NEW);
  if (clicked && update?.version && update.waiting && !update.doing) {
    return (
      <Toast icon={<ClockArrowUpIcon className="mt-0.5 size-4 shrink-0 text-primary" />} onClose={() => CLICKED.set(false)}>
        {waitingWords(update.version)}{" "}
        <button type="button" onClick={() => void askUpdate({ do: "install", stopTurn: true })} className="cursor-pointer text-primary hover:underline">
          {STOP_TURN}
        </button>
      </Toast>
    );
  }
  if (clicked && update?.failed && !update.doing) {
    return (
      <Toast alert icon={<CircleAlertIcon className="mt-0.5 size-4 shrink-0 text-destructive" />} onClose={() => CLICKED.set(false)}>
        Could not update: {update.failed}
      </Toast>
    );
  }
  if (!now) return otherwise;
  return (
    <Toast icon={<CheckIcon className="mt-0.5 size-4 shrink-0 text-success" />} onClose={() => NEW.set(undefined)}>
      {brand().name} is now on version {now}. <WhatsNew />
    </Toast>
  );
}

/** About's lines: where the updates stand, with the button for what is next, and whether they install by themselves. */
export function UpdateLines({ update }: { update: UpdateState }) {
  const { version, ready, waiting, doing, failed, checkedAt, automatic } = update;
  const words = doing
    ? doing
    : waiting && version
      ? waitingWords(version)
      : failed
        ? `Could not update: ${failed}`
        : version
          ? `Version ${version} is ${ready ? "ready" : "available"}.`
          : checkedAt === undefined
            ? "Not checked yet."
            : `Up to date, checked ${new Date(checkedAt).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}.`;
  const [next, asked]: [string, UpdateAsked] = version ? [waiting ? STOP_TURN : `Update to ${version}`, { do: "install", stopTurn: waiting }] : ["Check for updates", { do: "check" }];
  return (
    <>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2">
        <p role="status" className="min-w-48 flex-1 break-words">{words}</p>
        <Button size="sm" variant={version ? "default" : "outline"} disabled={doing !== undefined} onClick={() => void askUpdate(asked)}>
          {next}
        </Button>
      </div>
      <div className="border-border/70 border-t px-3">
        <SwitchRow
          label="Update automatically"
          hint={automatic ? "Updates are downloaded, and installed while the app is not in use." : "Update checks still run in the background, but nothing is downloaded or installed until you ask."}
          on={automatic}
          onChange={(on) => void askUpdate({ do: "automatic", on })}
        />
      </div>
    </>
  );
}

/** Where this browser keeps the newest version of the app it was open on. */
const SEEN = "app-version";

/** `runs`, where this browser was last open on an older version, kept as the newest it was open on. */
function newSinceLast(runs: string): string | undefined {
  try {
    const seen = localStorage.getItem(SEEN);
    // An older one, as where the app moves to a place not updated yet, is no news, nor is the newest again after it.
    if (seen && compareVersions(runs, seen) <= 0) return undefined;
    localStorage.setItem(SEEN, runs);
    return seen ? runs : undefined;
  } catch {
    // No storage, no version to compare with.
    return undefined;
  }
}
