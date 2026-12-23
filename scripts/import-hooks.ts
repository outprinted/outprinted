import { registerHooks, type ResolveFnOutput, type ResolveHookContext } from "node:module";
import { fileURLToPath } from "node:url";
import { builtConstants, builtFile, builtSource, isApp } from "./imports.ts";

/**
 * Resolves extensionless `.ts` imports and build-time `?raw`/`?page` queries
 * for scripts Node runs directly from source (`node --import ./scripts/import-hooks.ts <script>`),
 * and sets `builtConstants` when started inside an app folder (`apps/<name>`).
 */
const app: string | undefined = isApp(process.cwd()) ? process.cwd() : undefined;

if (app) Object.assign(globalThis, builtConstants(app));

function resolveTs(specifier: string, context: ResolveHookContext, next: (s: string, c: ResolveHookContext) => ResolveFnOutput): ResolveFnOutput {
  try {
    return next(specifier, context);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if ((code !== "ERR_MODULE_NOT_FOUND" && code !== "ERR_UNSUPPORTED_DIR_IMPORT") || (!specifier.startsWith(".") && !specifier.startsWith("/") && !specifier.startsWith("file:"))) {
      throw err;
    }
    for (const candidate of [`${specifier}.ts`, `${specifier}.tsx`, `${specifier}/index.ts`, `${specifier}/index.tsx`]) {
      try {
        return next(candidate, context);
      } catch {
        // Try the next extension candidate.
      }
    }
    throw err;
  }
}

registerHooks({
  resolve(specifier, context, next) {
    const built = builtFile(specifier);
    if (!built) return resolveTs(specifier, context, next);
    const found = resolveTs(built.file, context, next);
    return { ...found, url: `${found.url}?${built.as}`, shortCircuit: true };
  },
  load(url, context, next) {
    const built = url.startsWith("file:") ? builtFile(url) : undefined;
    if (!built) return next(url, context);
    return { format: "module", source: builtSource(fileURLToPath(built.file), built.as, app), shortCircuit: true };
  },
});
