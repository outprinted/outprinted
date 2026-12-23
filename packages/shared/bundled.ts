/**
 * The package a bundled module came from, by its path: the folder after its
 * last `node_modules/`, a scoped package's two names. What a bundle shipped
 * of node_modules is known only from its modules' paths, both an app's
 * build's and the desktop shell's (@platform/desktop/build.ts), whose notices
 * list those packages.
 */
const FOLDER = "node_modules/";

/** The folder of the package `path` is a file of, as `path` names it; undefined for a file of no package. */
export function packageFolder(path: string): string | undefined {
  const at = path.lastIndexOf(FOLDER);
  if (at < 0) return undefined;
  const names = path.slice(at + FOLDER.length).split("/");
  return path.slice(0, at + FOLDER.length) + names.slice(0, names[0]?.startsWith("@") ? 2 : 1).join("/");
}
