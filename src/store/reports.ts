import { reportsStore } from "@platform/shared/reportsStore.ts";
import { desktopApp } from "../account/desktop";
import { appCommit } from "../shared/env";
import { DOCS } from "./store";

/** Local SQLite issue report store bound to `<DOCS>/reports.db`, `appCommit()`, and the desktop launcher's receiver. */
const store = reportsStore({
  dir: DOCS,
  commit: appCommit,
  target: async () => {
    const d = await desktopApp();
    return d ? { to: d.reports?.to, version: d.app, system: d.system } : undefined;
  },
});

export const { reportMeta, fileReport, sendFiledReport, listReports, readReport, reportOutcome, withdrawReport } = store;
