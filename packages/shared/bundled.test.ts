import { expect, it } from "vitest";
import { packageFolder } from "./bundled.ts";

it("is the folder after the last node_modules/, a scoped package's two names, and none outside a package", () => {
  expect(packageFolder("/c/node_modules/.pnpm/zod@4.1.0/node_modules/zod/v4/core/core.js")).toBe("/c/node_modules/.pnpm/zod@4.1.0/node_modules/zod");
  expect(packageFolder("node_modules/@scope/name/dist/index.js")).toBe("node_modules/@scope/name");
  expect(packageFolder("/c/src/shared/zip.ts")).toBeUndefined();
});
