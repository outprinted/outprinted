import { lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { extname, join } from "node:path";
import type * as acp from "@agentclientprotocol/sdk";
import type { Attached } from "../protocol";

/**
 * A turn's prompt, as every coding agent is handed it, from the person's
 * words and what they attached. Raw media is saved in the workspace's
 * `.attachments/` folder, which an app keeps out of the project's own files.
 */

const MEDIA_EXTS: Record<string, string> = {
  "video/mp4": ".mp4",
  "video/quicktime": ".mov",
  "video/webm": ".webm",
  "video/x-matroska": ".mkv",
  "video/x-msvideo": ".avi",
  "video/ogg": ".ogv",
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
};

function sanitizeAttachmentName(name: string | undefined, mimeType: string, fallbackStem: string): { stem: string; ext: string } {
  const rawBase = (name ?? "").split(/[\\/]/).pop() ?? "";
  const rawExt = extname(rawBase).toLowerCase();
  const safeExt = /^\.[a-z0-9]{1,8}$/.test(rawExt) ? rawExt : (MEDIA_EXTS[mimeType.toLowerCase()] ?? (mimeType.startsWith("image/") ? ".png" : ".mp4"));
  const rawStem = rawExt ? rawBase.slice(0, -rawExt.length) : rawBase;
  const stem = rawStem
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "")
    .slice(0, 80) || fallbackStem;
  return { stem, ext: safeExt };
}

/** Save a raw media attachment into `<workspace>/.attachments/<sanitized-unique-name>` and return its relative POSIX path. */
function saveAttachment(workspace: string, mimeType: string, data: string, name?: string): string {
  const dir = join(workspace, ".attachments");
  const existingDir = lstatSync(dir, { throwIfNoEntry: false });
  if (existingDir?.isSymbolicLink()) throw new Error("refused symlinked .attachments directory");
  mkdirSync(dir, { recursive: true });
  if (lstatSync(dir).isSymbolicLink()) throw new Error("refused symlinked .attachments directory");
  const { stem, ext } = sanitizeAttachmentName(name, mimeType, mimeType.startsWith("image/") ? "image" : "video");
  let fileName = `${stem}${ext}`;
  for (let n = 2; lstatSync(join(dir, fileName), { throwIfNoEntry: false }) !== undefined; n++) fileName = `${stem}-${n}${ext}`;
  writeFileSync(join(dir, fileName), Buffer.from(data, "base64"));
  return `.attachments/${fileName}`;
}

/**
 * Build ACP prompt blocks uniformly across all coding agents:
 * - Images become labeled ACP `image` blocks when supported, else saved to `<workspace>/.attachments/<name>` with a note.
 * - Videos save raw bytes to `<workspace>/.attachments/<name>`, send extracted
 *   JPEG keyframes as labeled ACP `image` blocks, and append a concise note
 *   pointing to the raw file on disk.
 */
export function promptOf(text: string, files: Attached[], images: boolean, workspace?: string): acp.ContentBlock[] {
  const media: acp.ContentBlock[] = [];
  const notes: string[] = [];
  for (const f of files) {
    const img = /^data:(image\/[\w.+-]+);base64,(.*)$/s.exec(f.url);
    if (img) {
      if (images) {
        media.push({ type: "text", text: f.label }, { type: "image", mimeType: img[1], data: img[2] });
      } else if (workspace) {
        const savedPath = saveAttachment(workspace, img[1], img[2], f.name);
        const base = f.label.replace(/\]$/, "");
        notes.push(`${base} saved at ${savedPath} — this agent does not accept inline images; inspect the saved file directly]`);
      }
      continue;
    }
    const vid = /^data:(video\/[\w.+-]+);base64,(.*)$/s.exec(f.url);
    if (vid) {
      const savedPath = workspace ? saveAttachment(workspace, vid[1], vid[2], f.name) : undefined;
      const frames = (f.frames ?? []).flatMap((fr) => {
        const fm = /^data:(image\/[\w.+-]+);base64,(.*)$/s.exec(fr.dataUrl);
        return fm ? [{ timeSec: fr.timeSec, mimeType: fm[1], data: fm[2] }] : [];
      });
      if (images && frames.length) {
        const base = f.label.replace(/\]$/, "");
        frames.forEach((fr, i) => {
          const sec = Number.isFinite(fr.timeSec) ? `${fr.timeSec.toFixed(1)}s` : `${i}s`;
          media.push(
            { type: "text", text: `${base} — frame ${i + 1}/${frames.length} at ${sec}]` },
            { type: "image", mimeType: fr.mimeType, data: fr.data },
          );
        });
      }
      if (savedPath) {
        const base = f.label.replace(/\]$/, "");
        notes.push(
          images && frames.length
            ? `${base} saved at ${savedPath} — keyframes attached above; inspect the raw video file directly if you need closer frames or audio]`
            : `${base} saved at ${savedPath} — inspect the raw video file directly]`,
        );
      }
    }
  }
  return [{ type: "text", text }, ...media, ...(notes.length ? [{ type: "text" as const, text: notes.join("\n") }] : [])];
}
