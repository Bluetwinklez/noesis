import { describe, expect, it } from 'vitest';
import { DAY_MS } from '../../src/core/spaced-repetition';
import { buildStudyQueue, MAX_NEW_PER_SESSION, type StudyFlashcardNote } from '../../src/core/study-queue';
import { NodeDriver } from '../../src/core/db/node-driver';
import { openStore } from '../../src/core/store';

const NOW = 1_800_000_000_000;

function makeNote(
  id: string,
  cards: { front: string; back: string }[],
  reviews?: Record<string, unknown>,
  opts: { notebookId?: string; notebookTitle?: string; title?: string } = {},
): StudyFlashcardNote {
  return {
    id,
    notebook_id: opts.notebookId ?? `nb-${id}`,
    notebook_title: opts.notebookTitle ?? `Notebook ${id}`,
    kind: 'flashcards',
    title: opts.title ?? `Set ${id}`,
    data: reviews ? { cards, reviews } : { cards },
  };
}

describe('buildStudyQueue', () => {
  it('returns an empty queue when there are no flashcard notes', () => {
    expect(buildStudyQueue([], NOW)).toEqual({
      cards: [],
      counts: { due: 0, new: 0, total: 0 },
      nextDueAt: null,
    });
  });

  it('orders overdue cards oldest-due first across sets, then new cards, and tracks earliest future due time', () => {
    const noteA = makeNote(
      'a',
      [
        { front: 'A0 future', back: 'back' },
        { front: 'A1 overdue recent', back: 'back' },
        { front: 'A2 new', back: 'back' },
      ],
      {
        '0': { due: NOW + 2 * DAY_MS, interval: 2, ease: 2.5, reps: 1, lapses: 0 },
        '1': { due: NOW - 1_000, interval: 1, ease: 2.5, reps: 1, lapses: 0 },
      },
      { notebookTitle: 'Biology', title: 'Cell flashcards' },
    );
    const noteB = makeNote(
      'b',
      [
        { front: 'B0 overdue oldest', back: 'back' },
        { front: 'B1 future sooner', back: 'back' },
        { front: 'B2 new', back: 'back' },
      ],
      {
        '0': { due: NOW - 50_000, interval: 1, ease: 2.5, reps: 1, lapses: 0 },
        '1': { due: NOW + DAY_MS, interval: 1, ease: 2.5, reps: 1, lapses: 0 },
      },
      { notebookTitle: 'Chemistry', title: 'Reactions' },
    );

    const q = buildStudyQueue([noteA, noteB], NOW);
    expect(q.cards.map((c) => c.card.front)).toEqual([
      'B0 overdue oldest',
      'A1 overdue recent',
      'A2 new',
      'B2 new',
    ]);
    expect(q.cards[0]).toMatchObject({
      noteId: 'b',
      notebookId: 'nb-b',
      notebookTitle: 'Chemistry',
      noteTitle: 'Reactions',
      cardIndex: 0,
      isNew: false,
    });
    expect(q.cards[2]).toMatchObject({
      noteId: 'a',
      notebookId: 'nb-a',
      notebookTitle: 'Biology',
      noteTitle: 'Cell flashcards',
      cardIndex: 2,
      isNew: true,
      review: undefined,
    });
    expect(q.counts).toEqual({ due: 4, new: 2, total: 6 });
    expect(q.nextDueAt).toBe(NOW + DAY_MS);
  });

  it('caps new cards per session at 20 without capping overdue cards', () => {
    const overdueCards = Array.from({ length: 3 }, (_, i) => ({ front: `Overdue ${i}`, back: 'b' }));
    const overdueReviews = Object.fromEntries(
      overdueCards.map((_, i) => [
        String(i),
        { due: NOW - (3 - i) * 1_000, interval: 1, ease: 2.5, reps: 1, lapses: 0 },
      ]),
    );
    const newCards = Array.from({ length: 25 }, (_, i) => ({ front: `New ${i}`, back: 'b' }));

    const q = buildStudyQueue([makeNote('o', overdueCards, overdueReviews), makeNote('n', newCards)], NOW);
    expect(MAX_NEW_PER_SESSION).toBe(20);
    expect(q.counts).toEqual({ due: 23, new: 20, total: 28 });
    expect(q.cards).toHaveLength(23);
    expect(q.cards.slice(0, 3).map((c) => c.card.front)).toEqual(['Overdue 0', 'Overdue 1', 'Overdue 2']);
    expect(q.cards[3].card.front).toBe('New 0');
    expect(q.cards[22].card.front).toBe('New 19');
  });

  it('ignores non-flashcard notes, missing cards and malformed review entries', () => {
    const notes: StudyFlashcardNote[] = [
      { id: 'sum', notebook_id: 'nb1', kind: 'summary', title: 'Summary', data: { cards: [{ front: 'x', back: 'y' }] } },
      { id: 'empty', notebook_id: 'nb1', kind: 'flashcards', title: 'Empty', data: {} },
      makeNote(
        'ok',
        [
          { front: 'Valid 0', back: 'A' },
          { front: 'Valid 1', back: 'B' },
        ],
        {
          '0': { due: 'bad', interval: 1, ease: 2.5, reps: 1, lapses: 0 },
          '1': { due: NOW + DAY_MS, interval: 1, ease: 2.5, reps: 1, lapses: 0 },
          '99': { due: NOW - 100, interval: 1, ease: 2.5, reps: 1, lapses: 0 },
        },
      ),
    ];

    const q = buildStudyQueue(notes, NOW);
    expect(q.cards.map((c) => c.card.front)).toEqual(['Valid 0']);
    expect(q.counts).toEqual({ due: 1, new: 1, total: 2 });
    expect(q.nextDueAt).toBe(NOW + DAY_MS);
  });
});

describe('NotebookRepo.flashcardNotes', () => {
  it('lists only flashcard notes belonging to the requested workspace with notebook titles', async () => {
    const store = await openStore(new NodeDriver());
    const ws1 = await store.workspaces.create('Workspace 1');
    const ws2 = await store.workspaces.create('Workspace 2');
    const nb1 = await store.notebooks.create(ws1.id, 'Biology');
    const nb2 = await store.notebooks.create(ws1.id, 'History');
    const nbOther = await store.notebooks.create(ws2.id, 'Other WS');

    const fc1 = await store.notebooks.addNote(nb1.id, 'flashcards', 'Cells', '', {
      cards: [{ front: 'Mitochondria', back: 'ATP' }],
    });
    await store.notebooks.addNote(nb1.id, 'summary', 'Summary note', 'Some text');
    const fc2 = await store.notebooks.addNote(nb2.id, 'flashcards', 'Dates', '', {
      cards: [{ front: '1453', back: 'Constantinople' }],
    });
    await store.notebooks.addNote(nbOther.id, 'flashcards', 'Foreign', '', {
      cards: [{ front: 'Should not leak', back: 'No' }],
    });

    const notes = await store.notebooks.flashcardNotes(ws1.id);
    expect(notes.map((n) => n.id).sort()).toEqual([fc1.id, fc2.id].sort());
    expect(notes.find((n) => n.id === fc1.id)?.notebook_title).toBe('Biology');
    expect(notes.find((n) => n.id === fc2.id)?.notebook_title).toBe('History');
    expect(notes.every((n) => n.kind === 'flashcards')).toBe(true);
  });
});
