import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import type { DocState } from "../../shared/types";
import type { DocumentSummary } from "../workbench/AppBar";
import { jobEnded } from "@platform/ui/chime.ts";
import type { StateMoved } from "./document";

/**
 * Where the person's documents stand, as the page's socket tells it moved
 * (document/listen.ts): each move put at once into the document lists the
 * page holds (the switcher's, its search's), so an agent's turn on one
 * document, a build of another over MCP, a question waiting or a build
 * failed show beside their names as they happen, and the lists read again
 * for what moved with it (its versions, when it changed), as they are where
 * a socket that was let go is back.
 *
 * And what ended while the tab was out of sight, in its title, as a chat's
 * tab counts what came in: "(2) Bracket · " and the app's name, the documents whose
 * turn or build ended since it was hidden, however it ended (done, waiting
 * for the person, failed); shown again, the title says nothing more. While a
 * turn or a build of the person's runs, the hidden page keeps its socket to
 * hear it end (`atWork`, document.ts). One that ran long and ends while the
 * person is elsewhere is said with a sound too (chime.ts).
 */
export function useStates(refetch: () => void): { onState: (moved?: StateMoved) => void; atWork: () => boolean; news: number } {
  const queryClient = useQueryClient();
  const [news, setNews] = useState(0);
  /** The documents that ended or came to wait since the tab was hidden. */
  const ended = useRef(new Set<string>());
  /** When each document's work began, as this page saw it begin. */
  const began = useRef(new Map<string, number>());
  const onState = useCallback(
    (moved?: StateMoved) => {
      if (!moved) return refetch();
      const was = stateIn(queryClient, moved.id);
      if (was === null) return refetch();
      const state = moved.state ?? undefined;
      const title = queryClient.getQueryData<DocumentSummary[]>(["documents"])?.find((d) => d.id === moved.id)?.title;
      queryClient.setQueriesData<DocumentSummary[]>({ queryKey: ["documents"] }, (list) => list?.map((d) => (d.id === moved.id ? withState(d, state) : d)));
      // What else of it moved with it: its versions, when it changed.
      refetch();
      if (atWorkOn(state) && !atWorkOn(was)) began.current.set(moved.id, Date.now());
      if (atWorkOn(was) && !atWorkOn(state)) {
        const since = began.current.get(moved.id);
        began.current.delete(moved.id);
        const part = title || "Your part";
        jobEnded({
          id: moved.id,
          heading: state === "failed" ? `${part} did not build` : `${part} is ready`,
          what: was === "turn" ? "The agent's turn" : "The build",
          url: `/?session=${encodeURIComponent(moved.id)}`,
          ...(since === undefined ? {} : { ms: Date.now() - since }),
        });
      }
      if (document.visibilityState === "hidden" && atWorkOn(was) && !atWorkOn(state)) {
        ended.current.add(moved.id);
        setNews(ended.current.size);
      }
    },
    [queryClient, refetch],
  );
  useEffect(() => {
    const seen = () => {
      if (document.visibilityState === "hidden") return;
      ended.current.clear();
      setNews(0);
    };
    document.addEventListener("visibilitychange", seen);
    return () => document.removeEventListener("visibilitychange", seen);
  }, []);
  const atWork = useCallback(() => (queryClient.getQueryData<DocumentSummary[]>(["documents"]) ?? []).some((d) => atWorkOn(d.state)), [queryClient]);
  return { onState, atWork, news };
}

/** A turn or a build runs on it: what ends. */
const atWorkOn = (state: DocState | undefined): boolean => state === "turn" || state === "building";

/** Where the main list says the document stands; null where it does not hold it. */
function stateIn(queryClient: QueryClient, id: string): DocState | undefined | null {
  const d = queryClient.getQueryData<DocumentSummary[]>(["documents"])?.find((one) => one.id === id);
  return d ? d.state : null;
}

const withState = (d: DocumentSummary, state: DocState | undefined): DocumentSummary => {
  const { state: _, ...rest } = d;
  return state ? { ...rest, state } : rest;
};
