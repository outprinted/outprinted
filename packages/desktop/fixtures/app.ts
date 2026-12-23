import type { ShellApp } from "../app.ts";

/**
 * The app launcher.test.ts starts (release.ts `programs`): words of its own,
 * which the shell says of it; its server's pages, which fake-runtime.mjs
 * answers where the shell asks it; and a door of its own at the app's
 * address, which says it is there.
 */
export const SHELL = {
  server: "engine",
  things: "notes",
  home: "/home",
  about: "/about",
  carry: async (from, to) => void (await fetch(`${to}/chosen`, { method: "POST", body: await (await fetch(`${from}/chosen`)).text() })),
  doors: [{ path: "/door", open: () => ({ answer: (_request, _url, { reply }) => reply(200, { door: true }) }) }],
} as const satisfies ShellApp;
