/**
 * Canvas: a free-form board of cards (text notes and links to pages) joined by arrows.
 * Stored inside a page document as one block, so it travels with backups and sync.
 * Pure helpers only; the board UI lives in src/editor/canvas.tsx.
 */

export type CardColor = 'none' | 'red' | 'amber' | 'green' | 'blue' | 'violet';
export const CARD_COLORS: CardColor[] = ['none', 'red', 'amber', 'green', 'blue', 'violet'];

export interface CanvasCard {
  id: string;
  kind: 'text' | 'page';
  x: number;
  y: number;
  w: number;
  h: number;
  text?: string;
  pageId?: string;
  /** Page title when the card was made (shown if the page is gone). */
  label?: string;
  color?: CardColor;
}

export interface CanvasEdge {
  id: string;
  from: string;
  to: string;
  label?: string;
}

export interface CanvasData {
  cards: CanvasCard[];
  edges: CanvasEdge[];
  /** Board height in pixels inside the page. */
  height: number;
}

export const MIN_CARD = { w: 120, h: 60 };
export const DEFAULT_CARD = { w: 220, h: 110 };
export const DEFAULT_HEIGHT = 520;
const MAX_CARDS = 2000;
const MAX_TEXT = 20_000;

export const emptyCanvas = (): CanvasData => ({ cards: [], edges: [], height: DEFAULT_HEIGHT });

