/** A row dragged left this far, in CSS pixels, goes to the trash when the finger lifts. */
export const TRASH_DISTANCE = 96;
/** Travel under this, in either direction, has not decided anything yet. */
const DECIDE_AFTER = 10;

export type SwipeIntent = 'undecided' | 'swipe' | 'scroll';

/**
 * Whether a finger that has moved by `dx`, `dy` from where it touched a row is swiping the row
 * left, scrolling the list, or has not moved far enough to tell. Only a mostly sideways move to the
 * left counts, so a scroll that drifts a little never drags a row.
 */
export function swipeIntent(dx: number, dy: number): SwipeIntent {
  const ax = Math.abs(dx);
  const ay = Math.abs(dy);
  if (ax < DECIDE_AFTER && ay < DECIDE_AFTER) return 'undecided';
  return dx < 0 && ax > ay * 2 ? 'swipe' : 'scroll';
}

/** How far the row sits to the left while dragged: never right of its place, and slowing past the trash point. */
export function swipeOffset(dx: number): number {
  if (dx >= 0) return 0;
  const pull = -dx;
  return -(pull <= TRASH_DISTANCE ? pull : TRASH_DISTANCE + (pull - TRASH_DISTANCE) / 3);
}
