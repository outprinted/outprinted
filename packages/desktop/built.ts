import { brand } from "@platform/shared/built.ts";

/**
 * What the shell's build writes into its two programs (build.ts `define`):
 * its version and its icon, read here alone; its brand, every build's,
 * is @platform/shared/built.ts's.
 */

/** The release's version; undefined where nothing built the code. */
declare const __APP_VERSION__: string | undefined;

/** The app's icon (SVG); undefined where nothing built the code. */
declare const __APP_ICON__: string | undefined;

/** The release's version, "0.0.0" where nothing built the code (a test's). */
export const appVersion = (): string => (typeof __APP_VERSION__ === "string" ? __APP_VERSION__ : "0.0.0");

/** The app's icon (SVG), which the front's page shows as its tab's; undefined where nothing built the code. */
export const appIcon = (): string | undefined => (typeof __APP_ICON__ === "string" ? __APP_ICON__ : undefined);

/** The page that says what each release changed, at the app's domain (its site's changelog), where it has one. */
export function whatsNew(): string | undefined {
  const { domain } = brand();
  return domain ? `https://${domain}/changelog` : undefined;
}
