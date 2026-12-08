import type { SourceDoc } from '../../ai/assistant';
import type { DocNode } from '../../core/doc';
import { publicText, redactPlainText } from '../../core/privacy';

/**
 * Builds a Studio SourceDoc from a page's public (non-private) content.
 * Returns null when no public body text remains after redacting `<private>` spans.
 */
export function buildPageFlashcardsSource(
  page: { id: string; title: string },
  doc: DocNode | null | undefined,
  untitled = 'Untitled',
): SourceDoc | null {
  if (!doc) return null;
  const text = publicText(doc).trim();
  if (!text) return null;
  const title = redactPlainText(page.title).trim() || untitled;
  return { id: page.id, title, text };
}
