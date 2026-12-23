/**
 * Whether this browser lets the page draw the part in 3D, and what a stage
 * shows where it does not. The viewport draws with three.js, which needs
 * WebGL 2; a browser that refuses it — one on a software renderer that
 * refuses it, or one with WebGL switched off — threw as the viewport started, and the page said
 * "Something went wrong!" with nothing of the part. Asked once, before a
 * viewport is made: a canvas of its own asked for a context, the browser's
 * own words on why it gave none kept (`webglcontextcreationerror`).
 */

/** The renderers that draw on the processor: Mesa's, Chromium's own and Windows's (WARP, the Basic Render Driver). */
const SOFTWARE = /llvmpipe|softpipe|SwiftShader|Basic Render|WARP/i;

let probed: { refused: string | null; software: boolean } | undefined;

function probeWebgl(): { refused: string | null; software: boolean } {
  if (probed) return probed;
  if (typeof document === "undefined") return { refused: null, software: false };
  const canvas = document.createElement("canvas");
  let said = "";
  canvas.addEventListener("webglcontextcreationerror", (e) => void (said = (e as WebGLContextEvent).statusMessage ?? ""), { once: true });
  let gl: WebGL2RenderingContext | null = null;
  try {
    gl = canvas.getContext("webgl2");
  } catch (e) {
    said ||= e instanceof Error ? e.message : String(e);
  }
  let software = false;
  if (gl) {
    try {
      const named = gl.getExtension("WEBGL_debug_renderer_info");
      software = SOFTWARE.test(String(gl.getParameter(named ? named.UNMASKED_RENDERER_WEBGL : gl.RENDERER)));
    } catch {
      // Renderer info unavailable; treat as hardware-accelerated.
    }
    // Let go of at once: a browser keeps only so many contexts, and the viewport's is the one that counts.
    gl.getExtension("WEBGL_lose_context")?.loseContext();
  }
  probed = { refused: gl ? null : said.trim() || "the browser gives this page no WebGL", software };
  return probed;
}

/** Why this browser gives the page no WebGL 2, in its own words where it says them; null where it gives it. */
export function webglRefused(): string | null {
  return probeWebgl().refused;
}

/** Whether this page's WebGL 2 draws on the processor, by the renderer it names; asked once. */
export function webglSoftware(): boolean {
  return probeWebgl().software;
}

/**
 * The part as a picture, where the stage cannot draw it in 3D: the sheet of
 * views the server makes of the build on screen (sheet.ts `stagePicture`),
 * and a line saying the 3D view is unavailable here and why. `picture` is
 * its address, or a data URL; none, the line alone, nothing built or the
 * picture still on its way.
 */
export function PartPicture({ picture, refused, waiting }: { picture: string | undefined; refused: string; waiting?: string }) {
  return (
    <div className="absolute inset-0 flex flex-col">
      <div className="relative min-h-0 flex-1">{picture ? <img src={picture} alt="The part as built, seen from each side" className="absolute inset-0 size-full object-contain" /> : waiting && <p className="absolute inset-0 grid place-items-center text-meta text-muted-foreground">{waiting}</p>}</div>
      <p role="status" className="border-t border-border bg-surface/95 px-3 py-1.5 text-meta text-muted-foreground">
        {`The 3D view is unavailable here: ${refused.replace(/[.\s]+$/, "")}. These are pictures of the part as built.`}
      </p>
    </div>
  );
}
