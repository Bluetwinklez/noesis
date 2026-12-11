import type { PageMeta } from '../core/types';
import type { NotesSort } from '../app/state';

/**
 * Notes whose title contains `query`, in the phone list's order: last edited first, or by title
 * in the reader's language (untitled notes last, ties by last edit).
 */
export function sortNotes<T extends Pick<PageMeta, 'title' | 'updated_at'>>(pages: readonly T[], query: string, sort: NotesSort, lang: string): T[] {
  const needle = query.trim().toLocaleLowerCase(lang);
  const hits = pages.filter((p) => (p.title || '').toLocaleLowerCase(lang).includes(needle));
  if (sort === 'title') {
    const collator = new Intl.Collator(lang, { sensitivity: 'base', numeric: true });
    return hits.sort((a, b) => {
      const ta = (a.title || '').trim();
      const tb = (b.title || '').trim();
      if (!ta !== !tb) return ta ? -1 : 1;
      return collator.compare(ta, tb) || b.updated_at - a.updated_at;
    });
  }
  return hits.sort((a, b) => b.updated_at - a.updated_at);
}

export type DayGroup = 'today' | 'yesterday' | 'week' | 'month' | 'older';

/** Which heading a note edited at `at` goes under, by calendar day in the device's time zone. */
export function dayGroup(at: number, now: number): DayGroup {
  const startOfDay = (ms: number) => {
    const d = new Date(ms);
    d.setHours(0, 0, 0, 0);
    return d.getTime();
  };
  const today = startOfDay(now);
  const day = startOfDay(at);
  if (day >= today) return 'today';
  const daysAgo = Math.round((today - day) / 86_400_000);
  if (daysAgo === 1) return 'yesterday';
  if (daysAgo < 7) return 'week';
  if (daysAgo < 30) return 'month';
  return 'older';
}

/** A heading in the phone's notes list: pinned notes first, then one per stretch of days. */
export type NoteGroup = 'pinned' | DayGroup;

/**
 * Splits a list already sorted by last edit into runs under one heading each, with pinned notes
 * gathered first under their own heading.
 */
export function groupByDay<T extends Pick<PageMeta, 'updated_at'> & Partial<Pick<PageMeta, 'is_pinned'>>>(pages: readonly T[], now: number): { group: NoteGroup; pages: T[] }[] {
  const out: { group: NoteGroup; pages: T[] }[] = [];
  const pinned = pages.filter((p) => p.is_pinned);
  if (pinned.length) out.push({ group: 'pinned', pages: pinned });
  for (const p of pages) {
    if (p.is_pinned) continue;
    const group = dayGroup(p.updated_at, now);
    const last = out[out.length - 1];
    if (last?.group === group) last.pages.push(p);
    else out.push({ group, pages: [p] });
  }
  return out;
}
