/**
 * A coarse picture of triangles, for what is asked of a part and not shown:
 * which piece is in front at a place, and how deep it is there.
 */

/** The cells whose middle the triangle `a`, `b`, `c` covers, each with how deep the triangle is there: its corners across and up in cells and by their depth, on a picture `w` by `h`. */
export function cellsOf(ax: number, ay: number, az: number, bx: number, by: number, bz: number, cx: number, cy: number, cz: number, w: number, h: number, put: (cell: number, depth: number) => void): void {
  const twice = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
  if (!twice) return;
  const [right, top] = [Math.min(w - 0.5, Math.max(ax, bx, cx)), Math.min(h - 0.5, Math.max(ay, by, cy))];
  const left = Math.max(0, Math.ceil(Math.min(ax, bx, cx) - 0.5));
  for (let y = Math.max(0, Math.ceil(Math.min(ay, by, cy) - 0.5)); y + 0.5 <= top; y++)
    for (let x = left; x + 0.5 <= right; x++) {
      const s = ((x + 0.5 - ax) * (cy - ay) - (y + 0.5 - ay) * (cx - ax)) / twice;
      const t = ((bx - ax) * (y + 0.5 - ay) - (by - ay) * (x + 0.5 - ax)) / twice;
      if (s >= 0 && t >= 0 && s + t <= 1) put(y * w + x, az + s * (bz - az) + t * (cz - az));
    }
}
