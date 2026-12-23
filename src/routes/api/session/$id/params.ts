import { onDocument } from "../../-guard";
import { settled, startChecks } from "../../../../document/session";
import { json } from "@platform/shared/response.ts";

/**
 * Panel "Check ranges" endpoint: runs the full parameter sweep
 * (`src/cad/checks/sweep.ts`) via `startChecks`, of the advanced settings
 * too, which no sweep made unasked takes, and even for slow parts whose
 * automatic sweep was deferred.
 */
export const HANDLERS = onDocument({
  POST: async ({ open }) => {
    const s = await open();
    await settled(s);
    await startChecks(s, { advanced: true });
    return json({ ok: true });
  },
});
