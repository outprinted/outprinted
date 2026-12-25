import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { DoorAnswer } from "../../shared/door";
import { sendJson } from "@platform/ui/fetch.ts";

/**
 * Reads and updates `/api/mcp-door`: whether external MCP tools can connect and,
 * on the desktop app, the Setup switches and connected tools.
 * `doorAhead` prefetches it in the workbench loader so toggling the in-app agent off
 * applies before the first paint.
 */

const KEY = ["mcp-door"] as const;

/** The answer, or none where the server gave none: a page that cannot tell is drawn as it was before there was a door. */
const readDoor = (): Promise<DoorAnswer | null> =>
  fetch("/api/mcp-door").then(
    (r) => (r.ok ? (r.json() as Promise<DoorAnswer>) : null),
    () => null,
  );

let ahead: Promise<DoorAnswer | null> | undefined;
let first: DoorAnswer | null | undefined;

/** The answer asked once as the page opens, for the workbench's loader to wait on (src/routes/index.tsx). */
export const doorAhead = () => (ahead ??= readDoor().then((answer) => (first = answer)));

/** The door, as last answered. */
export function useDoor() {
  return useQuery({ queryKey: KEY, queryFn: readDoor, staleTime: Infinity, initialData: first });
}

/** A change to the door or the switches, POSTed: the answer as it then is, kept for the page, with what came with it (a file left, why not). */
export function useDoorChange() {
  const client = useQueryClient();
  return async (body: Record<string, unknown>): Promise<DoorAnswer> => {
    try {
      const res = await sendJson("/api/mcp-door", body);
      const answer = (await res.json()) as DoorAnswer;
      // Kept but for what this answer alone says: a file left, why not.
      const { left: _, error: __, ...kept } = answer;
      if (answer.setup || res.ok) client.setQueryData(KEY, kept);
      return answer;
    } catch {
      return { outside: false, error: "The app's server did not answer. Try again in a moment." };
    }
  };
}
