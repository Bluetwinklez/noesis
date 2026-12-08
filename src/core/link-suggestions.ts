import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { PAGE_LINK_PREFIX } from './doc';

export interface LinkCandidate {
  id: string;
  title: string;
}

export interface LinkSuggestion extends LinkCandidate {
  count: number;
}

interface Range {
  from: number;
  to: number;
}

interface LinkTextRange {
  text: string;
  from: number;
  wordBefore: boolean;
  wordAfter: boolean;
}

export const LINK_TEXT_LIMIT = 200_000;
const MARKER_LOOKAHEAD = '</private>'.length;
const IGNORED_TITLES = new Set(['untitled', 'ads\u0131z']);
const WORD_START = /^[\p{L}\p{N}\p{M}]/u;
const WORD_END = /[\p{L}\p{N}\p{M}]$/u;

function publicText(
  text: string,
  from: number,
  blocked: Range[],
  privacy: { depth: number },
): LinkTextRange[] {
  // Scan the original text, including excluded marks, so an opening or closing
  // marker split across formatting is still recognized.
  let privateFrom = 0;
  for (const marker of text.matchAll(/<\/?private>/gi)) {
    if (marker[0][1] !== '/') {
      if (privacy.depth++ === 0) privateFrom = marker.index;
    } else {
      const start = privacy.depth === 0 ? marker.index : privateFrom;
      privacy.depth = Math.max(0, privacy.depth - 1);
      if (privacy.depth === 0) blocked.push({ from: start, to: marker.index + marker[0].length });
    }
  }
  if (privacy.depth) blocked.push({ from: privateFrom, to: text.length });

  const ranges: LinkTextRange[] = [];
  const addRange = (start: number, end: number) => {
    if (start >= end) return;
    ranges.push({
      text: text.slice(start, end),
      from: from + start,
      wordBefore: WORD_END.test(text.slice(Math.max(0, start - 2), start)),
      wordAfter: WORD_START.test(text.slice(end, end + 2)),
    });
  };

  let start = 0;
  for (const range of blocked.sort((a, b) => a.from - b.from)) {
    addRange(start, range.from);
    start = Math.max(start, range.to);
  }
  addRange(start, text.length);
  return ranges;
}

/** Contiguous eligible text and its original ProseMirror positions. */
export function eligibleLinkText(doc: ProseMirrorNode): LinkTextRange[] {
  const scanTo = Math.min(doc.content.size, LINK_TEXT_LIMIT + MARKER_LOOKAHEAD);
  const mentionType = doc.type.schema.nodes.pageMention;
  const ranges: LinkTextRange[] = [];
  const privacy = { depth: 0 };
  doc.nodesBetween(0, scanTo, (block, pos) => {
    if (!block.inlineContent) return !block.type.spec.code;

    const canLink = mentionType && !block.type.spec.code && block.type.contentMatch.matchType(mentionType);
    let from = pos + 1;
    let text = '';
    let blocked: Range[] = [];
    const finishRun = () => {
      if (!text) return;
      const end = Math.max(0, LINK_TEXT_LIMIT - from);
      if (end < text.length) blocked.push({ from: end, to: text.length });
      for (const range of publicText(text, from, blocked, privacy)) ranges.push(range);
      text = '';
      blocked = [];
    };

    let childPos = from;
    for (let i = 0; i < block.childCount && childPos < scanTo; i++) {
      const child = block.child(i);
      if (child.isText && child.text) {
        if (!text) from = childPos;
        const piece = child.text.slice(0, scanTo - childPos);
        if (!canLink || child.marks.some((mark) => mark.type.name === 'link' || mark.type.name === 'code' || mark.type.spec.code)) {
          blocked.push({ from: text.length, to: text.length + piece.length });
        }
        text += piece;
      } else {
        finishRun();
      }
      childPos += child.nodeSize;
    }
    finishRun();
    return false;
  });
  return ranges;
}

export function linkedPageIds(doc: ProseMirrorNode): Set<string> {
  const ids = new Set<string>();
  doc.descendants((node) => {
    if (node.type.name === 'pageMention' && typeof node.attrs.id === 'string') ids.add(node.attrs.id);
    const href = node.marks.find((mark) => mark.type.name === 'link')?.attrs.href;
    if (typeof href === 'string' && href.startsWith(PAGE_LINK_PREFIX)) ids.add(href.slice(PAGE_LINK_PREFIX.length));
  });
  return ids;
}

type Casing = 'default' | 'tr';

function lower(text: string, casing: Casing): string {
  return casing === 'tr' ? text.toLocaleLowerCase('tr') : text.replace(/\u0130/g, 'i').toLowerCase();
}

const graphemes = new Intl.Segmenter();

