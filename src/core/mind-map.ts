/**
 * Mind maps: a nested Markdown outline (bullets and/or headings) turned into a tree,
 * then laid out left-to-right for drawing. Pure functions, no DOM.
 */

export interface MindNode {
  id: string;
  label: string;
  /** Citation numbers found in the label, e.g. [1][3] → [1, 3]. */
  refs: number[];
  children: MindNode[];
}

const MAX_LABEL = 120;

function cleanLabel(raw: string): { label: string; refs: number[] } {
  const refs: number[] = [];
  const label = raw
    .replace(/\[(\d+(?:\s*,\s*\d+)*)\]/g, (_m, nums: string) => {
      for (const n of nums.split(',')) {
        const v = Number(n.trim());
        if (Number.isInteger(v) && v > 0 && !refs.includes(v)) refs.push(v);
      }
      return '';
    })
    .replace(/\*\*|__|`/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\s+/g, ' ')
    .replace(/\s+([.,;:!?])/g, '$1')
    .trim()
    .replace(/[:.]$/, '')
    .trim();
  return { label: label.length > MAX_LABEL ? label.slice(0, MAX_LABEL - 1).trimEnd() + '…' : label, refs };
}

/**
 * Parses an outline. Headings (`#`, `##`, …) and list items (`-`, `*`, `+`, `1.`) both
 * become nodes; list indentation and heading levels set the depth. Other lines are
 * ignored. With exactly one top-level node it becomes the root; otherwise a root
 * named `fallbackTitle` holds them.
 */
export function parseOutline(md: string, fallbackTitle = 'Mind map'): MindNode {
  const root: MindNode = { id: 'n0', label: fallbackTitle, refs: [], children: [] };
  // Stack of [depth, node]; depth -1 is the synthetic root.
  const stack: [number, MindNode][] = [[-1, root]];
  let counter = 1;
  let headingBase = 0; // depth offset for list items under the last heading
  let inFence = false;
  for (const rawLine of md.replace(/\r\n?/g, '\n').split('\n')) {
    if (/^\s*```/.test(rawLine)) {
      inFence = !inFence;
      continue;
    }
    if (inFence || !rawLine.trim()) continue;
    const line = rawLine.replace(/\t/g, '  ');
    let depth: number;
    let text: string;
    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    const item = line.match(/^(\s*)(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.*)$/);
    if (heading) {
      depth = heading[1].length - 1;
      text = heading[2];
      headingBase = depth + 1;
    } else if (item) {
      depth = headingBase + Math.floor(item[1].length / 2);
      text = item[2];
    } else continue;
    const { label, refs } = cleanLabel(text);
    if (!label) continue;
    while (stack.length > 1 && stack[stack.length - 1][0] >= depth) stack.pop();
    const node: MindNode = { id: `n${counter++}`, label, refs, children: [] };
    stack[stack.length - 1][1].children.push(node);
    stack.push([depth, node]);
  }
  if (root.children.length === 1) {
    const only = root.children[0];
    return { ...only, id: 'n0', children: only.children };
  }
  return root;
}

export function countNodes(node: MindNode): number {
  return 1 + node.children.reduce((n, c) => n + countNodes(c), 0);
}

/** Back to a Markdown outline (used for editing and "save as page"). */
export function outlineToMarkdown(node: MindNode, depth = 0): string {
  const refs = node.refs.length ? ' ' + node.refs.map((r) => `[${r}]`).join('') : '';
  const line = `${'  '.repeat(depth)}- ${node.label}${refs}\n`;
  return line + node.children.map((c) => outlineToMarkdown(c, depth + 1)).join('');
}

export interface PlacedNode {
  node: MindNode;
  depth: number;
  x: number;
  y: number;
  width: number;
  hasChildren: boolean;
  collapsed: boolean;
}

export interface MindLayout {
  nodes: PlacedNode[];
  edges: { from: PlacedNode; to: PlacedNode }[];
  width: number;
  height: number;
}

export interface LayoutOptions {
  collapsed?: ReadonlySet<string>;
  rowHeight?: number;
  gap?: number;
  charWidth?: number;
  maxNodeWidth?: number;
  padding?: number;
}

/**
 * Left-to-right tidy tree: each leaf takes one row, a parent sits at the middle of its
 * children, and each column is as wide as its widest label.
 */
export function layoutMindMap(root: MindNode, opts: LayoutOptions = {}): MindLayout {
  const collapsed = opts.collapsed ?? new Set<string>();
  const rowHeight = opts.rowHeight ?? 40;
  const gap = opts.gap ?? 48;
  const charWidth = opts.charWidth ?? 7.2;
  const maxNodeWidth = opts.maxNodeWidth ?? 260;
  const padding = opts.padding ?? 16;
  const widthOf = (n: MindNode) => Math.min(maxNodeWidth, Math.ceil(n.label.length * charWidth) + 28);

  const colWidth: number[] = [];
  const visit = (n: MindNode, d: number) => {
    colWidth[d] = Math.max(colWidth[d] ?? 0, widthOf(n));
    if (!collapsed.has(n.id)) for (const c of n.children) visit(c, d + 1);
  };
  visit(root, 0);
  const colX: number[] = [];
  colWidth.reduce((x, w, i) => ((colX[i] = x), x + w + gap), padding);

  const nodes: PlacedNode[] = [];
  const edges: MindLayout['edges'] = [];
  let row = 0;
  const place = (n: MindNode, d: number): PlacedNode => {
    const isCollapsed = collapsed.has(n.id) && n.children.length > 0;
    const placed: PlacedNode = { node: n, depth: d, x: colX[d], y: 0, width: widthOf(n), hasChildren: n.children.length > 0, collapsed: isCollapsed };
    nodes.push(placed);
    if (!n.children.length || isCollapsed) {
      placed.y = padding + row * rowHeight + rowHeight / 2;
      row++;
    } else {
      const kids = n.children.map((c) => place(c, d + 1));
      placed.y = (kids[0].y + kids[kids.length - 1].y) / 2;
      for (const k of kids) edges.push({ from: placed, to: k });
    }
    return placed;
  };
  place(root, 0);
  const width = colX.length ? colX[colX.length - 1] + colWidth[colWidth.length - 1] + padding : 2 * padding;
  return { nodes, edges, width, height: row * rowHeight + 2 * padding };
}

/** Ids of every node with children (for "collapse all"). */
export function branchIds(node: MindNode, out: string[] = []): string[] {
  if (node.children.length) out.push(node.id);
  for (const c of node.children) branchIds(c, out);
  return out;
}
