import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

/**
 * What a release is fixed by in the checkout: its version, the desktop
 * app's, and Node's pin, read here alone by the scripts that pack, build,
 * publish and describe it (a pin file's lines: @platform/desktop/pins.ts).
 */

/** The checkout. */
export const ROOT = resolve(import.meta.dirname, "..", "..", "..");

/** The version a release is, the desktop app's: its shell, its layers, its feed and its notices all carry it. */
export const desktopVersion = (root = ROOT): string => (JSON.parse(readFileSync(join(root, "apps", "product", "desktop", "package.json"), "utf8")) as { version: string }).version;

/** Node's pin, which a pack runs its server with. */
export const NODE_PIN = join(import.meta.dirname, "node.pin");
