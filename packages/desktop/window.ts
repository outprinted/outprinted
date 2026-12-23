import { readJson, writeJson } from "./home.ts";

/**
 * Pure Electron window bounds persistence and navigation URL classification
 * helpers used by `electron.ts`.
 */

export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface WindowState {
  readonly x?: number;
  readonly y?: number;
  readonly width: number;
  readonly height: number;
  readonly maximized?: boolean;
}

const DEFAULT_WINDOW_WIDTH = 1280;
const DEFAULT_WINDOW_HEIGHT = 840;
export const MIN_WINDOW_WIDTH = 640;
export const MIN_WINDOW_HEIGHT = 480;

/** The links a window hands to the system's program for them whatever the app: the web's and mail's. */
const EXTERNAL_PROTOCOLS = ["http", "https", "mailto"];

function visibleOnAnyDisplay(rect: Rect, displays: readonly Rect[]): boolean {
  if (displays.length === 0) return true;
  return displays.some((display) => {
    const overlapX = Math.min(rect.x + rect.width, display.x + display.width) - Math.max(rect.x, display.x);
    const overlapY = Math.min(rect.y + rect.height, display.y + display.height) - Math.max(rect.y, display.y);
    return overlapX >= 100 && overlapY >= 80;
  });
}

/** Load saved window bounds from `file`, clamping to minimum size and dropping off-screen coordinates. */
export function loadWindowState(file: string, displays: readonly Rect[]): WindowState {
  const raw = readJson(file) as Partial<WindowState>;
  const width = typeof raw.width === "number" && Number.isFinite(raw.width) ? Math.max(MIN_WINDOW_WIDTH, Math.round(raw.width)) : DEFAULT_WINDOW_WIDTH;
  const height = typeof raw.height === "number" && Number.isFinite(raw.height) ? Math.max(MIN_WINDOW_HEIGHT, Math.round(raw.height)) : DEFAULT_WINDOW_HEIGHT;
  const maximized = raw.maximized === true;
  const hasPos = typeof raw.x === "number" && Number.isFinite(raw.x) && typeof raw.y === "number" && Number.isFinite(raw.y);
  if (hasPos) {
    const rect: Rect = { x: Math.round(raw.x!), y: Math.round(raw.y!), width, height };
    if (visibleOnAnyDisplay(rect, displays)) {
      return { x: rect.x, y: rect.y, width, height, ...(maximized ? { maximized: true } : {}) };
    }
  }
  return { width, height, ...(maximized ? { maximized: true } : {}) };
}

/** Persist window bounds and maximized state to `file`. */
export function saveWindowState(file: string, state: WindowState): void {
  try {
    writeJson(file, state);
  } catch {
    // Unwritable userdata directory: ignore.
  }
}

/**
 * Decide whether a URL requested by the renderer should load inside Electron
 * (`internal`), hand off to the OS (`external`: the web's, mail's and the
 * app's own `protocols`, app.ts), or be blocked (`ignore`).
 */
export function classifyNavigation(rawUrl: string, appOrigin: string | undefined, protocols: readonly string[] = []): "internal" | "external" | "ignore" {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return "ignore";
  }
  if (appOrigin) {
    try {
      const app = new URL(appOrigin);
      const localHost = (h: string) => h === "127.0.0.1" || h === "localhost";
      if (parsed.protocol === app.protocol && parsed.port === app.port && (parsed.hostname === app.hostname || (localHost(parsed.hostname) && localHost(app.hostname)))) {
        return "internal";
      }
    } catch {
      // Malformed appOrigin: treat as external below.
    }
  }
  const protocol = parsed.protocol.replace(/:$/, "");
  return EXTERNAL_PROTOCOLS.includes(protocol) || protocols.includes(protocol) ? "external" : "ignore";
}
