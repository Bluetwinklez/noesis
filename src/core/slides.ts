import type { DocNode } from './doc';

/**
 * Splits a page into presentation slides. Horizontal rules (`---`) separate slides
 * when the page has any; otherwise every level-1 or level-2 heading starts a new
 * slide. Empty slides are dropped; a page without breaks is one slide.
 */
export function splitSlides(doc: DocNode | null | undefined): DocNode[] {
  const blocks = (doc?.content ?? []).filter((b) => !(b.type === 'paragraph' && !b.content?.length));
  const hasRules = blocks.some((b) => b.type === 'horizontalRule');
  const slides: DocNode[][] = [[]];
  for (const b of blocks) {
    if (hasRules) {
      if (b.type === 'horizontalRule') slides.push([]);
      else slides[slides.length - 1].push(b);
      continue;
    }
    const level = b.type === 'heading' ? Number(b.attrs?.level ?? 1) : 0;
    if ((level === 1 || level === 2) && slides[slides.length - 1].length) slides.push([]);
    slides[slides.length - 1].push(b);
  }
  return slides.filter((s) => s.length).map((content) => ({ type: 'doc', content }));
}
