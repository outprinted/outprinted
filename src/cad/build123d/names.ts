/**
 * build123d's names, shared between the server language definition and the UI.
 * Imports nothing so browser bundles can read it safely.
 */
export const BUILD123D = {
  id: "build123d",
  name: "build123d",
  main: "main.py",
  sources: [".py"],
  mime: "text/x-python",
} as const;
