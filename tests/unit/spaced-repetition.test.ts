import { describe, expect, it } from 'vitest';
import { DAY_MS, MAX_INTERVAL_DAYS, MIN_EASE, RELEARN_MS, daysUntil, dueCards, nextDueAt, normalizeReviews, reviewCard, type CardReview } from '../../src/core/spaced-repetition';

const NOW = 1_800_000_000_000;

describe('spaced repetition', () => {
  it('schedules a new card by grade', () => {
    expect(reviewCard(undefined, 'again', NOW)).toMatchObject({ due: NOW + RELEARN_MS, interval: 0, reps: 0, lapses: 0 });
    expect(reviewCard(undefined, 'hard', NOW)).toMatchObject({ due: NOW + DAY_MS, interval: 1, reps: 1 });
    expect(reviewCard(undefined, 'good', NOW)).toMatchObject({ due: NOW + DAY_MS, interval: 1, reps: 1, ease: 2.5 });
    expect(reviewCard(undefined, 'easy', NOW)).toMatchObject({ due: NOW + 4 * DAY_MS, interval: 4, reps: 1, ease: 2.65 });
  });

  it('grows the interval on repeated good answers', () => {
    let r: CardReview | undefined;
    const intervals: number[] = [];
    for (let i = 0; i < 5; i++) {
      r = reviewCard(r, 'good', NOW);
      intervals.push(r.interval);
    }
    expect(intervals).toEqual([1, 3, 8, 20, 50]);
  });

  it('orders the grades: hard < good < easy for the same card', () => {
    const base: CardReview = { due: NOW, interval: 10, ease: 2.5, reps: 3, lapses: 0 };
    const hard = reviewCard(base, 'hard', NOW).interval;
    const good = reviewCard(base, 'good', NOW).interval;
    const easy = reviewCard(base, 'easy', NOW).interval;
    expect(hard).toBeGreaterThan(base.interval);
    expect(good).toBeGreaterThan(hard);
    expect(easy).toBeGreaterThan(good);
  });

  it('resets on a lapse, lowers the ease and never drops below the floor', () => {
    let r: CardReview = { due: NOW, interval: 30, ease: 1.4, reps: 6, lapses: 1 };
    r = reviewCard(r, 'again', NOW);
    expect(r).toMatchObject({ interval: 0, reps: 0, lapses: 2, ease: MIN_EASE, due: NOW + RELEARN_MS });
    r = reviewCard(r, 'again', NOW);
    expect(r.ease).toBe(MIN_EASE);
    expect(reviewCard(r, 'good', NOW).interval).toBe(1);
  });

  it('caps the interval', () => {
    const r = reviewCard({ due: NOW, interval: 300, ease: 3, reps: 9, lapses: 0 }, 'easy', NOW);
    expect(r.interval).toBe(MAX_INTERVAL_DAYS);
  });

  it('lists overdue cards first, then new ones, and skips cards due later', () => {
    const reviews = {
      '0': { due: NOW + DAY_MS, interval: 1, ease: 2.5, reps: 1, lapses: 0 },
      '2': { due: NOW - 5, interval: 1, ease: 2.5, reps: 1, lapses: 0 },
      '3': { due: NOW - 50, interval: 1, ease: 2.5, reps: 1, lapses: 0 },
    };
    expect(dueCards(5, reviews, NOW)).toEqual([3, 2, 1, 4]);
    expect(nextDueAt(5, reviews, NOW)).toBe(NOW + DAY_MS);
    expect(nextDueAt(5, {}, NOW)).toBeNull();
  });

  it('drops malformed or out-of-range stored reviews', () => {
    const ok = { due: NOW, interval: 2, ease: 2.5, reps: 1, lapses: 0 };
    expect(normalizeReviews(null, 3)).toEqual({});
    expect(normalizeReviews([ok], 3)).toEqual({});
    expect(normalizeReviews({ '0': ok, '7': ok, x: ok, '1': { ...ok, due: 'soon' }, '2': { ...ok, ease: 99, interval: 9999 } }, 3)).toEqual({
      '0': ok,
      '2': { ...ok, ease: 3, interval: MAX_INTERVAL_DAYS },
    });
  });

  it('labels a wait in whole days, never less than one', () => {
    expect(daysUntil(NOW + RELEARN_MS, NOW)).toBe(1);
    expect(daysUntil(NOW + 4 * DAY_MS, NOW)).toBe(4);
  });
});
