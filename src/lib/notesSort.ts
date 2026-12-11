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