let seq = 0;
export function newId(prefix: string): string {
  seq = (seq + 1) % 1_000_000;
  return `${prefix}${Date.now().toString(36)}${seq.toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

const num = (v: unknown, fallback: number) => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);

/** Accepts stored or imported data and returns a valid canvas (bad cards and dangling edges dropped). */
export function normalizeCanvas(raw: unknown): CanvasData {
  const obj = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const seen = new Set<string>();
  const cards: CanvasCard[] = [];
  for (const c of Array.isArray(obj.cards) ? obj.cards.slice(0, MAX_CARDS) : []) {
    if (!c || typeof c !== 'object') continue;
    const r = c as Record<string, unknown>;
    const id = typeof r.id === 'string' && r.id ? r.id : newId('c');
    if (seen.has(id)) continue;
    const kind = r.kind === 'page' && typeof r.pageId === 'string' ? 'page' : 'text';
    seen.add(id);
    cards.push({
      id,
      kind,
      x: Math.round(num(r.x, 0)),
      y: Math.round(num(r.y, 0)),
      w: Math.max(MIN_CARD.w, Math.round(num(r.w, DEFAULT_CARD.w))),
      h: Math.max(MIN_CARD.h, Math.round(num(r.h, DEFAULT_CARD.h))),
      ...(kind === 'page' ? { pageId: String(r.pageId), label: typeof r.label === 'string' ? r.label : '' } : { text: typeof r.text === 'string' ? r.text.slice(0, MAX_TEXT) : '' }),
      ...(CARD_COLORS.includes(r.color as CardColor) && r.color !== 'none' ? { color: r.color as CardColor } : {}),
    });
  }
  const edges: CanvasEdge[] = [];
  const pairs = new Set<string>();
  for (const e of Array.isArray(obj.edges) ? obj.edges : []) {
    if (!e || typeof e !== 'object') continue;
    const r = e as Record<string, unknown>;
    const from = String(r.from ?? '');
    const to = String(r.to ?? '');
    if (!seen.has(from) || !seen.has(to) || from === to || pairs.has(`${from}>${to}`)) continue;
    pairs.add(`${from}>${to}`);
    edges.push({ id: typeof r.id === 'string' && r.id ? r.id : newId('e'), from, to, ...(typeof r.label === 'string' && r.label ? { label: r.label } : {}) });
  }
  return { cards, edges, height: Math.min(4000, Math.max(240, Math.round(num(obj.height, DEFAULT_HEIGHT)))) };
}

export function addCard(data: CanvasData, card: Omit<CanvasCard, 'id' | 'w' | 'h'> & Partial<Pick<CanvasCard, 'id' | 'w' | 'h'>>): { data: CanvasData; card: CanvasCard } {
  const full: CanvasCard = { id: card.id ?? newId('c'), w: card.w ?? DEFAULT_CARD.w, h: card.h ?? DEFAULT_CARD.h, ...card } as CanvasCard;
  return { data: { ...data, cards: [...data.cards, full] }, card: full };
}

export function updateCard(data: CanvasData, id: string, patch: Partial<Omit<CanvasCard, 'id'>>): CanvasData {
  return {
    ...data,
    cards: data.cards.map((c) =>
      c.id === id ? { ...c, ...patch, w: Math.max(MIN_CARD.w, Math.round(patch.w ?? c.w)), h: Math.max(MIN_CARD.h, Math.round(patch.h ?? c.h)), x: Math.round(patch.x ?? c.x), y: Math.round(patch.y ?? c.y) } : c,
    ),
  };
}

/** Removes cards and edges by id; edges of removed cards go too. */
export function removeItems(data: CanvasData, ids: ReadonlySet<string>): CanvasData {
  const cards = data.cards.filter((c) => !ids.has(c.id));
  const alive = new Set(cards.map((c) => c.id));
  return { ...data, cards, edges: data.edges.filter((e) => !ids.has(e.id) && alive.has(e.from) && alive.has(e.to)) };
}

/** Adds an arrow from one card to another; no self-links or duplicates. */
export function connect(data: CanvasData, from: string, to: string): { data: CanvasData; edge: CanvasEdge | null } {
  if (from === to || !data.cards.some((c) => c.id === from) || !data.cards.some((c) => c.id === to)) return { data, edge: null };
  if (data.edges.some((e) => e.from === from && e.to === to)) return { data, edge: null };
  const edge = { id: newId('e'), from, to };
  return { data: { ...data, edges: [...data.edges, edge] }, edge };
}

/** Where the line from the centre of `a` towards point (tx, ty) leaves the rectangle. */
function exitPoint(a: CanvasCard, tx: number, ty: number): [number, number] {
  const cx = a.x + a.w / 2;
  const cy = a.y + a.h / 2;
  const dx = tx - cx;
  const dy = ty - cy;
  if (!dx && !dy) return [cx, cy];
  const sx = dx ? a.w / 2 / Math.abs(dx) : Infinity;
  const sy = dy ? a.h / 2 / Math.abs(dy) : Infinity;
  const s = Math.min(sx, sy);
  return [cx + dx * s, cy + dy * s];
}

/** Start and end points of an arrow between two cards, on their borders. */
export function edgeEnds(a: CanvasCard, b: CanvasCard): { x1: number; y1: number; x2: number; y2: number } {
  const [x1, y1] = exitPoint(a, b.x + b.w / 2, b.y + b.h / 2);
  const [x2, y2] = exitPoint(b, a.x + a.w / 2, a.y + a.h / 2);
  return { x1, y1, x2, y2 };
}

/** Card under a board point (topmost first). */
export function cardAt(data: CanvasData, x: number, y: number): CanvasCard | undefined {
  for (let i = data.cards.length - 1; i >= 0; i--) {
    const c = data.cards[i];
    if (x >= c.x && x <= c.x + c.w && y >= c.y && y <= c.y + c.h) return c;
  }
  return undefined;
}

/** Pan and zoom that show every card in a viewport of the given size. */
export function fitView(cards: CanvasCard[], width: number, height: number, padding = 40): { x: number; y: number; zoom: number } {
  if (!cards.length) return { x: 0, y: 0, zoom: 1 };
  const minX = Math.min(...cards.map((c) => c.x));
  const minY = Math.min(...cards.map((c) => c.y));
  const maxX = Math.max(...cards.map((c) => c.x + c.w));
  const maxY = Math.max(...cards.map((c) => c.y + c.h));
  const zoom = Math.min(1.5, Math.max(0.2, Math.min((width - 2 * padding) / (maxX - minX || 1), (height - 2 * padding) / (maxY - minY || 1))));
  return { zoom, x: (width - (maxX - minX) * zoom) / 2 - minX * zoom, y: (height - (maxY - minY) * zoom) / 2 - minY * zoom };
}

/** Plain text of a canvas for search, AI context and Markdown export. */
export function canvasText(data: CanvasData, titleOf: (c: CanvasCard) => string = (c) => c.label ?? ''): string {
  const name = (c: CanvasCard) => (c.kind === 'page' ? titleOf(c) : (c.text ?? '').split('\n')[0]).trim() || '…';
  const byId = new Map(data.cards.map((c) => [c.id, c]));
  const lines = data.cards.map((c) => (c.kind === 'page' ? titleOf(c) : c.text ?? '')).filter((s) => s.trim());
  for (const e of data.edges) {
    const a = byId.get(e.from);
    const b = byId.get(e.to);
    if (a && b) lines.push(`${name(a)} → ${name(b)}${e.label ? ` (${e.label})` : ''}`);
  }
  return lines.join('\n');
}

/**
 * JSON Canvas (the open `.canvas` format, jsoncanvas.org) for use in other apps.
 * Page cards become text cards holding a link, since files are not shared.
 */
export function toJsonCanvas(data: CanvasData, pageLink: (c: CanvasCard) => string): string {
  const color: Record<string, string> = { red: '1', amber: '2', green: '4', blue: '5', violet: '6' };
  return JSON.stringify(
    {
      nodes: data.cards.map((c) => ({
        id: c.id,
        type: 'text',
        x: c.x,
        y: c.y,
        width: c.w,
        height: c.h,
        text: c.kind === 'page' ? pageLink(c) : c.text ?? '',
        ...(c.color && color[c.color] ? { color: color[c.color] } : {}),
      })),
      edges: data.edges.map((e) => ({ id: e.id, fromNode: e.from, toNode: e.to, toEnd: 'arrow', ...(e.label ? { label: e.label } : {}) })),
    },
    null,
    2,
  );
}

/** Reads a JSON Canvas file (text and file/link nodes become text cards). */
export function fromJsonCanvas(json: string): CanvasData {
  const raw = JSON.parse(json) as { nodes?: Record<string, unknown>[]; edges?: Record<string, unknown>[] };
  const color: Record<string, CardColor> = { '1': 'red', '2': 'amber', '3': 'amber', '4': 'green', '5': 'blue', '6': 'violet' };
  return normalizeCanvas({
    cards: (raw.nodes ?? [])
      .filter((n) => n.type !== 'group')
      .map((n) => ({
        id: n.id,
        kind: 'text',
        x: n.x,
        y: n.y,
        w: n.width,
        h: n.height,
        text: typeof n.text === 'string' ? n.text : typeof n.file === 'string' ? n.file : typeof n.url === 'string' ? n.url : '',
        color: color[String(n.color ?? '')],
      })),
    edges: (raw.edges ?? []).map((e) => ({ id: e.id, from: e.fromNode, to: e.toNode, label: e.label })),
  });
}
