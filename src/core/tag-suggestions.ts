/**
 * Local, offline tag suggestions for a page.
 *
 * Only tags that already exist in the workspace are suggested, ranked by how similar the page is to
 * the pages that already carry each tag (the local hashing embedding from `search/vectors.ts`), with
 * a bonus when the tag's own name appears in the page. Nothing leaves the device and no AI provider
 * is needed. A suggestion is only a suggestion: the tag is added when the user picks it.
 */
import { cosine, localHashEmbed, tokenizeWords } from '../search/vectors';

export interface TaggedPageText {
  tagId: string;
  /** Title and text of one page that carries the tag. */
  text: string;
}

export interface TagCandidate {
  id: string;
  name: string;
  color: string;
}

export interface TagSuggestion extends TagCandidate {
  /** 0..1; higher is a better match. */
  score: number;
  /** Why it was suggested: similar tagged pages, the tag name appearing in the page, or both. */
  reason: 'similar' | 'mentioned' | 'both';
}

/** Longest text embedded per page; enough to characterise a note and keeps ranking fast. */
export const TAG_TEXT_LIMIT = 5000;
/** Similarity below this is treated as noise for the hashing embedding. */
export const TAG_MIN_SIMILARITY = 0.22;
const MENTION_BONUS = 0.25;

function mentions(pageWords: Set<string>, tagName: string): boolean {
  const words = tokenizeWords(tagName.replace(/[-_/]+/g, ' '));
  return words.length > 0 && words.every((w) => pageWords.has(w));
}

/**
 * Ranks the workspace's existing tags for one page.
 *
 * @param pageText   title and text of the page being tagged
 * @param tags       every tag of the workspace
 * @param tagged     texts of pages that carry those tags (the page itself excluded)
 * @param exclude    ids of tags the page already has
 */
export function suggestTags(
  pageText: string,
  tags: TagCandidate[],
  tagged: TaggedPageText[],
  exclude: Iterable<string> = [],
  limit = 5,
): TagSuggestion[] {
  const text = pageText.slice(0, TAG_TEXT_LIMIT);
  const pageWords = new Set(tokenizeWords(text));
  if (pageWords.size === 0) return [];
  const me = localHashEmbed(text);
  const skip = new Set(exclude);

  // Best and mean similarity per tag: one very close page counts, but a tag used on many unrelated
  // pages should not win on a single lucky match alone.
  const stats = new Map<string, { best: number; sum: number; n: number }>();
  for (const row of tagged) {
    if (skip.has(row.tagId)) continue;
    const sim = cosine(me, localHashEmbed(row.text.slice(0, TAG_TEXT_LIMIT)));
    const s = stats.get(row.tagId) ?? { best: 0, sum: 0, n: 0 };
    s.best = Math.max(s.best, sim);
    s.sum += sim;
    s.n += 1;
    stats.set(row.tagId, s);
  }

  const out: TagSuggestion[] = [];
  for (const tag of tags) {
    if (skip.has(tag.id)) continue;
    const s = stats.get(tag.id);
    const similarity = s ? 0.7 * s.best + 0.3 * (s.sum / s.n) : 0;
    const similar = similarity >= TAG_MIN_SIMILARITY;
    const mentioned = mentions(pageWords, tag.name);
    if (!similar && !mentioned) continue;
    const score = Math.min(1, (similar ? similarity : 0) + (mentioned ? MENTION_BONUS : 0));
    out.push({ ...tag, score, reason: similar && mentioned ? 'both' : similar ? 'similar' : 'mentioned' });
  }
  return out.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name)).slice(0, Math.max(0, limit));
}
