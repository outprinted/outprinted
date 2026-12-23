import { phaseOf, swept } from "../../cad/moves";
import type { ExplodeMap } from "../../cad/pieces";
import { poseLabel } from "../../cad/pointed";
import type { Frame } from "../../cad/section";
import type { MotionRange } from "../../cad/shared";
import { paintSelection } from "./mesh";
import { showCurrent } from "./viewportPose";
import { downscale, labeled } from "./viewportScene";
import { activeCamera, CLIP_FPS, CLIP_LOOK_DOWN, CLIP_SECONDS, drawn, type State } from "./viewportState";

/** The user's own view, as they see it, their strokes numbered: what an agent outside the app is shown of their drawings (MCP's pointed). */
export async function captureView(s: State | null, selectedFaceIds: string[]): Promise<Frame | null> {
  if (!s) return null;
  const { renderer, scene } = s;
  const camera = activeCamera(s);
  const ring = s.depthRing.visible;
  const spot = s.spotRing.visible;
  try {
    if (s.shown) paintSelection(s.shown.mesh.geometry, s.shown.groups, []);
    const apart = !!s.explode && s.explode.value !== s.explode.map.rest;
    const pose = poseLabel(s.values ? { motions: s.values } : {});
    const inked = s.ink.strokes.size > 0 || s.ink.labels.length > 0;
    s.marks.visible = s.depthRing.visible = s.spotRing.visible = false;
    renderer.render(scene, camera);
    s.marks.visible = true;
    const numberedTags = s.ink.numberTags(camera);
    const what = inked
      ? s.shown
        ? `, with the drawings on the part${numberedTags.length ? ", their strokes numbered" : ""}`
        : `, with their 3D sketch (no part built yet)${numberedTags.length ? ", their strokes numbered" : ""}`
      : "";
    return {
      view: `the user's own view, as they see it${what}${apart ? ", the assembly pulled apart" : ""}${pose}`,
      dataUrl: downscale(renderer.domElement, 800, numberedTags, s),
    };
  } finally {
    s.marks.visible = true;
    s.depthRing.visible = ring;
    s.spotRing.visible = spot;
    if (s.shown) paintSelection(s.shown.mesh.geometry, s.shown.groups, selectedFaceIds);
    s.redraw();
  }
}

async function withCleanCanvas<T>(s: State | null, labelEl: HTMLDivElement | null, selectedFaceIds: string[], fn: (s: State) => Promise<T>): Promise<T | null> {
  if (!s || (!s.shown && s.ink.strokes.size === 0 && s.ink.labels.length === 0)) return null;
  const hidden = [s.marks, s.depthRing, s.spotRing].filter((g) => g.visible);
  for (const g of hidden) g.visible = false;
  if (labelEl) labelEl.style.visibility = "hidden";
  if (s.shown) paintSelection(s.shown.mesh.geometry, s.shown.groups, []);
  try {
    return await fn(s);
  } finally {
    for (const g of hidden) g.visible = true;
    if (labelEl) labelEl.style.visibility = "";
    if (s.shown) paintSelection(s.shown.mesh.geometry, s.shown.groups, selectedFaceIds);
    s.redraw();
  }
}

export function captureScreenshot(s: State | null, hostEl: HTMLDivElement, labelEl: HTMLDivElement | null, selectedFaceIds: string[]): Promise<Blob | null> {
  return withCleanCanvas(s, labelEl, selectedFaceIds, async (st) => {
    const ratio = st.renderer.getPixelRatio();
    st.renderer.setPixelRatio(Math.min(3, ratio * 2));
    st.renderer.setSize(hostEl.clientWidth, hostEl.clientHeight);
    st.renderer.render(drawn(st), activeCamera(st));
    const canvas = st.onStage || !st.ink.labels.length ? st.renderer.domElement : labeled(st, st.renderer.domElement);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
    st.renderer.setPixelRatio(ratio);
    st.renderer.setSize(hostEl.clientWidth, hostEl.clientHeight);
    return blob;
  });
}

