import * as THREE from "three";
import { warm } from "../../warm";

/**
 * The dark where things meet what they stand on: what a lamp's shadow leaves
 * out, as it is light from all round that does not get there. The scene is
 * looked at from under the floor, darker the nearer a thing is, and that is
 * laid on the floor out of focus. It stays where the part was tried, for what
 * is left there; a part that is sent off has a patch of its own that goes
 * along, and so has a board that is put under it.
 */

const quad = (fragmentShader: string, uniforms: THREE.ShaderMaterialParameters["uniforms"]) =>
  new THREE.ShaderMaterial({ depthTest: false, depthWrite: false, uniforms: uniforms!, vertexShader: "varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }", fragmentShader });

/** The farther a thing is off the floor, the less it darkens it, down to nothing at `high`. */
const shade = (shader: THREE.WebGLProgramParametersWithUniforms) => {
  shader.fragmentShader = shader.fragmentShader.replace("#include <opaque_fragment>", "gl_FragColor = vec4(vec3(pow(1.0 - gl_FragCoord.z, 1.6)), 1.0);").replace("#include <tonemapping_fragment>", "").replace("#include <colorspace_fragment>", "");
};

/** The most points the dark is drawn with along a patch's longer side, and how many of them there are to the width it is out of focus by. */
const FINE = 1024;
const TO_SOFT = 5;
/** What only the floor is darkened by, and not what lies on that itself: the board under a part. */
const UNDER = 1;
/** How far under what it lies on a patch is looked from, mm. */
const BELOW = 2;

/** What the dark is like: of what is up to `high` over the floor, out of focus by `soft` mm, and how `dark` at most. */
export interface Dark {
  high: number;
  soft: number;
  dark: number;
}

/** What the patches of one scene are drawn with. */
interface Tools {
  scene: THREE.Scene;
  blur: THREE.ShaderMaterial;
  page: THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial>;
  flat: THREE.Camera;
}

/** The dark on one flat thing, `w` by `d` mm about its own middle, facing +Z of whatever it is put in. */
class Patch {
  readonly object: THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial>;
  readonly eye: THREE.OrthographicCamera;
  private readonly targets: [THREE.WebGLRenderTarget, THREE.WebGLRenderTarget];
  private readonly step: THREE.Vector2;
  private readonly look: THREE.Matrix4;

  constructor(w: number, d: number, { high, soft, dark }: Dark) {
    this.eye = new THREE.OrthographicCamera(-w / 2, w / 2, d / 2, -d / 2, 0.5, high + BELOW);
    this.eye.matrixAutoUpdate = this.eye.matrixWorldAutoUpdate = false;
    this.look = new THREE.Matrix4().lookAt(new THREE.Vector3(), new THREE.Vector3(0, 0, 1), new THREE.Vector3(0, 1, 0)).setPosition(0, 0, -BELOW - 0.1);
    const side = Math.max(w, d);
    const points = Math.min(FINE, Math.max(256, (side / soft) * TO_SOFT)) / side;
    const [x, y] = [Math.ceil(w * points), Math.ceil(d * points)];
    this.targets = [new THREE.WebGLRenderTarget(x, y), new THREE.WebGLRenderTarget(x, y, { depthBuffer: false })];
    this.step = new THREE.Vector2(soft / w, soft / d);
    this.object = new THREE.Mesh(
      new THREE.PlaneGeometry(w, d),
      new THREE.ShaderMaterial({
        transparent: true,
        depthWrite: false,
        polygonOffset: true,
        polygonOffsetFactor: -2,
        polygonOffsetUnits: -2,
        // `but`: where another patch lies already, from corner to corner.
        uniforms: { seen: { value: this.targets[0].texture }, dark: { value: dark }, but: { value: new THREE.Vector4(1, 1, 0, 0) } },
        vertexShader: "varying vec2 vUv; varying vec2 vAt; void main() { vUv = uv; vec4 at = modelMatrix * vec4(position, 1.0); vAt = at.xy; gl_Position = projectionMatrix * viewMatrix * at; }",
        // From under the floor left is right.
        fragmentShader: "uniform sampler2D seen; uniform float dark; uniform vec4 but; varying vec2 vUv; varying vec2 vAt; void main() { if (all(greaterThan(vAt, but.xy)) && all(lessThan(vAt, but.zw))) discard; gl_FragColor = vec4(0.09, 0.055, 0.03, texture2D(seen, vec2(1.0 - vUv.x, vUv.y)).r * dark); }",
      }),
    );
    this.object.position.z = 0.1;
    this.object.renderOrder = 1;
  }

  draw(renderer: THREE.WebGLRenderer, { scene, blur, page, flat }: Tools): void {
    this.object.updateWorldMatrix(true, false);
    this.eye.matrixWorld.multiplyMatrices(this.object.matrixWorld, this.look);
    this.eye.matrixWorldInverse.copy(this.eye.matrixWorld).invert();
    const [a, b] = this.targets;
    renderer.setRenderTarget(a);
    renderer.render(scene, this.eye);
    // Twice over, the second wider: dark right at the edge, and faint a good way out.
    for (const wide of [0.5, 1])
      for (const [from, to, x, y] of [[a, b, this.step.x, 0], [b, a, 0, this.step.y]] as const) {
        blur.uniforms.seen!.value = from.texture;
        (blur.uniforms.by!.value as THREE.Vector2).set(x * wide, y * wide);
        renderer.setRenderTarget(to);
        renderer.render(page, flat);
      }
  }

