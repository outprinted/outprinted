import { onDocument } from "../../-guard";
import { counted } from "../../../../account/counts";
import { rehydrate, setPrinted, settled } from "../../../../document/session";
import { exportFile } from "../../../../engine/output/export";
import { exporterOf, exporters } from "../../../../engine/output/exporter";
import { claim } from "../../../../shared/limits";

/**
 * Downloads the part as a file (`format` from the exporter table, optional
 * `params` JSON). Records `handedAt` on the document when the exporter names one.
 */
export const HANDLERS = onDocument({
  GET: async ({ request, open }) => {
    // An export re-renders the program in another format.
    const slot = claim("render");
    if ("response" in slot) return slot.response;
    try {
      const query = new URL(request.url).searchParams;
      const wanted = query.get("format") ?? "";
      // A format the table has not is its first.
      const exporter = exporterOf(wanted) ?? exporters()[0];
      const format = exporter.id;
      // The part at a setting, as export_model's link carries it: parameter names and values, as JSON.
      const raw = query.get("params");
      const setting = raw === null ? undefined : objectOf(raw);
      if (setting === null) return new Response(`params is not a JSON object of parameter names and values, such as {"size": 20}`, { status: 400 });

      const s = await open();
      await settled(s);
      await rehydrate(s);

      const file = await exportFile(s, format, setting);
      if (!file) return new Response("nothing to export", { status: 404 });
      if ("refused" in file) return new Response(file.refused, { status: 400 });
      counted(`export.${format}`);
      if (exporter.markPrinted) await setPrinted(s).catch(() => undefined);
      return new Response(file.body as BodyInit, {
        headers: {
          "content-type": file.contentType,
          "content-disposition": `attachment; filename="${file.filename.replace(/[^\x20-\x7e]/g, "_").replace(/"/g, "")}"; filename*=UTF-8''${encodeURIComponent(file.filename)}`,
        },
      });
    } finally {
      slot.release();
    }
  },
});

/** A JSON object, or null for anything else: bad JSON, a list, a bare value. */
function objectOf(raw: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(raw);
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
