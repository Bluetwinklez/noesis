// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { addCard, canvasText, cardAt, connect, edgeEnds, emptyCanvas, fitView, fromJsonCanvas, normalizeCanvas, removeItems, toJsonCanvas, updateCard } from '../../src/core/canvas';
import { extractDoc, type DocNode } from '../../src/core/doc';
import { rewriteDocPageLinks } from '../../src/core/duplicates';
import { docToHtml, htmlToDoc } from '../../src/editor/serialize';
import { htmlToMarkdown } from '../../src/editor/markdown';
import { docToPdfDefinition } from '../../src/editor/pdf';

function board() {
  let d = emptyCanvas();
  const a = addCard(d, { id: 'a', kind: 'text', x: 0, y: 0, text: 'Idea\nmore' });
  d = a.data;
  const b = addCard(d, { id: 'b', kind: 'page', x: 400, y: 0, pageId: 'p1', label: 'Plan' });
  d = b.data;
  d = connect(d, 'a', 'b').data;
  return d;
}

describe('canvas model', () => {
  it('adds, moves, resizes with a minimum size, and connects cards once', () => {
    let d = board();
    expect(d.cards).toHaveLength(2);
    expect(d.edges).toHaveLength(1);
    expect(connect(d, 'a', 'b').edge).toBeNull();
    expect(connect(d, 'a', 'a').edge).toBeNull();
    expect(connect(d, 'a', 'missing').edge).toBeNull();
    d = updateCard(d, 'a', { x: 10.6, w: 20, h: 500 });
    expect(d.cards[0]).toMatchObject({ x: 11, w: 120, h: 500 });
  });

  it('removing a card removes its arrows', () => {
    const d = removeItems(board(), new Set(['a']));
    expect(d.cards.map((c) => c.id)).toEqual(['b']);
    expect(d.edges).toHaveLength(0);
  });

  it('cleans stored data: bad cards, duplicates and dangling edges', () => {
    const d = normalizeCanvas({
      cards: [{ id: 'x', kind: 'text', x: 'bad', y: 5, text: 'ok' }, { id: 'x', kind: 'text' }, null, { id: 'p', kind: 'page' }, { id: 'y', kind: 'text', color: 'pink' }],
      edges: [{ from: 'x', to: 'y' }, { from: 'x', to: 'y' }, { from: 'x', to: 'gone' }, { from: 'x', to: 'x' }],
      height: 99999,
    });
    expect(d.cards.map((c) => [c.id, c.kind, c.x])).toEqual([
      ['x', 'text', 0],
      ['p', 'text', 0],
      ['y', 'text', 0],
    ]);
    expect(d.cards[2].color).toBeUndefined();
    expect(d.edges).toHaveLength(1);
    expect(d.height).toBe(4000);
    expect(normalizeCanvas(null)).toEqual(emptyCanvas());
  });

  it('draws arrows from border to border and finds cards under a point', () => {
    const d = board();
    const ends = edgeEnds(d.cards[0], d.cards[1]);
    expect(ends).toEqual({ x1: 220, y1: 55, x2: 400, y2: 55 });
    expect(cardAt(d, 450, 50)?.id).toBe('b');
    expect(cardAt(d, 300, 50)).toBeUndefined();
  });

  it('fits all cards into the viewport', () => {
    const v = fitView(board().cards, 700, 300, 50);
    expect(v.zoom).toBeCloseTo(600 / 620, 5);
    expect(fitView([], 100, 100)).toEqual({ x: 0, y: 0, zoom: 1 });
  });

  it('round-trips JSON Canvas files', () => {
    const json = toJsonCanvas(board(), (c) => `[${c.label}](noesis://page/${c.pageId})`);
    const parsed = JSON.parse(json);
    expect(parsed.nodes[1]).toMatchObject({ id: 'b', type: 'text', text: '[Plan](noesis://page/p1)', width: 220 });
    expect(parsed.edges[0]).toMatchObject({ fromNode: 'a', toNode: 'b', toEnd: 'arrow' });
    const back = fromJsonCanvas(json);
    expect(back.cards.map((c) => c.id)).toEqual(['a', 'b']);
    expect(back.edges).toHaveLength(1);
    const withGroups = fromJsonCanvas(JSON.stringify({ nodes: [{ id: 'g', type: 'group', x: 0, y: 0, width: 9, height: 9 }, { id: 'f', type: 'file', file: 'Notes/a.md', x: 1, y: 2, width: 300, height: 200, color: '4' }], edges: [] }));
    expect(withGroups.cards).toEqual([{ id: 'f', kind: 'text', x: 1, y: 2, w: 300, h: 200, text: 'Notes/a.md', color: 'green' }]);
  });
});

describe('canvas blocks in pages', () => {
  const doc: DocNode = { type: 'doc', content: [{ type: 'canvas', attrs: { data: board() } }] };

  it('link to their page cards, and their text is searchable', () => {
    const { text, linkedPageIds } = extractDoc(doc);
    expect(linkedPageIds).toEqual(['p1']);
    expect(text).toContain('Idea');
    expect(text).toContain('Idea → Plan');
    expect(canvasText(board())).toContain('Plan');
  });

  it('survive HTML, become a readable list in Markdown and PDF', async () => {
    const html = docToHtml(doc);
    const back = htmlToDoc(html);
    const restored = normalizeCanvas(back.content?.[0].attrs?.data);
    expect(restored.cards).toEqual(board().cards);
    expect(restored.edges.map((e) => [e.from, e.to])).toEqual([['a', 'b']]);
    const md = htmlToMarkdown(html);
    expect(md).toMatch(/-\s+Idea → Plan/);
    expect(JSON.stringify(await docToPdfDefinition('T', doc))).toContain('Idea → Plan');
  });

  it('page cards follow merged pages', () => {
    const { doc: out, count } = rewriteDocPageLinks(doc, new Map([['p1', 'p2']]), 'Merged');
    expect(count).toBe(1);
    expect((out.content?.[0].attrs?.data as { cards: { pageId?: string; label?: string }[] }).cards[1]).toMatchObject({ pageId: 'p2', label: 'Merged' });
  });
});
