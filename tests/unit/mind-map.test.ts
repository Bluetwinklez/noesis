import { describe, expect, it } from 'vitest';
import { branchIds, countNodes, layoutMindMap, outlineToMarkdown, parseOutline } from '../../src/core/mind-map';

const OUTLINE = `Here is your map:

- Photosynthesis
  - Light reactions
    - Water is split [1]
    - **ATP** and NADPH made [1, 2]
  - Calvin cycle
    - CO2 fixed by RuBisCO [2]
  - Factors
`;

describe('mind map outline parsing', () => {
  it('turns a single top-level bullet into the root and keeps nesting', () => {
    const root = parseOutline(OUTLINE, 'Fallback');
    expect(root.label).toBe('Photosynthesis');
    expect(root.children.map((c) => c.label)).toEqual(['Light reactions', 'Calvin cycle', 'Factors']);
    expect(root.children[0].children.map((c) => c.label)).toEqual(['Water is split', 'ATP and NADPH made']);
    expect(countNodes(root)).toBe(7);
  });

  it('extracts citation numbers from labels', () => {
    const root = parseOutline(OUTLINE);
    expect(root.children[0].children[1].refs).toEqual([1, 2]);
    expect(root.children[1].children[0].refs).toEqual([2]);
  });

  it('uses headings as levels and adds a root when there are several top-level items', () => {
    const root = parseOutline('# Topic A\n- one\n- two\n# Topic B\n## Sub\n- three\n', 'Notebook');
    expect(root.label).toBe('Notebook');
    expect(root.children.map((c) => c.label)).toEqual(['Topic A', 'Topic B']);
    expect(root.children[0].children.map((c) => c.label)).toEqual(['one', 'two']);
    expect(root.children[1].children[0].label).toBe('Sub');
    expect(root.children[1].children[0].children[0].label).toBe('three');
  });

  it('ignores prose, code fences and empty items, and handles tabs and numbered lists', () => {
    const root = parseOutline('Intro text\n```\n- not a node\n```\n1. First\n\t- Child\n2. Second\n- \n', 'Root');
    expect(root.children.map((c) => c.label)).toEqual(['First', 'Second']);
    expect(root.children[0].children[0].label).toBe('Child');
  });

  it('round-trips through Markdown', () => {
    const root = parseOutline(OUTLINE);
    const again = parseOutline(outlineToMarkdown(root));
    expect(outlineToMarkdown(again)).toBe(outlineToMarkdown(root));
  });

  it('returns an empty root for text without an outline', () => {
    const root = parseOutline('No outline here.', 'Empty');
    expect(root.label).toBe('Empty');
    expect(root.children).toHaveLength(0);
  });
});

describe('mind map layout', () => {
  it('puts each leaf on its own row and parents between their children', () => {
    const root = parseOutline(OUTLINE);
    const layout = layoutMindMap(root, { rowHeight: 40, padding: 10 });
    const leaves = layout.nodes.filter((n) => !n.hasChildren);
    expect(leaves.map((n) => n.y)).toEqual([30, 70, 110, 150]);
    const light = layout.nodes.find((n) => n.node.label === 'Light reactions')!;
    expect(light.y).toBe(50);
    expect(layout.edges).toHaveLength(6);
    expect(layout.height).toBe(4 * 40 + 20);
    // Columns grow left to right.
    const xs = [0, 1, 2].map((d) => layout.nodes.find((n) => n.depth === d)!.x);
    expect(xs[0]).toBeLessThan(xs[1]);
    expect(xs[1]).toBeLessThan(xs[2]);
    expect(layout.width).toBeGreaterThan(xs[2]);
  });

  it('hides the children of collapsed branches', () => {
    const root = parseOutline(OUTLINE);
    const collapsed = new Set(root.children.flatMap((c) => branchIds(c)));
    const layout = layoutMindMap(root, { collapsed });
    expect(layout.nodes.map((n) => n.node.label)).toEqual(['Photosynthesis', 'Light reactions', 'Calvin cycle', 'Factors']);
    expect(layout.nodes.find((n) => n.node.label === 'Light reactions')!.collapsed).toBe(true);
    expect(layout.nodes.find((n) => n.node.label === 'Factors')!.collapsed).toBe(false);
  });
});
