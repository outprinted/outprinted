import type { Brand } from "./brand.ts";

/** The app's brand, its folder's brand.json, as every build of it writes it in; undefined where nothing built the code. */
declare const __APP_BRAND__: Brand | undefined;

/**
 * The app's brand, as the build wrote it in. Every build writes it, and so
 * does a process run from source, so where it is not written nothing built
 * the code, and asking is an error rather than a default: there is none,
 * the brand being an app's.
 */
export function brand(): Brand {
  if (typeof __APP_BRAND__ === "undefined") throw new Error("the app's brand was asked of code no build wrote it into");
  return __APP_BRAND__;
}
