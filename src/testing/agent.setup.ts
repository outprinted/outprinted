import { beforeAll } from "vitest";
import { installed } from "./restart";

/**
 * Before each test file's first test (vitest.config.ts): wire the built-in
 * agent's server hooks lazily inside beforeAll (not at import time) so each
 * test file's env overrides and vi.mock declarations apply first.
 */
beforeAll(() => installed());
