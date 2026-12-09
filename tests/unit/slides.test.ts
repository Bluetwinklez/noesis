import { describe, expect, it } from 'vitest';
import { splitSlides } from '../../src/core/slides';
import type { DocNode } from '../../src/core/doc';

const p = (text: string): DocNode => ({ type: 'paragraph', content: [{ type: 'text', text }] });
const h = (level: number, text: string): DocNode => ({ type: 'heading', attrs: { level }, content: [{ type: 'text', text }] });
const hr: DocNode = { type: 'horizontalRule' };
const texts = (slides: DocNode[]) => slides.map((s) => (s.content ?? []).map((b) => b.content?.[0]?.text ?? b.type));

describe('slides', () => {
  it('splits on horizontal rules when there are any, ignoring headings', () => {
    const doc = { type: 'doc', content: [h(1, 'Title'), p('intro'), hr, h(2, 'Two'), p('a'), h(2, 'Still two'), hr, hr, p('three')] };
    expect(texts(splitSlides(doc))).toEqual([['Title', 'intro'], ['Two', 'a', 'Still two'], ['three']]);
  });

  it('otherwise starts a slide at each level 1 or 2 heading', () => {
    const doc = { type: 'doc', content: [p('before'), h(1, 'One'), p('x'), h(3, 'Sub'), h(2, 'Two'), p('y')] };
    expect(texts(splitSlides(doc))).toEqual([['before'], ['One', 'x', 'Sub'], ['Two', 'y']]);
  });

  it('drops empty paragraphs and handles empty pages', () => {
    expect(splitSlides({ type: 'doc', content: [{ type: 'paragraph' }] })).toEqual([]);
    expect(splitSlides(null)).toEqual([]);
    expect(texts(splitSlides({ type: 'doc', content: [p('only')] }))).toEqual([['only']]);
  });
});
