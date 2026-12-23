/** The app's brand, as every build writes it in (scripts/imports.ts `builtConstants`). */
export { brand } from "@platform/shared/built.ts";

/** The commit a build was made from, which the build writes in (vite.config.ts); a process run from source has none. */
declare const __APP_COMMIT__: string | undefined;

/** The engine's sources' hash, as every build writes it in (scripts/imports.ts `builtConstants`); undefined where nothing built the code. */
declare const __APP_ENGINE__: string | undefined;

/**
 * What names the geometry code: the engine's sources' hash, the version
 * an engine built of them says (engine.ts), whose jobs make everything the
 * box makes, so what the box made is kept under it (box.ts, outputs.ts).
 * Written in by every build, as the brand is.
 */
export function engineCode(): string {
  if (typeof __APP_ENGINE__ === "undefined") throw new Error("the engine's sources were asked of code no build wrote them into (scripts/imports.ts builtConstants)");
  return __APP_ENGINE__;
}

/**
 * The commit this build was made from, written into the server and the page
 * alike as they are built; undefined where nothing built the code, a dev
 * server or a process run from source. The server says it (env.ts appCommit).
 */
export const builtCommit = (): string | undefined => (typeof __APP_COMMIT__ === "string" ? __APP_COMMIT__ : undefined);
