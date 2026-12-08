/**
 * Local, offline "unlinked mentions" link suggestions for a page.
 *
 * Scans the page text for whole-word, case-insensitive (Turkish-aware alongside default casing)
 * occurrences of other workspace page titles that are not linked yet. Nothing leaves the device
 * and no AI provider is needed.
 */

export interface LinkCandidate {
  id: string;
  title: string;
}

export interface LinkSuggestion extends LinkCandidate {
  /** Number of whole-word occurrences found in the page text. */
  count: number;
}

/** Titles shorter than this are ignored to avoid noisy matches on short words. */
export const MIN_LINK_TITLE_LENGTH = 3;

const IGNORED_TITLES = new Set(['untitled', 'adsız']);

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function lowerWithMap(text: string, mode: 'tr' | 'default'): { lowered: string; map: number[] } {
  // Map Turkish dotted capital I (İ, U+0130) to single-unit 'i' in default mode so length stays 1:1.
  const lowered = mode === 'tr' ? text.toLocaleLowerCase('tr') : text.replace(/\u0130/g, 'i').toLowerCase();
  if (lowered.length === text.length) return { lowered, map: [] };
  let out = '';
  const map: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const lc = mode === 'tr' ? ch.toLocaleLowerCase('tr') : ch === '\u0130' ? 'i' : ch.toLowerCase();
    for (let j = 0; j < lc.length; j++) map.push(i);
    out += lc;
  }
  map.push(text.length);
  return { lowered: out, map };
}

function matchInLowered(
  loweredText: string,
  map: number[],
  loweredTitle: string,
): { from: number; to: number }[] {
  if (!loweredTitle || !loweredText.includes(loweredTitle)) return [];
  const re = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(loweredTitle)}(?![\\p{L}\\p{N}\\p{M}])`, 'gu');
  const ranges: { from: number; to: number }[] = [];
  for (let m = re.exec(loweredText); m !== null; m = re.exec(loweredText)) {
    const start = m.index;
    const end = start + m[0].length;
    ranges.push({
      from: map.length ? map[start] : start,
      to: map.length ? map[end] : end,
    });
  }
  return ranges;
}

function mergeRanges(
  a: { from: number; to: number }[],
  b: { from: number; to: number }[],
): { from: number; to: number }[] {
  if (!b.length) return a;
  if (!a.length) return b;
  const seen = new Set<number>();
  const out: { from: number; to: number }[] = [];
  for (const r of a) {
    if (!seen.has(r.from)) {
      seen.add(r.from);
      out.push(r);
    }
  }
  for (const r of b) {
    if (!seen.has(r.from)) {
      seen.add(r.from);
      out.push(r);
    }
  }
  return out.sort((x, y) => x.from - y.from);
}

function isIgnoredTitle(trimmed: string): boolean {
  if (trimmed.length < MIN_LINK_TITLE_LENGTH) return true;
  const tr = trimmed.toLocaleLowerCase('tr');
  const def = trimmed.toLowerCase();
  return IGNORED_TITLES.has(tr) || IGNORED_TITLES.has(def);
}

/**
 * Finds all whole-word, case-insensitive (Turkish + default) character ranges of `title` in `text`.
 * Ranges are UTF-16 offsets into the original `text`, sorted by start index.
 */
export function findMentionRanges(text: string, title: string): { from: number; to: number }[] {
  const trimmed = title.trim();
  if (!text || isIgnoredTitle(trimmed)) return [];
  const textTr = lowerWithMap(text, 'tr');
  const textDef = lowerWithMap(text, 'default');
  const titleTr = trimmed.toLocaleLowerCase('tr');
  const titleDef = trimmed.replace(/\u0130/g, 'i').toLowerCase();
  const rangesTr = matchInLowered(textTr.lowered, textTr.map, titleTr);
  const rangesDef =
    titleDef === titleTr && textDef.lowered === textTr.lowered
      ? []
      : matchInLowered(textDef.lowered, textDef.map, titleDef);
  return mergeRanges(rangesTr, rangesDef);
}

/**
 * Finds other workspace pages whose title appears in `pageText` as a whole word but is not yet linked.
 *
 * @param pageText   plain text of the open page
 * @param linkedIds  ids to ignore (the page itself and already-linked target pages)
 * @param candidates candidate pages from the same workspace
 * @param limit      maximum suggestions to return (default 8)
 */
export function suggestLinks(
  pageText: string,
  linkedIds: Iterable<string>,
  candidates: LinkCandidate[],
  limit = 8,
): LinkSuggestion[] {
  if (!pageText.trim() || limit <= 0 || !candidates.length) return [];

  const skip = new Set(linkedIds);
  const textTr = lowerWithMap(pageText, 'tr');
  const textDef = lowerWithMap(pageText, 'default');
  const sameText = textDef.lowered === textTr.lowered;

  const out: LinkSuggestion[] = [];
  for (const candidate of candidates) {
    if (skip.has(candidate.id)) continue;
    skip.add(candidate.id);
    const trimmed = candidate.title.trim();
    if (isIgnoredTitle(trimmed)) continue;

    const titleTr = trimmed.toLocaleLowerCase('tr');
    const titleDef = trimmed.replace(/\u0130/g, 'i').toLowerCase();
    const rangesTr = matchInLowered(textTr.lowered, textTr.map, titleTr);
    const rangesDef =
      sameText && titleDef === titleTr ? [] : matchInLowered(textDef.lowered, textDef.map, titleDef);
    const merged = mergeRanges(rangesTr, rangesDef);
    if (!merged.length) continue;

    out.push({ id: candidate.id, title: candidate.title, count: merged.length });
  }

  return out
    .sort(
      (a, b) =>
        b.title.trim().length - a.title.trim().length ||
        b.count - a.count ||
        a.title.localeCompare(b.title),
    )
    .slice(0, limit);
}
