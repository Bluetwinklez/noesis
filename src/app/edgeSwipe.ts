import { isEdgeSwipeBack, EDGE_WIDTH, type Point } from '../lib/edgeSwipe';

/**
 * iPhones have no back button: people swipe in from the left edge instead. Calls `back` for such a
 * swipe while `canGoBack()` says there is somewhere to go and nothing is open on top. Returns the
 * cleanup function.
 */
export function watchEdgeSwipe(back: () => void, canGoBack: () => boolean): () => void {
  let start: Point | null = null;
  const down = (e: TouchEvent) => {
    const t = e.touches[0];
    start = e.touches.length === 1 && t.clientX <= EDGE_WIDTH && canGoBack() ? { x: t.clientX, y: t.clientY } : null;
  };
  const up = (e: TouchEvent) => {
    const t = e.changedTouches[0];
    if (start && t && isEdgeSwipeBack(start, { x: t.clientX, y: t.clientY }) && canGoBack()) back();
    start = null;
  };
  const cancel = () => {
    start = null;
  };
  window.addEventListener('touchstart', down, { passive: true });
  window.addEventListener('touchend', up, { passive: true });
  window.addEventListener('touchcancel', cancel, { passive: true });
  return () => {
    window.removeEventListener('touchstart', down);
    window.removeEventListener('touchend', up);
    window.removeEventListener('touchcancel', cancel);
  };
}
