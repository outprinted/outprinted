import type { Shell } from "./app.ts";
import { brand } from "@platform/shared/built.ts";
import type { RuntimeStatus } from "./runtime.ts";
import type { Missed } from "./sidecar.ts";

/**
 * Tray tooltip, loading-page step, and one-shot wait notifications for the
 * runtime lifecycle (first-start layer downloads, WSL sync, and the server's
 * start), in the app's words for its server and what a person keeps in it.
 */

/** The app's words the shell says of it (app.ts). */
type Words = Pick<Shell, "server" | "things">;

const name = brand().name;
const mb = (bytes: number) => Math.round(bytes / 1e6);

/** A server that missed its start's deadline, in the words its health answered with: the page is all a person sees of it. */
const notStarted = (who: string, missed: Missed) =>
  `${who} did not start${missed.why ? `: ${missed.why}` : ""}. Starting it again (it failed ${missed.times === 1 ? "once" : `${missed.times} times`}) and looking for an update that fixes it`;

export function tooltip(status: RuntimeStatus, setUpBefore: boolean, { server }: Words): string {
  const what = setUpBefore ? "the new version" : "the runtime";
  switch (status.phase) {
    case "downloading":
      return status.total
        ? `${name}: getting ready, downloading ${what}, ${Math.floor((100 * status.received) / status.total)}% of ${mb(status.total)} MB`
        : `${name}: getting ready, downloading ${what} (${mb(status.received)} MB)`;
    case "unpacking":
      return status.total ? `${name}: getting ready, unpacking ${what}, ${Math.floor((100 * status.received) / status.total)}%` : `${name}: getting ready, unpacking ${what}`;
    case "first-start":
      if (status.missed) return `${name}: ${what} did not start, starting it again`;
      return setUpBefore ? `${name}: starting the new version (${status.seconds} s)` : `${name}: getting ready, starting the ${server} for the first time (${status.seconds} s)`;
    case "starting":
      return status.missed ? `${name} did not start, starting it again` : `${name}: starting`;
    case "ready":
      return `${name} is running`;
    case "restarting":
      return `${name}: the ${server} stopped, starting it again`;
    case "failed":
      return `${name} did not start: ${status.error}`;
    default:
      return `${name}: starting`;
  }
}

export function stepOf(status: RuntimeStatus, setUpBefore: boolean, { server, things }: Words): { readonly step: string; readonly percent?: number } {
  const what = setUpBefore ? "the new version" : "the runtime";
  switch (status.phase) {
    case "downloading":
      return status.total ? { step: `Downloading ${what}`, percent: Math.floor((100 * status.received) / status.total) } : { step: `Downloading ${what} (${mb(status.received)} MB)` };
    case "unpacking":
      return status.total ? { step: `Unpacking ${what}`, percent: Math.floor((100 * status.received) / status.total) } : { step: `Unpacking ${what}` };
    case "first-start":
      if (status.missed) return { step: notStarted(setUpBefore ? "The new version" : `The ${server}`, status.missed) };
      return { step: setUpBefore ? `Starting the new version (${status.seconds} s)` : `Starting the ${server} for the first time (${status.seconds} s)` };
    case "starting":
      return { step: status.missed ? notStarted("It", status.missed) : "Starting" };
    case "ready":
      return { step: `Opening your ${things}` };
    case "restarting":
      return { step: `The ${server} stopped, starting it again` };
    case "failed":
      return { step: `It did not start: ${status.error}` };
    case "preparing":
      return { step: "Getting ready" };
    default:
      return { step: "Starting" };
  }
}

export function readyNotice(status: RuntimeStatus, setUpBefore: boolean, atLogin: boolean, platform: NodeJS.Platform, { server }: Words): { title: string; body: string } | undefined {
  const fetching = status.phase === "downloading" || status.phase === "unpacking";
  if (status.phase === "downloading" && !status.total && status.received === 0) return undefined;
  const then = atLogin ? "Open it from its icon to see how far it is." : "Its page shows how far it is.";
  const icon = platform === "win32" ? " Its icon is under ^ by the clock." : "";
  if (!setUpBefore && (fetching || status.phase === "first-start")) {
    const doing = status.phase === "downloading" && status.total ? `The first time only: about ${Math.round(mb(status.total) / 10) * 10} MB to download and set up.` : `The first time only: its ${server} is set up.`;
    return { title: `${name} is getting ready`, body: `${doing} ${then}${icon}` };
  }
  if (setUpBefore && fetching) return { title: `${name} is setting up the new version`, body: atLogin ? "An open page shows how far it is, and comes back by itself once it is ready." : "Its page shows how far it is." };
  return undefined;
}
