import { extractDoc, type DocNode } from './doc';
import { redactDoc, redactPlainText } from './privacy';

export const MAX_MERGED_HEADING_LEVEL = 4;

export interface MergePagesOptions {
  /** Fallback title used for untitled pages when building section headings. Default: 'Untitled'. */
  untitledLabel?: string;
}

export interface MergePagesResult {
  targetId: string;
  targetTitle: string;
  mergedSourceIds: string[];
  mergedSourceTitles: string[];
  movedSubpageCount: number;
  redirectedPages: number;
  redirectedLinks: number;
  totalSourceChars: number;
}

function normalizeHeadingText(s: string): string {
  return s.trim().replace(/\s+/g, ' ').toLowerCase();
}

function isEmptyParagraph(node: DocNode): boolean {
  if (node.type !== 'paragraph') return false;
  if (!node.content || node.content.length === 0) return true;
  return node.content.every((c) => c.type === 'text' && (!c.text || !c.text.trim()));
}

/** Demotes a heading level by one, capped at `maxLevel` (default 4). */
export function demoteHeadingLevel(level: number, maxLevel = MAX_MERGED_HEADING_LEVEL): number {
  const current = Number.isFinite(level) && level >= 1 ? Math.floor(level) : 1;
  return Math.min(maxLevel, current + 1);
}

/**
 * Recursively demotes every heading node inside `node` by one level (capped at `maxLevel`)
 * without mutating the input document.
 */
export function demoteHeadings(node: DocNode, maxLevel = MAX_MERGED_HEADING_LEVEL): DocNode {
  const nextContent = node.content?.map((child) => demoteHeadings(child, maxLevel));
  if (node.type === 'heading') {
    const level = demoteHeadingLevel(Number(node.attrs?.level ?? 1), maxLevel);
    return {
      ...node,
      attrs: { ...node.attrs, level },
      ...(nextContent !== undefined ? { content: nextContent } : {}),
    };
  }
  return {
    ...node,
    ...(nextContent !== undefined ? { content: nextContent } : {}),
  };
}

/**
 * Prepares a source page's top-level blocks for appending under a level-2 section heading:
 * - skips a leading H1 whose text matches `sourceTitle` (case-insensitive, normalised whitespace),
 * - demotes all remaining headings by one level, capped at level 4.
 */
export function prepareSourceBlocks(doc: DocNode | null, sourceTitle: string): DocNode[] {
  let blocks = doc?.content ? [...doc.content] : [];
  if (blocks.length > 0 && blocks[0].type === 'heading') {
    const firstLevel = Number(blocks[0].attrs?.level ?? 1);
    const normTitle = normalizeHeadingText(sourceTitle);
    const heading = extractDoc(blocks[0]).text;
    if (firstLevel === 1 && normTitle.length > 0 && !/<\/?private>/i.test(heading) && normalizeHeadingText(heading) === normTitle) {
      blocks = blocks.slice(1);
    }
  }
  if (blocks.length === 1 && isEmptyParagraph(blocks[0])) {
    return [];
  }
  return blocks.map((b) => demoteHeadings(b));
}

function closePrivateSpans(blocks: DocNode[]): DocNode[] {
  if (!blocks.length) return blocks;
  const doc = { type: 'doc', content: blocks };
  // Count possible openers, including markers split across formatted text nodes.
  const maxDepth = JSON.stringify(doc).match(/</g)?.length ?? 0;
  if (!maxDepth) return blocks;
  const paragraph = (text: string): DocNode => ({ type: 'paragraph', content: [{ type: 'text', text }] });
  // The first surviving probe character identifies the original depth using
  // the same structured rules as MCP, including nested spans and linked labels.
  const probe = paragraph('x</private>'.repeat(maxDepth) + 'x');
  const redacted = redactDoc({ ...doc, content: [...blocks, probe] });
  const depth = maxDepth + 1 - (redacted.content?.at(-1)?.content?.[0]?.text?.length ?? 0);
  return depth ? [...blocks, paragraph('</private>'.repeat(depth))] : blocks;
}

/**
 * Builds the merged TipTap document by appending each source's prepared body under a level-2
 * heading bearing the source's title, preserving the order of `sources`.
 */
export function buildMergedDoc(
  targetDoc: DocNode | null,
  sources: readonly { title: string; doc: DocNode | null }[],
  untitledLabel = 'Untitled',
): DocNode {
  let targetBlocks = targetDoc?.content ? [...targetDoc.content] : [];
  if (targetBlocks.length === 1 && isEmptyParagraph(targetBlocks[0])) {
    targetBlocks = [];
  }

  const combined: DocNode[] = [...closePrivateSpans(targetBlocks)];
  for (const src of sources) {
    // Titles have their own privacy scope. A label cannot open or close a body span.
    const headingText = (redactPlainText(src.title).trim() || redactPlainText(untitledLabel).trim() || 'Untitled')
      .replace(/<\/?private>/gi, (marker) => '‹' + marker.slice(1));
    combined.push({
      type: 'heading',
      attrs: { level: 2 },
      content: [{ type: 'text', text: headingText }],
    });
    combined.push(...closePrivateSpans(prepareSourceBlocks(src.doc, src.title)));
  }

  return {
    type: 'doc',
    content: combined.length > 0 ? combined : [{ type: 'paragraph' }],
  };
}
