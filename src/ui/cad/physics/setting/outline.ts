import * as THREE from "three";
import { token } from "../../viewportState";

/** A line round a thing under the pointer that can be moved, drawn from its outline on the screen: as wide close by as far off. */

/** How wide it is, CSS px. */
const WIDE = 3.2;

export interface Outlined {
  shape: THREE.BufferGeometry;
  /** Where it is now, read each time it is drawn. */
  at: () => THREE.Matrix4;
}

export class Outline {
  /** Over the whole view, after all else. */
  readonly object: THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial>;
  private readonly scene = new THREE.Scene();
  private readonly solid = new THREE.MeshBasicMaterial({ side: THREE.DoubleSide, toneMapped: false });
  private readonly target = new THREE.WebGLRenderTarget(1, 1, { samples: 4 });
  private readonly size = new THREE.Vector2();

  constructor() {
    this.object = new THREE.Mesh(
      new THREE.PlaneGeometry(2, 2),
      new THREE.ShaderMaterial({
        transparent: true,
        depthTest: false,
        depthWrite: false,
        toneMapped: false,
        uniforms: { mask: { value: this.target.texture }, wide: { value: new THREE.Vector2() }, color: { value: token("--accent", "#57b6f5") } },
        vertexShader: "varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }",
        // White against the thing, the app's own blue round that.
        fragmentShader: `uniform sampler2D mask; uniform vec2 wide; uniform vec3 color; varying vec2 vUv;
void main() {
  float near = 0.0; float far = 0.0;
  for (int i = 0; i < 20; i++) {
    float a = float(i) * 0.31415927;
    vec2 way = vec2(cos(a), sin(a)) * wide;
    near = max(near, texture2D(mask, vUv + way * 0.36).r);
    far = max(far, max(texture2D(mask, vUv + way).r, texture2D(mask, vUv + way * 0.7).r));
  }
  float out_ = 1.0 - texture2D(mask, vUv).r;
  gl_FragColor = vec4(mix(color, vec3(1.0), near), far * out_ * 0.95);
  #include <colorspace_fragment>
}`,
      }),
    );
    this.object.frustumCulled = false;
    this.object.renderOrder = 30;
    this.object.visible = false;
  }

  /** Draws it round these; none takes it away. Their shapes stay their owner's. */
  show(what: readonly Outlined[]): void {
    this.scene.clear();
    this.object.visible = what.length > 0;
    for (const { shape, at } of what) {
      const mesh = new THREE.Mesh(shape, this.solid);
      mesh.frustumCulled = mesh.matrixAutoUpdate = mesh.matrixWorldAutoUpdate = false;
      mesh.userData.at = at;
      this.scene.add(mesh);
    }
  }

  draw(renderer: THREE.WebGLRenderer, camera: THREE.Camera): void {
    if (!this.object.visible) return;
    renderer.getDrawingBufferSize(this.size);
    if (this.target.width !== this.size.x || this.target.height !== this.size.y) this.target.setSize(this.size.x, this.size.y);
    const px = WIDE * renderer.getPixelRatio();
    (this.object.material.uniforms.wide!.value as THREE.Vector2).set(px / this.size.x, px / this.size.y);
    for (const m of this.scene.children) m.matrixWorld.copy((m.userData.at as () => THREE.Matrix4)());
    const was = renderer.getRenderTarget();
    const clear = renderer.getClearColor(new THREE.Color());
    const alpha = renderer.getClearAlpha();
    renderer.setClearColor(0x000000, 0);
    renderer.setRenderTarget(this.target);
    renderer.clear();
    renderer.render(this.scene, camera);
    renderer.setRenderTarget(was);
    renderer.setClearColor(clear, alpha);
  }

  dispose(): void {
    this.solid.dispose();
    this.target.dispose();
    this.object.geometry.dispose();
    this.object.material.dispose();
  }
}
