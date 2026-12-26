import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { DoorAnswer } from "../../shared/door";
import { sendJson } from "@platform/ui/fetch.ts";

/**
 * Reads and updates `/api/mcp-door`: whether external MCP tools can connect,
 * whether beta Labs features are enabled, and on the desktop app, the Setup
 * switches and connected tools. `doorAhead` prefetches it in the workbench
 * loader so Settings switches apply before the first paint.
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

/** The door, as last answered; a failed refetch keeps the last good answer instead of wiping active toggles. */
export function useDoor() {
  const client = useQueryClient();
  return useQuery({
    queryKey: KEY,
    queryFn: async () => (await readDoor()) ?? client.getQueryData<DoorAnswer | null>(KEY) ?? null,
    staleTime: Infinity,
    initialData: first,
  });
}

/** Whether the beta tools of Labs are on; undefined until the door has answered. */
export const useLabs = (): boolean | undefined => {
  const door = useDoor().data;
  return door ? door.labs === true : undefined;
};

/** A change to the door or the switches, POSTed: the answer as it then is, kept for the page, with what came with it (a file left, why not). */
export function useDoorChange() {
  const client = useQueryClient();
  return async (body: Record<string, unknown>): Promise<DoorAnswer> => {
    try {
      const res = await sendJson("/api/mcp-door", body);
      const answer = (await res.json()) as DoorAnswer;
      // Kept but for what this answer alone says: a file left, why not.
      const { left: _, error: __, ...kept } = answer;
      if (answer.setup || res.ok) {
        // Drop any slower GET started when Settings opened so it cannot overwrite this POST's answer.
        await client.cancelQueries({ queryKey: KEY });
        client.setQueryData(KEY, kept);
      }
      return answer;
    } catch {
      return { outside: false, error: "The app's server did not answer. Try again in a moment." };
    }
  };
}
