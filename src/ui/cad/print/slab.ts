import * as THREE from "three";

/**
 * A build plate as the stage draws one under a print: a slab with a line
 * every 10 mm, in the color of the plate its name says it is, drawn and lit
 * alike under the plates as they go to the slicer (platesScene.ts) and the
 * layers as they come back (Preview.tsx).
 */

interface Look {
  color: string;
  /** Its surface has a grain. */
  textured?: boolean;
}

/** The plates sliced on, by the names the slicer has of them (cad/print/settings.ts BEDS). */
const LOOKS: ReadonlyArray<readonly [RegExp, Look]> = [
  [/textured/i, { color: "#b8924c", textured: true }],
  [/cool|supertack/i, { color: "#2c2e33" }],
  [/engineering/i, { color: "#70757d" }],
  [/high temp|smooth/i, { color: "#5a4a2c" }],
];
const PLAIN: Look = { color: "#3a3e45" };

/** A plate beside the one chosen. */
export const ASIDE: Look = { color: "#4b505a" };

/** How a plate of that name looks. */
export const lookOf = (name: string | undefined): Look => LOOKS.find(([named]) => name && named.test(name))?.[1] ?? PLAIN;

export type Outline = ReadonlyArray<readonly [number, number]>;

/** The outline of a plain rectangle, from its least corner. */
export const rectangle = ([x, y]: readonly [number, number], [w, d]: readonly [number, number]): Outline => [
  [x, y],
  [x + w, y],
  [x + w, y + d],
  [x, y + d],
];

/** A textured plate's grain: light and dark specks, a tile of it every 40 mm (a slab's faces are mapped in mm). */
function speckle(): THREE.Texture {
  const side = 256;
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = side;
  const pen = canvas.getContext("2d")!;
  const grain = pen.createImageData(side, side);
  for (let i = 0; i < side * side; i++) {
    const v = 214 + Math.floor(Math.random() * 42);
    grain.data.set([v, v, v, 255], 4 * i);
  }
  pen.putImageData(grain, 0, 0);
  const texture = new THREE.CanvasTexture(canvas);
  texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
  texture.repeat.set(1 / 40, 1 / 40);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 4;
  return texture;
}

/** The light a print is shown in: from above and the front, where it is looked at from, so a dark piece shows its shape on its plate. */
export function lamps(): THREE.Light[] {
  const sky = new THREE.HemisphereLight(0xf4f6fa, 0x6a7078, 1.9);
  sky.position.set(0, 0, 1);
  const key = new THREE.DirectionalLight(0xfff6ec, 1.9);
  key.position.set(0.8, -1.6, 2);
  const rim = new THREE.DirectionalLight(0xdbe8ff, 0.7);
  rim.position.set(-1.3, 1.4, 0.9);
  return [sky, key, rim];
}

export class Slab {
  readonly group = new THREE.Group();
  /** What a pointer meets of it. */
  readonly face: THREE.Mesh;
  private readonly surface = new THREE.MeshStandardMaterial({ roughness: 0.85, metalness: 0.15 });
  private readonly lines = new THREE.LineBasicMaterial({ transparent: true, opacity: 0.5, depthWrite: false });
  private readonly edge = new THREE.LineBasicMaterial();
  private grain: THREE.Texture | undefined;
  private readonly shapes: THREE.BufferGeometry[];

  constructor(outline: Outline, look: Look) {
    const body = new THREE.ExtrudeGeometry(new THREE.Shape(outline.map(([x, y]) => new THREE.Vector2(x, y))), { depth: 1.5, bevelEnabled: false });
    body.translate(0, 0, -1.52);
    this.face = new THREE.Mesh(body, this.surface);
    const xs = outline.map(([x]) => x), ys = outline.map(([, y]) => y);
    const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
    const at: number[] = [];
    // From the plate's own corner, so the lines fall alike on every plate.
    for (let x = x0; x <= x1; x += 10) at.push(x, y0, -0.01, x, y1, -0.01);
    for (let y = y0; y <= y1; y += 10) at.push(x0, y, -0.01, x1, y, -0.01);
    const grid = new THREE.BufferGeometry();
    grid.setAttribute("position", new THREE.Float32BufferAttribute(at, 3));
    const round = new THREE.BufferGeometry().setFromPoints([...outline, outline[0]!].map(([x, y]) => new THREE.Vector3(x, y, -0.005)));
    this.shapes = [body, grid, round];
    this.group.add(this.face, new THREE.LineSegments(grid, this.lines), new THREE.Line(round, this.edge));
    this.look(look);
  }

  /** Drawn as another plate, its edge in `rim` where one is given. */
  look({ color, textured }: Look, rim?: string): void {
    this.surface.color.set(color);
    if (textured) this.grain ??= speckle();
    this.surface.map = textured ? this.grain! : null;
    this.surface.needsUpdate = true;
    this.lines.color.set(color).multiplyScalar(0.8);
    this.edge.color.set(rim ?? color);
    if (!rim) this.edge.color.lerp(new THREE.Color("#ffffff"), 0.35);
  }

  dispose(): void {
    for (const made of [...this.shapes, this.surface, this.lines, this.edge, this.grain]) made?.dispose();
  }
}
