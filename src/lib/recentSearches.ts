import { hasPrivateMarkers } from '../core/privacy';

/** How many searches the search screen remembers on this device. */
export const MAX_RECENT = 6;
const KEY = 'noesis.recentSearches';

/**
 * The list after searching for `query` and opening a result: newest first, each search once
 * (ignoring case), and never a search that holds a `<private>` section.
 */
export function addRecent(list: string[], query: string, max = MAX_RECENT): string[] {
  const q = query.replace(/\s+/g, ' ').trim();
  if (!q || hasPrivateMarkers(q)) return list;
  return [q, ...list.filter((s) => s.toLocaleLowerCase() !== q.toLocaleLowerCase())].slice(0, max);
}

/** The searches kept on this device; an unreadable or missing list is an empty one. */
export function loadRecent(): string[] {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(KEY) ?? '[]');
    return Array.isArray(raw) ? raw.filter((s): s is string => typeof s === 'string').slice(0, MAX_RECENT) : [];
  } catch {
    return [];
  }
}

export function saveRecent(list: string[]): void {
  try {
    if (list.length) localStorage.setItem(KEY, JSON.stringify(list));
    else localStorage.removeItem(KEY);
  } catch {
    // Storage can be full or blocked; the list is a convenience.
  }
}
