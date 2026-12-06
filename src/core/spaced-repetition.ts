/**
 * Spaced repetition for flashcards: a small SM-2 variant. Pure functions, no storage.
 *
 * Each card keeps an interval (days), an ease factor and the time it is next due. A card that has
 * never been graded is "new" and always due. Grading "again" resets the interval and shows the card
 * again in the same session; the other grades push it out by a growing number of days.
 */
export type ReviewGrade = 'again' | 'hard' | 'good' | 'easy';

export interface CardReview {
  /** Epoch milliseconds when the card should be shown again. */
  due: number;
  /** Current interval in days (0 while the card is being relearned). */
  interval: number;
  ease: number;
  /** Successful reviews in a row. */
  reps: number;
  lapses: number;
}

export type ReviewMap = Record<string, CardReview>;

export const DAY_MS = 86_400_000;
export const MIN_EASE = 1.3;
export const START_EASE = 2.5;
export const MAX_INTERVAL_DAYS = 365;
/** "Again" brings the card back after this long, so it returns within the same sitting. */
export const RELEARN_MS = 60_000;

const clampEase = (e: number) => Math.max(MIN_EASE, Math.min(3, Math.round(e * 100) / 100));
const clampDays = (d: number) => Math.max(1, Math.min(MAX_INTERVAL_DAYS, Math.round(d)));

/** Returns the card's next state after it was graded at `now`. */
export function reviewCard(prev: CardReview | undefined, grade: ReviewGrade, now: number): CardReview {
  const cur = prev ?? { due: now, interval: 0, ease: START_EASE, reps: 0, lapses: 0 };
  if (grade === 'again') {
    return { due: now + RELEARN_MS, interval: 0, ease: clampEase(cur.ease - 0.2), reps: 0, lapses: cur.lapses + (prev ? 1 : 0) };
  }
  const first = cur.reps === 0 || cur.interval === 0;
  let interval: number;
  let ease = cur.ease;
  if (grade === 'hard') {
    interval = first ? 1 : cur.interval * 1.2;
    ease -= 0.15;
  } else if (grade === 'good') {
    interval = first ? 1 : cur.reps === 1 ? 3 : cur.interval * cur.ease;
  } else {
    interval = first ? 4 : cur.interval * cur.ease * 1.3;
    ease += 0.15;
  }
  // A reviewed card always moves at least one day past its previous interval.
  const days = clampDays(first ? interval : Math.max(interval, cur.interval + 1));
  return { due: now + days * DAY_MS, interval: days, ease: clampEase(ease), reps: cur.reps + 1, lapses: cur.lapses };
}

/** Keeps only well-formed entries for cards that still exist. */
export function normalizeReviews(raw: unknown, cardCount: number): ReviewMap {
  const out: ReviewMap = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const i = Number(key);
    if (!Number.isInteger(i) || i < 0 || i >= cardCount || !value || typeof value !== 'object') continue;
    const v = value as Record<string, unknown>;
    const nums = [v.due, v.interval, v.ease, v.reps, v.lapses];
    if (!nums.every((n) => typeof n === 'number' && Number.isFinite(n) && n >= 0)) continue;
    out[String(i)] = {
      due: v.due as number,
      interval: Math.min(MAX_INTERVAL_DAYS, v.interval as number),
      ease: clampEase(v.ease as number),
      reps: Math.floor(v.reps as number),
      lapses: Math.floor(v.lapses as number),
    };
  }
  return out;
}

/** Card indexes to study now: overdue cards first (oldest due first), then cards never studied. */
export function dueCards(cardCount: number, reviews: ReviewMap, now: number): number[] {
  const seen: number[] = [];
  const fresh: number[] = [];
  for (let i = 0; i < cardCount; i++) {
    const r = reviews[String(i)];
    if (!r) fresh.push(i);
    else if (r.due <= now) seen.push(i);
  }
  seen.sort((a, b) => reviews[String(a)].due - reviews[String(b)].due || a - b);
  return [...seen, ...fresh];
}

/** The earliest future due time, or null when nothing is scheduled. */
export function nextDueAt(cardCount: number, reviews: ReviewMap, now: number): number | null {
  let next: number | null = null;
  for (let i = 0; i < cardCount; i++) {
    const r = reviews[String(i)];
    if (r && r.due > now && (next === null || r.due < next)) next = r.due;
  }
  return next;
}

/** Whole days from `now` until `due`, at least 1; used for the labels on the grade buttons. */
export function daysUntil(due: number, now: number): number {
  return Math.max(1, Math.round((due - now) / DAY_MS));
}
