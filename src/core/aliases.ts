/** Page aliases: other names for a page, stored as a JSON array of strings in `pages.aliases`. */

const MAX_ALIASES = 20;
const MAX_LENGTH = 120;

/** Reads stored aliases; anything malformed becomes an empty list. */
export function parseAliases(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw) as unknown;
    return Array.isArray(v) ? cleanAliases(v.filter((x): x is string => typeof x === 'string')) : [];
  } catch {
    return [];
  }
}

/** Trims, drops empties, duplicates (case-insensitive) and the page's own title. */
export function cleanAliases(list: readonly string[], title = ''): string[] {
  const seen = new Set<string>([title.trim().toLocaleLowerCase()]);
  const out: string[] = [];
  for (const a of list) {
    const v = a.replace(/\s+/g, ' ').trim().slice(0, MAX_LENGTH);
    const k = v.toLocaleLowerCase();
    if (!v || seen.has(k)) continue;
    seen.add(k);
    out.push(v);
    if (out.length >= MAX_ALIASES) break;
  }
  return out;
}

/** Comma- or newline-separated text from the alias field. */
export function aliasesFromText(text: string, title = ''): string {
  return JSON.stringify(cleanAliases(text.split(/[,\n]/), title));
}

/** Title used in the search index: the title followed by its aliases. */
export function pageSearchTitle(title: string, aliases: string | null | undefined): string {
  const list = parseAliases(aliases);
  return list.length ? `${title} ${list.join(' ')}` : title;
}

/** Whether `query` (lower case) matches the title or one of the aliases; returns the matching name. */
export function matchName(title: string, aliases: string | null | undefined, query: string): string | null {
  const q = query.toLocaleLowerCase();
  if ((title || '').toLocaleLowerCase().includes(q)) return title;
  return parseAliases(aliases).find((a) => a.toLocaleLowerCase().includes(q)) ?? null;
}
