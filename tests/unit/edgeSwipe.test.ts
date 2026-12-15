import { describe, expect, it } from 'vitest';
import { isEdgeSwipeBack } from '../../src/lib/edgeSwipe';

describe('isEdgeSwipeBack', () => {
  it('goes back for a swipe in from the left edge', () => expect(isEdgeSwipeBack({ x: 5, y: 300 }, { x: 140, y: 310 })).toBe(true));
  it('ignores a swipe that starts away from the edge', () => expect(isEdgeSwipeBack({ x: 60, y: 300 }, { x: 200, y: 300 })).toBe(false));
  it('ignores a short swipe', () => expect(isEdgeSwipeBack({ x: 5, y: 300 }, { x: 60, y: 300 })).toBe(false));
  it('ignores a mostly vertical move (a scroll)', () => expect(isEdgeSwipeBack({ x: 5, y: 300 }, { x: 100, y: 400 })).toBe(false));
  it('ignores a swipe to the left', () => expect(isEdgeSwipeBack({ x: 20, y: 300 }, { x: -80, y: 300 })).toBe(false));
});
