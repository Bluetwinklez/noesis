import { describe, expect, it } from 'vitest';
import { sortNotes } from '../../src/lib/notesSort';

const notes = [
  { title: 'çay', updated_at: 3 },
  { title: '', updated_at: 5 },
  { title: 'Zeytin', updated_at: 1 },
  { title: 'armut 10', updated_at: 2 },
  { title: 'armut 9', updated_at: 4 },
];
const titles = (l: { title: string }[]) => l.map((n) => n.title);

describe('sortNotes', () => {
  it('puts the last edited first', () => expect(titles(sortNotes(notes, '', 'recent', 'tr'))).toEqual(['', 'armut 9', 'çay', 'armut 10', 'Zeytin']));
  it('sorts titles in the reader’s language, numbers by value, untitled last', () =>
    expect(titles(sortNotes(notes, '', 'title', 'tr'))).toEqual(['armut 9', 'armut 10', 'çay', 'Zeytin', '']));
  it('filters by title, ignoring case', () => expect(titles(sortNotes(notes, 'ZEY', 'recent', 'tr'))).toEqual(['Zeytin']));
  it('does not change the list it was given', () => {
    const copy = [...notes];
    sortNotes(notes, '', 'title', 'en');
    expect(notes).toEqual(copy);
  });
});
