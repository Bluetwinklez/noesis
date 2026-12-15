import { describe, expect, it } from 'vitest';
import { dayGroup, groupByDay, sortNotes } from '../../src/lib/notesSort';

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

describe('dayGroup and groupByDay', () => {
  const now = new Date(2026, 11, 11, 15, 0).getTime();
  const at = (daysAgo: number, hour = 10) => new Date(2026, 11, 11 - daysAgo, hour, 0).getTime();
  it('names the day of an edit', () => {
    expect(dayGroup(at(0, 0), now)).toBe('today');
    expect(dayGroup(at(1, 23), now)).toBe('yesterday');
    expect(dayGroup(at(6), now)).toBe('week');
    expect(dayGroup(at(7), now)).toBe('month');
    expect(dayGroup(at(40), now)).toBe('older');
  });
  it('groups a recent-first list under one heading per run', () => {
    const groups = groupByDay([{ updated_at: at(0) }, { updated_at: at(0, 9) }, { updated_at: at(1) }, { updated_at: at(90) }], now);
    expect(groups.map((g) => [g.group, g.pages.length])).toEqual([
      ['today', 2],
      ['yesterday', 1],
      ['older', 1],
    ]);
  });
  it('gathers pinned notes first, whenever they were edited', () => {
    const groups = groupByDay([{ updated_at: at(0) }, { updated_at: at(3), is_pinned: 1 }, { updated_at: at(4) }, { updated_at: at(60), is_pinned: 1 }], now);
    expect(groups.map((g) => [g.group, g.pages.map((p) => p.updated_at)])).toEqual([
      ['pinned', [at(3), at(60)]],
      ['today', [at(0)]],
      ['week', [at(4)]],
    ]);
  });
});
