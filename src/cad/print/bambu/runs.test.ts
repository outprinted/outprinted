import { describe, expect, it } from "vitest";
import { listPrintRuns, markPrintRunCanceled, reconcilePrintRuns, recordPrintRun } from "./runs";

/** Unit tests for persistent print-run outcome tracking and telemetry reconciliation. */

describe("print outcome log", () => {
  it("records sent runs, reconciles live printing/finish transitions, and tracks cancellations", () => {
    const doc = `run-test-${Date.now()}`;
    const serial = "03919DRUN000001";

    recordPrintRun({
      id: `${doc}-1`,
      sessionId: doc,
      version: 2,
      title: "Bracket",
      plate: 1,
      printerName: "Bambu Lab A1",
      serial,
      totalGrams: 18.4,
      materials: ["PETG"],
      startedAt: 1_000,
      outcome: "sent",
    });

    reconcilePrintRuns(serial, { code: "RUNNING", ready: false, progress: 42, layer: 21, totalLayers: 50 });
    expect(listPrintRuns(doc)[0]).toMatchObject({ outcome: "printing", progress: 42, layer: 21, totalLayers: 50 });

    reconcilePrintRuns(serial, { code: "FINISH", ready: true, needsPlateClear: true });
    expect(listPrintRuns(doc)[0]).toMatchObject({ outcome: "finished", progress: 100 });
    expect(listPrintRuns(doc)[0]?.finishedAt).toBeGreaterThan(0);

    recordPrintRun({
      id: `${doc}-2`,
      sessionId: doc,
      version: 3,
      title: "Bracket",
      plate: 1,
      printerName: "Bambu Lab A1",
      serial,
      totalGrams: 19.1,
      materials: ["PETG"],
      startedAt: 2_000,
      outcome: "sent",
    });
    markPrintRunCanceled(serial);
    expect(listPrintRuns(doc)[0]).toMatchObject({ id: `${doc}-2`, outcome: "canceled" });
  });
});
