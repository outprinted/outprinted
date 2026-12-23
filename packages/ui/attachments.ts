import { randomUuid } from "@platform/shared/uuid.ts";

/**
 * What a paste, a drop or a file pick brings, made ready to send: a photo
 * downscaled, a video read whole with up to 8 evenly spaced JPEG keyframes
 * extracted for coding agents (plus poster preview), and any other file kept
 * as it is.
 */

/** Max edge length for an attached image, in pixels. */
const MAX_EDGE = 1280;
/** Max size for an attached video file (raw bytes are saved to `.attachments/`). */
const VIDEO_MAX_BYTES = 20 * 1024 * 1024;
/** Max number of evenly spaced JPEG keyframes extracted from a video in the browser. */
const VIDEO_MAX_FRAMES = 8;
/** Max edge length for extracted video keyframes, in pixels. */
const VIDEO_FRAME_MAX_EDGE = 1024;
const VIDEO_FRAME_QUALITY = 0.82;

interface VideoFrame {
  timeSec: number;
  dataUrl: string;
}

export interface Attachment {
  id: string;
  name: string;
  kind: "image" | "video" | "file";
  /** Data URL: downscaled JPEG for an image, raw video data URL for a video; empty for any other file. */
  dataUrl: string;
  bytes: number;
  /** Preview frame of a video (the first decoded keyframe when available). */
  poster?: string;
  /** Up to 8 evenly spaced JPEG keyframes extracted from a video in the browser. */
  frames?: VideoFrame[];
  /** Original File object (kept for other files and raw video attachments). */
  file?: File;
}

/**
 * `bitmap` drawn on a canvas no wider than `width` nor taller than `height`,
 * never enlarged, over white: a JPEG made of it has no transparency, and
 * what was transparent would turn black.
 */
export function shrunk(bitmap: ImageBitmap, width: number, height = width): HTMLCanvasElement {
  const scale = Math.min(1, width / bitmap.width, height / bitmap.height);
  const canvas = document.createElement("canvas");
  [canvas.width, canvas.height] = [Math.round(bitmap.width * scale), Math.round(bitmap.height * scale)];
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  return canvas;
}

async function prepareImage(file: File | Blob, name = "pasted image"): Promise<Attachment> {
  const bitmap = await createImageBitmap(file);
  const canvas = shrunk(bitmap, MAX_EDGE);
  bitmap.close();

  const dataUrl = canvas.toDataURL("image/jpeg", 0.88);
  const original = file instanceof File ? file : new File([file], /\.[a-z0-9]+$/i.test(name) ? name : `${name.replace(/\s+/g, "-")}.png`, { type: file.type || "image/png" });
  return {
    id: randomUuid(),
    name,
    kind: "image",
    dataUrl,
    bytes: Math.round((dataUrl.length - dataUrl.indexOf(",") - 1) * 0.75),
    file: original,
  };
}

/**
 * Prepare a video attachment uniformly for every ACP agent: read the raw bytes
 * (to persist under `<workspace>/.attachments/` and preview in the chat) and
 * extract up to 8 evenly spaced JPEG keyframes. Short or unseekable clips degrade
 * gracefully without failing the upload.
 */
async function prepareVideo(file: File | Blob, name = "video"): Promise<Attachment> {
  if (file.size > VIDEO_MAX_BYTES) throw new Error(`${name}: it is ${(file.size / 1024 / 1024).toFixed(0)} MB, and a video has to be under ${VIDEO_MAX_BYTES / 1024 / 1024} MB.`);
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result as string);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(file);
  });
  const frames = await extractVideoFrames(file);
  const poster = frames[0]?.dataUrl;
  return {
    id: randomUuid(),
    name,
    kind: "video",
    dataUrl,
    bytes: file.size,
    ...(poster ? { poster } : {}),
    ...(frames.length ? { frames } : {}),
    ...(file instanceof File ? { file } : {}),
  };
}

