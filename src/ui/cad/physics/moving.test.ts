import * as THREE from "three";
import { afterEach, describe, expect, it, vi } from "vitest";
import { boardUnder } from "../../../cad/physics/surface";
import type { Vec3 } from "../../../cad/physics/types";
import type { State } from "../viewportState";
import { comeBack, follow, type Moving } from "./moving";

/** What stands on a board: a ring, a toy car, a speaker, a tower, a shelf. */
const STOOD: Record<string, Vec3> = { ring: [20, 20, 6], car: [106, 62, 45], speaker: [92, 84, 150], tower: [40, 40, 200], shelf: [420, 120, 300] };
const WAYS: Vec3[] = [[1, 0, 0], [0, -1, 0], [0.6, 0.8, 0]];
const boards = Object.entries(STOOD).flatMap(([name, [w, d, h]]) => WAYS.flatMap((dir) => [true, false].map((leans) => ({ name: `${name}, ${leans ? "tilted" : "shaken"} along ${dir}`, half: [w / 2, d / 2], board: boardUnder([10 - w / 2, -d / 2, 5, 10 + w / 2, d / 2, 5 + h], 5, dir, leans) }))));

describe("the board under what is tilted and shaken", () => {
  it.each(boards)("$name: has what stands on it over its battens, and does not tip up under it", ({ board, half }) => {
    const [high, low] = board.battens!.at;
    const middle = (10 - board.at[0]) * board.dir[0] - board.at[1] * board.dir[1];
    expect(middle).toBeGreaterThan(high);
    expect(middle).toBeLessThan(low);
    expect(low - high).toBeGreaterThan(board.battens!.wide + 4);
    // And all of it on the board.
    const reach = Math.abs(board.dir[0]) * half[0]! + Math.abs(board.dir[1]) * half[1]!;
    expect(board.half[0]).toBeGreaterThan(Math.abs(middle) + reach);
  });
});

describe("the view that goes along with what is sent off", () => {
  afterEach(() => void vi.restoreAllMocks());

  it.each([-90, -45, 30, 135])("keeps it in sight without a jerk, and goes back, from %s degrees round", (from) => {
    const camera = new THREE.PerspectiveCamera(38, 1.6, 1, 30_000);
    camera.up.set(0, 0, 1);
    const [round, target] = [(from * Math.PI) / 180, new THREE.Vector3(0, 0, 40)];
    camera.position.set(Math.cos(round) * 620, Math.sin(round) * 620, 330);
    camera.lookAt(target);
    const start = camera.position.clone();
    const moving: Moving = { board: null, coin: null, sent: null, follow: null };
    const state = { camera, controls: { target }, grid: new THREE.Object3D(), physics: { along: [], moving }, fitted: null } as unknown as State;
    let [now, step, was, fast] = [0, 0, start.clone(), new THREE.Vector3()];
    vi.spyOn(performance, "now").mockImplementation(() => now);
    // A car that rolls off across the floor, a 60th of a second at a time.
    for (let i = 0; i <= 300; i++) {
      now = (i * 1000) / 60;
      const car = new THREE.Vector3(60 + 900 * THREE.MathUtils.smoothstep(i / 60, 0, 3), 0, 25);
      moving.sent = { at: car.toArray(), from: [60, 0, 25] };
      follow(state, moving);
      camera.updateMatrixWorld();
      expect(Math.max(...car.clone().project(camera).toArray().slice(0, 2).map(Math.abs)), `the car at ${(i / 60).toFixed(2)} s`).toBeLessThan(0.97);
      const by = camera.position.clone().sub(was);
      step = Math.max(step, by.distanceTo(fast));
      [was, fast] = [camera.position.clone(), by];
    }
    expect(step).toBeLessThan(6);
    expect(target.x).toBeGreaterThan(850);
    comeBack(state);
    expect(camera.position.distanceTo(start)).toBeLessThan(1e-6);
  });
});
