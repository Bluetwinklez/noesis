import type { Route } from '../app/state';

/**
 * Which remembered scroll position a phone screen uses: one per note, one per other screen, and one
 * for the notes list whichever route shows it. Null when the screen should be left alone, as when a
 * link opens a note at a given block and the editor scrolls there itself.
 */
export function scrollKey(route: Route): string | null {
  if (route.name === 'page') return route.blockId || route.blockPos != null ? null : `page:${route.id}`;
  if (route.name === 'home' || route.name === 'notes' || route.name === 'workspace') return 'list';
  return route.name;
}

/** How many frames to wait for a screen's content to grow tall enough to scroll back to where it was. */
export const RESTORE_FRAMES = 30;

/**
 * Scrolls `el` to `top` once its content is tall enough, trying for a few frames while the screen
 * loads. Stops early if the person starts scrolling; returns a function that stops it too.
 */
export function restoreScroll(el: HTMLElement, top: number, frames = RESTORE_FRAMES): () => void {
  el.scrollTop = top;
  if (top <= 0 || el.scrollTop >= top - 1) return () => undefined;
  let left = frames;
  let id = 0;
  const stop = () => {
    cancelAnimationFrame(id);
    el.removeEventListener('touchstart', stop);
    el.removeEventListener('wheel', stop);
  };
  const step = () => {
    el.scrollTop = top;
    left -= 1;
    if (el.scrollTop >= top - 1 || left <= 0) stop();
    else id = requestAnimationFrame(step);
  };
  el.addEventListener('touchstart', stop, { passive: true });
  el.addEventListener('wheel', stop, { passive: true });
  id = requestAnimationFrame(step);
  return stop;
}
