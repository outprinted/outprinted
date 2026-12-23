import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Before each test file (vitest.config.ts, every run, first of its setup
 * files, before anything loads the stores): a documents folder of the
 * file's own, never the checkout's .cad. The files of a run go at once,
 * and what the app keeps beside the documents, as setup.json (store/setup.ts),
 * one file would write over another's in a folder they shared. A test
 * that wants a folder of its own besides sets it.
 */
process.env.APP_DOCS = mkdtempSync(join(tmpdir(), "cad-test-docs-"));
