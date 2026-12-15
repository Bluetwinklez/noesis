import { describe, expect, it } from 'vitest';
import { TRASH_DISTANCE, swipeIntent, swipeOffset } from '../../src/lib/rowSwipe';

describe('swiping a phone note row', () => {
  it('waits until the finger has moved far enough to tell', () => {
    expect(swipeIntent(0, 0)).toBe('undecided');
    expect(swipeIntent(-9, 5)).toBe('undecided');
  });

  it('treats a mostly sideways move to the left as a swipe', () => {
    expect(swipeIntent(-30, 4)).toBe('swipe');
    expect(swipeIntent(-30, 14)).toBe('swipe');
  });

  it('leaves scrolls, diagonal moves and moves to the right to the list', () => {
    expect(swipeIntent(-4, 30)).toBe('scroll');
    expect(swipeIntent(-30, 20)).toBe('scroll');
    expect(swipeIntent(30, 2)).toBe('scroll');
  });

  it('follows the finger up to the trash point, then slows', () => {
    expect(swipeOffset(20)).toBe(0);
    expect(swipeOffset(-40)).toBe(-40);
    expect(swipeOffset(-TRASH_DISTANCE)).toBe(-TRASH_DISTANCE);
    expect(swipeOffset(-(TRASH_DISTANCE + 30))).toBe(-(TRASH_DISTANCE + 10));
  });
});
