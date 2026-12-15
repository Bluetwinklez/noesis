/** A swipe that starts this close to the left edge of the screen, in CSS pixels, can mean "back". */
export const EDGE_WIDTH = 24;
/** How far right the finger has to travel before letting go goes back. */
export const SWIPE_DISTANCE = 80;
/** More vertical travel than this is a scroll, not a swipe. */
const MAX_DRIFT = 40;

export interface Point {
  x: number;
  y: number;
}

/** Whether a touch that went from `start` to `end` is the iOS-style swipe back from the left edge. */
export function isEdgeSwipeBack(start: Point, end: Point): boolean {
  const dx = end.x - start.x;
  const dy = Math.abs(end.y - start.y);
  return start.x <= EDGE_WIDTH && dx >= SWIPE_DISTANCE && dy <= MAX_DRIFT && dx > dy * 2;
}
