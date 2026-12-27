import { reportsStore } from "@platform/shared/reportsStore.ts";
import { desktopApp, isDesktop } from "../account/desktop";
import { brand } from "../shared/built";
import { appCommit } from "../shared/env";
import { DOCS } from "./store";

/** Local SQLite issue report store bound to `<DOCS>/reports.db`, `appCommit()`, and the desktop launcher's receiver. */
const store = reportsStore({
  dir: DOCS,
  commit: appCommit,
  repo: brand().repo,
  target: async () => {
    const d = await desktopApp();
    if (d) return { to: d.reports?.to, version: d.app, system: d.system, wsl: d.runs?.on?.startsWith("wsl:") };
    return isDesktop() ? { unreachable: true } : undefined;
  },
});

export const { reportDetails, fileReport, sendFiledReport, listReports, readReport, reportOutcome, withdrawReport } = store;
