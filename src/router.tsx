import { randomUuid } from "@platform/shared/uuid.ts";
import { type AnchorHTMLAttributes, type MouseEvent, useSyncExternalStore } from "react";

/**
 * Minimal History API navigation store for the SPA (`useLocation`, `navigate`,
 * `Link`). Stores a stable per-entry `key` in `history.state` so nameless
 * workbench steps survive promotion without remounting, and leaves scroll
 * restoration to the browser without retaining detached DOM nodes.
 */

interface LocationState {
  readonly pathname: string;
  readonly search: string;
  readonly hash: string;
  readonly key: string;
}

const listeners = new Set<() => void>();

function ensureKey(): string {
  const prev = window.history.state;
  if (prev && typeof prev === "object" && typeof (prev as { key?: unknown }).key === "string" && (prev as { key: string }).key) {
    return (prev as { key: string }).key;
  }
  const key = randomUuid();
  const next = prev && typeof prev === "object" ? { ...(prev as Record<string, unknown>), key } : { key };
  window.history.replaceState(next, "", window.location.href);
  return key;
}

function readLocation(): LocationState {
  return {
    pathname: window.location.pathname,
    search: window.location.search,
    hash: window.location.hash,
    key: ensureKey(),
  };
}

let current: LocationState | null = null;
let wired = false;

function snapshot(): LocationState {
  if (!current) current = readLocation();
  if (!wired) {
    wired = true;
    window.addEventListener("popstate", () => {
      current = readLocation();
      for (const listener of listeners) listener();
    });
  }
  return current;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Reactive current browser location (`pathname`, `search`, `hash`, `key`). */
export function useLocation(): LocationState {
  return useSyncExternalStore(subscribe, snapshot);
}

/** Navigate via the History API without reloading the page. */
export function navigate(to: string, options?: { replace?: boolean }) {
  const url = new URL(to, window.location.origin);
  const target = `${url.pathname}${url.search}${url.hash}`;
  const prev = snapshot();
  const prevHref = `${window.location.pathname}${window.location.search}${window.location.hash}`;
  if (!options?.replace && target === prevHref) return;
  if (options?.replace) {
    const prevState = window.history.state;
    const nextState = prevState && typeof prevState === "object" ? { ...(prevState as Record<string, unknown>), key: prev.key } : { key: prev.key };
    window.history.replaceState(nextState, "", target);
  } else {
    window.history.pushState({ key: randomUuid() }, "", target);
    if (url.pathname !== prev.pathname && !url.hash) window.scrollTo(0, 0);
  }
  current = readLocation();
  for (const listener of listeners) listener();
}

/** Client-side anchor that falls back to native browser navigation for modified clicks or external targets. */
export function Link({ to, onClick, target, ...rest }: Omit<AnchorHTMLAttributes<HTMLAnchorElement>, "href"> & { to: string }) {
  const handleClick = (e: MouseEvent<HTMLAnchorElement>) => {
    onClick?.(e);
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || (target && target !== "_self")) return;
    e.preventDefault();
    navigate(to);
  };
  return <a href={to} target={target} onClick={handleClick} {...rest} />;
}
