import type { Changed } from "./types";

/**
 * What a version changed, in the words History's rows and compare_versions
 * say it (document/changes.ts works it out): a setting as `name from → to`,
 * one added with its value, one taken out by its name; a file by its path
 * with the lines added and taken out, or added, removed or changed where
 * its lines are not counted. A setting is said by its name in the program,
 * or as `called` calls it: History, by what its slider is called.
 */
export function changedWords(c: Changed, called: (name: string) => string = (name) => name): { settings: string[]; files: string[] } {
  return {
    settings: c.settings.map((s) => (s.from !== undefined && s.to !== undefined ? `${called(s.name)} ${s.from} → ${s.to}` : s.to !== undefined ? `${called(s.name)} ${s.to}, new` : `${called(s.name)} taken out`)),
    files: c.files.map((f) => (f.was !== "changed" ? `${f.path} ${f.was}` : f.lines ? `${f.path} +${f.lines.added} −${f.lines.removed}` : `${f.path} changed`)),
  };
}
