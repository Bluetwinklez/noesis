import { describe, expect, it } from 'vitest';
import { buildLocalGraph, type LocalEdge } from '../../src/core/local-graph';

const E = (source: string, target: string, kind: LocalEdge['kind'] = 'link'): LocalEdge => ({ source, target, kind });
const edges = [E('a', 'b'), E('c', 'a'), E('a', 'd', 'parent'), E('b', 'e'), E('e', 'f'), E('x', 'y'), E('b', 'a')];

describe('local graph', () => {
  it('shows direct neighbours in both directions on the first ring', () => {
    const g = buildLocalGraph('a', edges);
    expect(g.nodes.map((n) => [n.id, n.level])).toEqual([
      ['a', 0],
      ['b', 1],
      ['c', 1],
      ['d', 1],
    ]);
    // a→b and b→a are drawn once.
    expect(g.edges.filter((e) => e.kind === 'link')).toHaveLength(2);
    for (const n of g.nodes.slice(1)) expect(Math.round(Math.hypot(n.x, n.y))).toBe(110);
  });

  it('adds second-degree pages on an outer ring when asked', () => {
    const g = buildLocalGraph('a', edges, { depth: 2 });
    expect(g.nodes.find((n) => n.id === 'e')).toMatchObject({ level: 2, via: 'b' });
    expect(g.nodes.some((n) => n.id === 'f' || n.id === 'x')).toBe(false);
    expect(Math.round(Math.hypot(g.nodes.find((n) => n.id === 'e')!.x, g.nodes.find((n) => n.id === 'e')!.y))).toBe(220);
  });

  it('keeps the best-connected neighbours within the limit and counts the rest', () => {
    const many = Array.from({ length: 10 }, (_, i) => E('hub', `p${i}`));
    many.push(E('p7', 'q1'), E('p7', 'q2'));
    const g = buildLocalGraph('hub', many, { maxNodes: 4 });
    expect(g.nodes).toHaveLength(4);
    expect(g.nodes.map((n) => n.id)).toContain('p7');
    expect(g.hidden).toBe(7);
  });

  it('works for a page with no links', () => {
    expect(buildLocalGraph('lonely', edges)).toEqual({ nodes: [{ id: 'lonely', level: 0, x: 0, y: 0, via: null }], edges: [], hidden: 0 });
  });
});