export function recordOrbitClip(
  s: State | null,
  labelEl: HTMLDivElement | null,
  selectedFaceIds: string[],
  opts: {
    moves: boolean;
    explodes: boolean;
    hasMotions: boolean;
    loadMotions: () => Promise<MotionRange[] | null>;
    loadExplode: () => Promise<ExplodeMap | null>;
  },
): Promise<Blob | null> {
  return withCleanCanvas(s, labelEl, selectedFaceIds, async (st) => {
    const { BufferTarget, CanvasSource, Mp4OutputFormat, Output, QUALITY_HIGH, canEncodeVideo } = await import("mediabunny");
    let painted = st.ink.labels.length ? document.createElement("canvas") : null;
    if (painted) {
      [painted.width, painted.height] = [st.renderer.domElement.width, st.renderer.domElement.height];
      if (!painted.getContext("2d")) painted = null;
    }
    const canvas = painted ?? st.renderer.domElement;
    const width = canvas.width & ~1;
    const height = canvas.height & ~1;
    if (!(await canEncodeVideo("avc", { width, height }))) return null;
    const [loadedMotions] = await Promise.all([opts.moves && opts.hasMotions ? opts.loadMotions().catch(() => null) : null, opts.explodes ? opts.loadExplode() : null]);
    const output = new Output({ format: new Mp4OutputFormat({ fastStart: "in-memory" }), target: new BufferTarget() });
    const video = new CanvasSource(canvas, { codec: "avc", quality: QUALITY_HIGH, transform: { crop: { left: 0, top: 0, width, height } } });
    output.addVideoTrack(video, { frameRate: CLIP_FPS });
    await output.start();
    const camera = activeCamera(st);
    const saved = { position: camera.position.clone(), target: st.controls.target.clone(), explode: st.explode?.value };
    const offset = camera.position.clone().sub(st.controls.target);
    const start = Math.atan2(offset.y, offset.x);
    const radius = offset.length() * Math.cos(CLIP_LOOK_DOWN);
    const above = offset.length() * Math.sin(CLIP_LOOK_DOWN);
    const e = st.explode;
    const plays = !!loadedMotions?.length;
    const split = plays && e ? 0.5 : plays ? 1 : 0;
    const clip = { values: null as Record<string, number> | null };
    st.clip = clip;
    st.controls.enabled = false;
    const frames = CLIP_SECONDS * CLIP_FPS;
    try {
      for (let i = 0; i < frames; i++) {
        const elapsed = i / CLIP_FPS;
        const k = i / frames;
        const a = start + k * Math.PI * 2;
        camera.position.set(st.controls.target.x + Math.cos(a) * radius, st.controls.target.y + Math.sin(a) * radius, st.controls.target.z + above);
        camera.lookAt(st.controls.target);
        clip.values = k < split && loadedMotions?.length ? Object.fromEntries(loadedMotions.map((m) => [m.name, swept(m, phaseOf(m, 0) + k / split)])) : null;
        if (e) e.value = k < split ? e.map.rest : e.map.rest + (e.map.max - e.map.rest) * 0.6 * Math.sin((Math.PI * (k - split)) / (1 - split)) ** 2;
        showCurrent(st);
        st.renderer.render(st.scene, camera);
        if (painted) labeled(st, st.renderer.domElement, painted);
        await video.add(elapsed, 1 / CLIP_FPS);
      }
      await output.finalize();
    } finally {
      if (output.state !== "finalized") await output.cancel();
      camera.position.copy(saved.position);
      st.controls.target.copy(saved.target);
      if (e && saved.explode !== undefined) e.value = saved.explode;
      st.clip = null;
      showCurrent(st);
      st.controls.enabled = true;
      st.controls.update();
    }
    return new Blob([output.target.buffer!], { type: "video/mp4" });
  });
}
