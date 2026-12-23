import type { LucideIcon } from "lucide-react";
import type { ComponentType } from "react";
import { store, useStore } from "@platform/ui/store.ts";

/** A section in Settings (and optionally a step in the first-start Setup screen). */
export interface SettingsSection {
  id: string;
  label: string;
  icon: LucideIcon;
  group: "build" | "end";
  Section: ComponentType<{ setup?: boolean }>;
  setup?: true;
  useShown?: () => boolean;
  useWants?: () => boolean;
}

/**
 * Which section of Settings is open, if Settings is (Settings.tsx): one for
 * the page. It is the page's address too, `?settings=<section>`, kept there
 * while Settings is open and taken out as it closes, so a link opens it on
 * a section: the tray's About (`?settings=about`), and every way to a
 * section in the page — the model picker's and the notices' ways to the
 * coding agents — opens it by the same id.
 * Opened with none, it is on its first section.
 */

const PARAM = "settings";

const fromAddress = () => (typeof window === "undefined" ? null : new URLSearchParams(window.location.search).get(PARAM));

const open = store<string | null>(fromAddress(), null);

// Sync `?settings=` when the browser navigates history via Back/Forward.
if (typeof window !== "undefined") {
  window.addEventListener("popstate", () => {
    const next = fromAddress();
    if (next !== open.get()) open.set(next);
  });
}

/** The address with the section open in it, or without it: the rest of the address as it is. */
function keep(section: string | null) {
  const url = new URL(window.location.href);
  if (section === null) url.searchParams.delete(PARAM);
  else url.searchParams.set(PARAM, section);
  if (url.href !== window.location.href) window.history.replaceState(window.history.state, "", url);
}

function set(section: string | null) {
  keep(section);
  open.set(section);
}

/** Settings opened on `section`, or on its first. */
export const openSettings = (section = "") => set(section);
export const closeSettings = () => set(null);

/** The section open, "" for Settings' first; null with Settings closed. */
export const useSettingsOpen = () => useStore(open);

/**
 * Whether the Set up screen is open again, asked from Settings' General
 * (Setup.tsx); at a first start it is open until it is done, as the server
 * says, whatever this says.
 */
const again = store(false);

export const openSetup = () => again.set(true);
export const closeSetup = () => again.set(false);

export const useSetupAgain = () => useStore(again);
