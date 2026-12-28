import { describe, expect, it, vi } from "vitest";
import { onlyClicks } from "./clicks";
import { CLICK_SLOP_PX } from "./viewportState";

describe("a click on the stage", () => {
  const onStage = () => {
    const onPick = vi.fn();
    const pressed = { x: 400, y: 300 };
    const click = onlyClicks(() => pressed, (e: { clientX: number; clientY: number }) => onPick("face", e.clientX));
    return { onPick, pressed, click };
  };

  it("picks no face at the end of a drag that turned the view, wherever it ends", () => {
    const { onPick, click } = onStage();
    for (const [dx, dy] of [[120, 0], [0, -80], [CLICK_SLOP_PX, 0], [-60, 45]] as const) click({ clientX: 400 + dx, clientY: 300 + dy });
    expect(onPick).not.toHaveBeenCalled();
  });

  it("picks one where it was pressed, a shaky hand's few pixels aside, by the press before it", () => {
    const { onPick, pressed, click } = onStage();
    click({ clientX: 400, clientY: 300 });
    click({ clientX: 402, clientY: 301 });
    expect(onPick).toHaveBeenCalledTimes(2);
    Object.assign(pressed, { x: 700, y: 100 });
    click({ clientX: 400, clientY: 300 });
    expect(onPick).toHaveBeenCalledTimes(2);
  });
});
