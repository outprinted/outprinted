/**
 * Where the desktop app is started again on the person's computer, in their
 * words, read from the browser's User-Agent; where that cannot be told, for
 * every system.
 */

type System = "windows" | "mac" | "linux";

const systemOf = (userAgent: string): System | undefined =>
  /Windows/.test(userAgent) ? "windows" : /Macintosh|Mac OS X/.test(userAgent) ? "mac" : /Linux|X11/.test(userAgent) && !/Android/.test(userAgent) ? "linux" : undefined;

const START: Record<System, string> = { windows: "from the Start menu", mac: "from Applications", linux: "from your apps" };

/** Where the app is started again: "from Applications". */
export function startWhere(userAgent: string): string {
  const system = systemOf(userAgent);
  return system ? START[system] : `${START.windows} on Windows, ${START.mac} on a Mac, or ${START.linux} on Linux`;
}
