/**
 * Local graph: the pages within a few links of one page, laid out in rings around it
 * (the page in the middle, direct links on the first ring, their links on the second).
 * Deterministic, so it needs no simulation and stays still while you read it.
 */

export interface LocalEdge {
  source: string;
  target: string;
  kind: 'link' | 'parent';
}

export interface LocalNode {
  id: string;
  level: number;
  x: number;
  y: number;
  /** Neighbour on the previous ring that brought this node in. */
  via: string | null;
}

export interface LocalGraph {
  nodes: LocalNode[];
  edges: LocalEdge[];
  /** Nodes left out to stay within the limit. */
  hidden: number;
}

export function buildLocalGraph(center: string, edges: LocalEdge[], opts: { depth?: number; maxNodes?: number; radius?: number } = {}): LocalGraph {
  const depth = Math.max(1, Math.min(3, opts.depth ?? 1));
  const maxNodes = Math.max(2, opts.maxNodes ?? 40);
  const radius = opts.radius ?? 110;
  const adj = new Map<string, Set<string>>();
  const link = (a: string, b: string) => {
    if (a === b) return;
    if (!adj.has(a)) adj.set(a, new Set());
    adj.get(a)!.add(b);
  };
  for (const e of edges) {
    link(e.source, e.target);
    link(e.target, e.source);
  }
  const level = new Map<string, number>([[center, 0]]);
  const via = new Map<string, string | null>([[center, null]]);
  let frontier = [center];
  let hidden = 0;
  for (let d = 1; d <= depth && frontier.length; d++) {
    const next: string[] = [];
    for (const n of frontier) {
      // Most connected neighbours first, so the limit keeps the important ones.
      const neighbours = [...(adj.get(n) ?? [])].filter((m) => !level.has(m)).sort((a, b) => (adj.get(b)?.size ?? 0) - (adj.get(a)?.size ?? 0) || a.localeCompare(b));
      for (const m of neighbours) {
        if (level.has(m)) continue;
        if (level.size >= maxNodes) {
          hidden++;
          continue;
        }
        level.set(m, d);
        via.set(m, n);
        next.push(m);
      }
    }
    frontier = next;
  }

  // Rings: the first ring is spread evenly; later rings are grouped under the node that brought them in.
  const angle = new Map<string, number>([[center, 0]]);
  const nodes: LocalNode[] = [{ id: center, level: 0, x: 0, y: 0, via: null }];
  for (let d = 1; d <= depth; d++) {
    const ring = [...level.entries()].filter(([, l]) => l === d).map(([id]) => id);
    if (!ring.length) break;
    ring.sort((a, b) => (angle.get(via.get(a)!) ?? 0) - (angle.get(via.get(b)!) ?? 0) || a.localeCompare(b));
    ring.forEach((id, i) => {
      const a = (i / ring.length) * Math.PI * 2 - Math.PI / 2 + (d % 2 ? 0 : Math.PI / ring.length);
      angle.set(id, a);
      const r = radius * d;
      nodes.push({ id, level: d, x: Math.round(Math.cos(a) * r * 100) / 100, y: Math.round(Math.sin(a) * r * 100) / 100, via: via.get(id) ?? null });
    });
  }
  const shown = new Set(nodes.map((n) => n.id));
  const seen = new Set<string>();
  const kept = edges.filter((e) => {
    if (!shown.has(e.source) || !shown.has(e.target) || e.source === e.target) return false;
    const key = [e.source, e.target].sort().join('|') + e.kind;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return { nodes, edges: kept, hidden };
}