function foldWithOffsets(text: string, normalized: string, casing: Casing) {
  const folded = lower(normalized, casing);
  if (normalized === text && folded.length === text.length) return { folded, offsets: null };

  // Match in NFC but translate boundaries back to the source UTF-16 indices.
  // A match cannot start or stop inside a grapheme whose length changed.
  const offsets: (number | undefined)[] = [0];
  let position = 0;
  for (const { segment, index } of graphemes.segment(text)) {
    const size = /^[\x00-\x7F]$/.test(segment) ? 1 : lower(segment.normalize('NFC'), casing).length;
    if (size === segment.length) {
      for (let i = 1; i < size; i++) offsets[position + i] = index + i;
    }
    position += size;
    offsets[position] = index + segment.length;
  }
  return { folded, offsets };
}

interface TitleNode {
  children: Map<string, TitleNode>;
  candidates?: LinkCandidate[];
}

export class LinkTitleIndex {
  private readonly roots: Record<Casing, TitleNode> = {
    default: { children: new Map() },
    tr: { children: new Map() },
  };

  constructor(candidates: readonly LinkCandidate[]) {
    const seen = new Set<string>();
    for (const candidate of candidates) {
      if (seen.has(candidate.id)) continue;
      seen.add(candidate.id);
      const title = candidate.title.trim().normalize('NFC');
      if (title.length < 3) continue;
      const standard = lower(title, 'default');
      const turkish = lower(title, 'tr');
      if (IGNORED_TITLES.has(standard) || IGNORED_TITLES.has(turkish)) continue;
      this.add(this.roots.default, standard, candidate);
      this.add(this.roots.tr, turkish, candidate);
    }
  }

  private add(root: TitleNode, title: string, candidate: LinkCandidate) {
    let node = root;
    for (let i = 0; i < title.length; i++) {
      const next = node.children.get(title[i]) ?? { children: new Map<string, TitleNode>() };
      node.children.set(title[i], next);
      node = next;
    }
    (node.candidates ??= []).push(candidate);
  }

  /** Visit word starts once per case folding, sharing title prefixes. */
  private scan(ranges: readonly LinkTextRange[], found: (candidate: LinkCandidate, range: Range) => void) {
    for (const range of ranges) {
      const normalized = range.text.normalize('NFC');
      for (const casing of ['default', 'tr'] as const) {
        const root = this.roots[casing];
        if (!root.children.size) continue;
        const { folded, offsets } = foldWithOffsets(range.text, normalized, casing);
        let start = 0;
        let wordBefore = range.wordBefore;
        for (const char of folded) {
          const from = offsets ? offsets[start] : start;
          if (!wordBefore && from !== undefined) {
            let node = root.children.get(folded[start]);
            for (let end = start + 1; node; end++) {
              if (node.candidates && !(end === folded.length ? range.wordAfter : WORD_START.test(folded.slice(end, end + 2)))) {
                const to = offsets ? offsets[end] : end;
                if (to !== undefined) {
                  for (const candidate of node.candidates) found(candidate, { from: range.from + from, to: range.from + to });
                }
              }
              node = node.children.get(folded[end]);
            }
          }
          wordBefore = WORD_START.test(char);
          start += char.length;
        }
      }
    }
  }

  suggestions(ranges: readonly LinkTextRange[], linkedIds: Iterable<string>, limit = 8): LinkSuggestion[] {
    if (limit <= 0) return [];
    const linked = new Set(linkedIds);
    const matches = new Map<LinkCandidate, Set<number>>();
    this.scan(ranges, (candidate, { from }) => {
      if (linked.has(candidate.id)) return;
      let starts = matches.get(candidate);
      if (!starts) matches.set(candidate, (starts = new Set()));
      starts.add(from);
    });
    return [...matches].map(([candidate, starts]) => ({ ...candidate, count: starts.size }))
      .sort((a, b) => b.title.trim().length - a.title.trim().length || b.count - a.count || a.title.localeCompare(b.title))
      .slice(0, limit);
  }

  mentionRanges(ranges: readonly LinkTextRange[]): Range[] {
    const matches = new Map<number, Range>();
    this.scan(ranges, (_, range) => {
      if (!matches.has(range.from)) matches.set(range.from, range);
    });
    return [...matches.values()].sort((a, b) => a.from - b.from);
  }
}

function plainLinkText(text: string): LinkTextRange[] {
  const excerpt = text.slice(0, LINK_TEXT_LIMIT + MARKER_LOOKAHEAD);
  const blocked = excerpt.length > LINK_TEXT_LIMIT ? [{ from: LINK_TEXT_LIMIT, to: excerpt.length }] : [];
  return publicText(excerpt, 0, blocked, { depth: 0 });
}

/** Whole-word mention ranges in original UTF-16 or ProseMirror positions. */
export function findMentionRanges(text: string | readonly LinkTextRange[], title: string): Range[] {
  return new LinkTitleIndex([{ id: '', title }]).mentionRanges(typeof text === 'string' ? plainLinkText(text) : text);
}

export function suggestLinks(pageText: string, linkedIds: Iterable<string>, candidates: LinkCandidate[], limit = 8): LinkSuggestion[] {
  return new LinkTitleIndex(candidates).suggestions(plainLinkText(pageText), linkedIds, limit);
}
