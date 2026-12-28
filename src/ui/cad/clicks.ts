import { CLICK_SLOP_PX } from "./viewportState";

/** Where the pointer is on the page, as an event tells it. */
interface Spot {
  clientX: number;
  clientY: number;
}

/** Whether `e` came up where it was pressed: one that ends a turn of the view did not. */
export const isStill = (pressed: { x: number; y: number }, e: Spot): boolean => Math.hypot(e.clientX - pressed.x, e.clientY - pressed.y) < CLICK_SLOP_PX;

/** `click` for the clicks alone. A browser sends one at the end of every drag too, and that picks, measures and marks nothing. */
export const onlyClicks =
  <E extends Spot>(pressed: () => { x: number; y: number }, click: (e: E) => void) =>
  (e: E): void => {
    if (isStill(pressed(), e)) click(e);
  };