  dispose(): void {
    this.object.removeFromParent();
    for (const t of this.targets) t.dispose();
    this.object.geometry.dispose();
    this.object.material.dispose();
  }
}

export class Contact {
  /** What lies on the floor of it. */
  readonly object = new THREE.Group();
  private readonly tools: Tools;
  private readonly how: Dark;
  private readonly home: Patch;
  private readonly away: Patch;
  private board: Patch | null = null;

  /** Over `w` by `d` mm of the floor about `at`, and over `far` mm each way round a part that is sent off from there. */
  constructor({ at, w, d, far, ...how }: { at: THREE.Vector3; w: number; d: number; far: number } & Dark) {
    const blur = quad(
      "uniform sampler2D seen; uniform vec2 by; varying vec2 vUv; void main() { float sum = 0.0; float all = 0.0; for (int i = -6; i <= 6; i++) { float t = float(i) / 6.0; float k = exp(-t * t * 3.2); sum += texture2D(seen, vUv + by * t).r * k; all += k; } gl_FragColor = vec4(vec3(sum / all), 1.0); }",
      { seen: { value: null }, by: { value: new THREE.Vector2() } },
    );
    const page = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), blur);
    page.frustumCulled = false;
    this.tools = { scene: new THREE.Scene(), blur, page, flat: new THREE.Camera() };
    this.how = how;
    [this.home, this.away] = [new Patch(w, d, how), new Patch(2 * far, 2 * far, how)];
    for (const { eye } of [this.home, this.away]) eye.layers.enable(UNDER);
    (this.away.object.material.uniforms.but!.value as THREE.Vector4).set(at.x - w / 2, at.y - d / 2, at.x + w / 2, at.y + d / 2);
    this.away.object.visible = false;
    this.object.position.copy(at);
    this.object.add(this.home.object, this.away.object);
  }

  /** Lets `of` darken what it stands on, wherever it is moved. Its shape stays its owner's; `inject` moves it as its own material does, and what is `under` the rest darkens the floor alone. What comes back takes it out again. */
  add(of: THREE.Mesh, { inject, under = false }: { inject?: (shader: THREE.WebGLProgramParametersWithUniforms) => void; under?: boolean } = {}): () => void {
    const material = new THREE.MeshBasicMaterial({ side: THREE.DoubleSide });
    material.onBeforeCompile = (shader) => {
      inject?.(shader);
      shade(shader);
    };
    // It takes none of the darkness of what is on it: of the two the darker is seen.
    if (under) Object.assign(material, { transparent: true, depthTest: false, depthWrite: false, blending: THREE.CustomBlending, blendEquation: THREE.MaxEquation });
    material.customProgramCacheKey = () => (inject ? "contact-moved" : "contact");
    const twin = new THREE.Mesh(of.geometry, material);
    twin.frustumCulled = false;
    twin.matrixAutoUpdate = twin.matrixWorldAutoUpdate = false;
    twin.matrixWorld = of.matrixWorld;
    if (under) twin.layers.set(UNDER);
    this.tools.scene.add(twin);
    return () => {
      twin.removeFromParent();
      material.dispose();
    };
  }

  /** A part sent off is here now, in the scene's own frame; null when none is. */
  follow(at: { x: number; y: number } | null): void {
    this.away.object.visible = !!at;
    if (at) this.away.object.position.set(at.x - this.object.position.x, at.y - this.object.position.y, 0.1);
  }

  /** Lays the dark on a board too, `w` by `d` about the middle of its top, which is at z = 0 of `on`; null takes it away. */
  onto(on: { object: THREE.Object3D; w: number; d: number } | null): void {
    this.board?.dispose();
    this.board = null;
    if (!on) return;
    this.board = new Patch(on.w, on.d, this.how);
    on.object.add(this.board.object);
  }

  /** Has what it looks with made ready, which its first look would wait for. */
  async warm(renderer: THREE.WebGLRenderer, signal: AbortSignal): Promise<void> {
    await warm(renderer, this.tools.scene, this.home.eye, undefined, signal);
    await warm(renderer, this.tools.page, this.tools.flat, undefined, signal);
  }

  /** Look again, from under where it lies: something has moved. */
  draw(renderer: THREE.WebGLRenderer): void {
    const was = renderer.getRenderTarget();
    const clear = renderer.getClearColor(new THREE.Color());
    const alpha = renderer.getClearAlpha();
    renderer.setClearColor(0x000000, 1);
    for (const patch of [this.home, this.away, this.board]) if (patch?.object.visible) patch.draw(renderer, this.tools);
    renderer.setRenderTarget(was);
    renderer.setClearColor(clear, alpha);
  }

  dispose(): void {
    for (const o of this.tools.scene.children) ((o as THREE.Mesh).material as THREE.Material).dispose();
    for (const patch of [this.home, this.away, this.board]) patch?.dispose();
    this.tools.page.geometry.dispose();
    this.tools.blur.dispose();
  }
}
