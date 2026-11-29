import type { DocNode } from '../core/doc';
import type { PageText } from '../ingestion/chunker';

export const MAX_NOTE_PAGES = 100;
export const MAX_NOTE_TEXT = 250_000;

/** Blank means all pages; otherwise accept comma-separated page numbers and ranges. */
export function selectPdfPages(input: string, count: number): number[] {
  const selected = new Set<number>();
  for (const part of (input.trim() || `1-${count}`).split(',')) {
    const match = /^(\d+)(?:\s*-\s*(\d+))?$/.exec(part.trim());
    if (!match) throw new RangeError('Invalid page selection');
    const first = Number(match[1]);
    const last = Number(match[2] ?? first);
    if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || first < 1 || last < first || last > count)
      throw new RangeError('Invalid page selection');
    if (last - first + 1 > MAX_NOTE_PAGES) throw new RangeError('Too many pages');
    for (let n = first; n <= last; n++) {
      selected.add(n);
      if (selected.size > MAX_NOTE_PAGES) throw new RangeError('Too many pages');
    }
  }
  return [...selected].sort((a, b) => a - b);
}

export function pdfPagesToNote(pages: PageText[], heading: (page: number) => string, noText: string): DocNode {
  const content: DocNode[] = [];
  for (const page of pages) {
    if (page.pageNumber === null) continue;
    content.push({ type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: heading(page.pageNumber) }] });
    for (const line of (page.text || noText).split('\n').map((s) => s.trim()).filter(Boolean)) {
      content.push({ type: 'paragraph', content: [{ type: 'text', text: line }] });
    }
  }
  return { type: 'doc', content };
}