/** Evenly spaced interior timestamps for up to `VIDEO_MAX_FRAMES` keyframes. */
function frameTimestamps(durationSec: number): number[] {
  if (!Number.isFinite(durationSec) || durationSec <= 0) return [0];
  if (durationSec < 0.25) return [0];
  const count = durationSec < 1 ? Math.max(1, Math.min(VIDEO_MAX_FRAMES, Math.round(durationSec * 4))) : VIDEO_MAX_FRAMES;
  if (count === 1) return [Number(Math.min(0.5, durationSec / 2).toFixed(2))];
  return Array.from({ length: count }, (_, i) => Number((((i + 0.5) / count) * durationSec).toFixed(2)));
}

/** Extract up to 8 evenly spaced JPEG keyframes from `file`, tolerating short or unseekable videos. */
async function extractVideoFrames(file: Blob): Promise<VideoFrame[]> {
  const url = URL.createObjectURL(file);
  const frames: VideoFrame[] = [];
  try {
    const video = document.createElement("video");
    video.muted = true;
    video.playsInline = true;
    video.preload = "auto";
    video.src = url;
    const soon = <T,>(p: Promise<T>, ms = 4000) => Promise.race([p, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timed out")), ms))]);
    await soon(
      new Promise<void>((resolve, reject) => {
        video.onloadeddata = () => resolve();
        video.onerror = () => reject(new Error("cannot decode"));
      }),
    );
    if (!video.videoWidth || !video.videoHeight) return frames;
    const scale = Math.min(1, VIDEO_FRAME_MAX_EDGE / Math.max(video.videoWidth, video.videoHeight));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
    canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
    const ctx = canvas.getContext("2d");
    if (!ctx) return frames;

    const capture = (timeSec: number) => {
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      frames.push({ timeSec: Number(Math.max(0, timeSec).toFixed(1)), dataUrl: canvas.toDataURL("image/jpeg", VIDEO_FRAME_QUALITY) });
    };

    const times = frameTimestamps(video.duration);
    for (const target of times) {
      try {
        if (Math.abs(video.currentTime - target) > 0.02) {
          await soon(
            new Promise<void>((resolve, reject) => {
              video.onseeked = () => resolve();
              video.onerror = () => reject(new Error("seek failed"));
              video.currentTime = target;
            }),
            2000,
          );
        }
        capture(Number.isFinite(video.currentTime) ? video.currentTime : target);
      } catch {
        // Unseekable or ended early: if nothing was captured yet, keep the initial decoded frame.
        if (frames.length === 0) {
          try {
            capture(Number.isFinite(video.currentTime) ? video.currentTime : 0);
          } catch {
            // Cannot paint frame.
          }
        }
        break;
      }
    }
    return frames;
  } catch {
    return frames;
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function prepareFile(file: File | Blob): Promise<Attachment | null> {
  const name = (file as File).name || undefined;
  if (file.type.startsWith("image/") && file.type !== "image/svg+xml") {
    return prepareImage(file, name).catch((e: unknown) => {
      throw new Error(`${name ?? "the pasted picture"}: this browser could not read the picture (${(e instanceof Error ? e.message : String(e)).replace(/\.$/, "")}).`);
    });
  }
  if (file.type.startsWith("video/")) {
    return prepareVideo(file, name);
  }
  if (!name || !(file instanceof File)) return null;
  return { id: randomUuid(), name, kind: "file", dataUrl: "", bytes: file.size, file };
}

/**
 * Pull every image, video and file out of a paste, drop or file pick: each
 * made ready on its own, so one that cannot be leaves the rest attached and
 * is reported in `refused`.
 */
export async function attachmentsFrom(data: DataTransfer | { files?: FileList | File[] } | null): Promise<{ attached: Attachment[]; refused: string[] }> {
  if (!data) return { attached: [], refused: [] };
  const files = [...(data.files ?? [])];
  const blobs = files.length ? files : "items" in data ? [...(data.items ?? [])].map((i) => i.getAsFile()).filter((f): f is File => !!f) : [];
  const made = await Promise.allSettled(blobs.map((f) => prepareFile(f)));
  return {
    attached: made.flatMap((m) => (m.status === "fulfilled" && m.value ? [m.value] : [])),
    refused: made.flatMap((m) => (m.status === "rejected" ? [m.reason instanceof Error ? m.reason.message : String(m.reason)] : [])),
  };
}
