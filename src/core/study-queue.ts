import { dueCards, nextDueAt, normalizeReviews, type CardReview } from './spaced-repetition';
import type { NotebookNoteKind } from './types';

export const MAX_NEW_PER_SESSION = 20;

export interface StudyCard {
  front: string;
  back: string;
}

export interface StudyFlashcardNote {
  id: string;
  notebook_id: string;
  notebook_title?: string;
  kind?: NotebookNoteKind;
  title: string;
  data: Record<string, unknown>;
}

export interface StudyQueueItem {
  noteId: string;
  notebookId: string;
  notebookTitle: string;
  noteTitle: string;
  cardIndex: number;
  card: StudyCard;
  review: CardReview | undefined;
  isNew: boolean;
}

export interface StudyQueue {
  cards: StudyQueueItem[];
  counts: {
    due: number;
    new: number;
    total: number;
  };
  nextDueAt: number | null;
}

function isStudyCard(value: unknown): value is StudyCard {
  return (
    !!value &&
    typeof value === 'object' &&
    typeof (value as StudyCard).front === 'string' &&
    typeof (value as StudyCard).back === 'string'
  );
}

/**
 * Builds a workspace-wide study queue across all flashcard notes.
 * Overdue cards come first (oldest due time first), followed by never-reviewed cards
 * capped at `maxNew` (default 20) per session.
 */
export function buildStudyQueue(
  notes: readonly StudyFlashcardNote[],
  now: number,
  maxNew = MAX_NEW_PER_SESSION,
): StudyQueue {
  const overdue: (StudyQueueItem & { review: CardReview })[] = [];
  const fresh: StudyQueueItem[] = [];
  let total = 0;
  let earliestNext: number | null = null;

  for (const note of notes) {
    if (note.kind !== undefined && note.kind !== 'flashcards') continue;
    const rawCards = Array.isArray(note.data?.cards) ? note.data.cards : [];
    if (rawCards.length === 0) continue;

    const reviews = normalizeReviews(note.data?.reviews, rawCards.length);
    const dueIndexes = dueCards(rawCards.length, reviews, now);
    const noteNext = nextDueAt(rawCards.length, reviews, now);
    if (noteNext !== null && (earliestNext === null || noteNext < earliestNext)) {
      earliestNext = noteNext;
    }

    for (const c of rawCards) {
      if (isStudyCard(c)) total++;
    }

    const notebookTitle = note.notebook_title ?? '';
    for (const cardIndex of dueIndexes) {
      const card = rawCards[cardIndex];
      if (!isStudyCard(card)) continue;
      const review = reviews[String(cardIndex)];
      if (review) {
        overdue.push({
          noteId: note.id,
          notebookId: note.notebook_id,
          notebookTitle,
          noteTitle: note.title,
          cardIndex,
          card,
          review,
          isNew: false,
        });
      } else {
        fresh.push({
          noteId: note.id,
          notebookId: note.notebook_id,
          notebookTitle,
          noteTitle: note.title,
          cardIndex,
          card,
          review: undefined,
          isNew: true,
        });
      }
    }
  }

  overdue.sort(
    (a, b) =>
      a.review.due - b.review.due ||
      a.noteId.localeCompare(b.noteId) ||
      a.cardIndex - b.cardIndex,
  );

  const cappedNew = fresh.slice(0, Math.max(0, maxNew));
  const cards: StudyQueueItem[] = [...overdue, ...cappedNew];

  return {
    cards,
    counts: {
      due: cards.length,
      new: cappedNew.length,
      total,
    },
    nextDueAt: earliestNext,
  };
}
