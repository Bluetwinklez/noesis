import { canvasText, normalizeCanvas } from './canvas';
/** Helpers for walking Tiptap/ProseMirror JSON without an editor instance. */
export interface DocNode {
  type: string;
  attrs?: Record<string, unknown>;
  content?: DocNode[];
  text?: string;
  marks?: { type: string; attrs?: Record<string, unknown> }[];
}

const BLOCK_TYPES = new Set([
  'paragraph',
  'heading',
  'blockquote',
  'codeBlock',
  'listItem',
  'taskItem',
  'tableCell',
  'tableHeader',
  'callout',
  'detailsSummary',
  'blockMath',
  'pageEmbed',
  'diagram',
  'canvas',
]);

export const PAGE_LINK_PREFIX = 'noesis://page/';

/** Splits `noesis://page/<id>#<blockId>` into its parts; null for other links. */
export function parsePageHref(href: string): { id: string; blockId: string | null } | null {
  if (!href.startsWith(PAGE_LINK_PREFIX)) return null;
  const rest = href.slice(PAGE_LINK_PREFIX.length);
  const hash = rest.indexOf('#');
  const id = hash < 0 ? rest : rest.slice(0, hash);
  const blockId = hash < 0 ? null : rest.slice(hash + 1) || null;
  return id ? { id, blockId } : null;
}

export const pageHref = (id: string, blockId?: string | null) => PAGE_LINK_PREFIX + id + (blockId ? `#${blockId}` : '');

/** The block (any depth) carrying `blockId`, or null. */
export function findBlock(doc: DocNode | null | undefined, blockId: string): DocNode | null {
  if (!doc) return null;
  if (doc.attrs?.blockId === blockId) return doc;
  for (const c of doc.content ?? []) {
    const hit = findBlock(c, blockId);
    if (hit) return hit;
  }
  return null;
}

export interface DocExtract {
  text: string;
  linkedPageIds: string[];
}

export function extractDoc(doc: DocNode | null | undefined): DocExtract {
  const parts: string[] = [];
  const links = new Set<string>();
  const comments = new Set<string>();
  const walk = (node: DocNode) => {
    if (node.type === 'text' && node.text) {
      parts.push(node.text);
      for (const m of node.marks ?? []) {
        // A comment's note is searchable once, after the first stretch of text it covers.
        if (m.type === 'comment' && typeof m.attrs?.id === 'string' && !comments.has(m.attrs.id)) {
          comments.add(m.attrs.id);
          if (m.attrs.text) parts.push(` (${String(m.attrs.text)})`);
        }
        const href = m.type === 'link' ? String(m.attrs?.href ?? '') : '';
        const target = parsePageHref(href);
        if (target) links.add(target.id);
      }
    }
    if (node.type === 'canvas' && node.attrs?.data) {
      const data = normalizeCanvas(node.attrs.data);
      for (const c of data.cards) if (c.kind === 'page' && c.pageId) links.add(c.pageId);
      parts.push(canvasText(data));
    }
    if (node.type === 'pageEmbed' && node.attrs?.id) {
      links.add(String(node.attrs.id));
      parts.push(String(node.attrs.label ?? ''));
    }
    if (node.type === 'pageMention' && node.attrs?.id) {
      links.add(String(node.attrs.id));
      parts.push(String(node.attrs.label ?? ''));
    }
    if ((node.type === 'inlineMath' || node.type === 'blockMath') && node.attrs?.latex) {
      parts.push(String(node.attrs.latex));
    }
    if (node.type === 'diagram' && node.attrs?.source) parts.push(String(node.attrs.source));
    if (node.type === 'footnote' && node.attrs?.text) parts.push(` (${String(node.attrs.text)})`);
    if (node.type === 'bookmark' && node.attrs) parts.push(`${node.attrs.title ?? ''} ${node.attrs.url ?? ''}`);
    for (const c of node.content ?? []) walk(c);
    if (BLOCK_TYPES.has(node.type)) parts.push('\n');
  };
  if (doc) walk(doc);
  return {
    text: parts.join('').replace(/\n{3,}/g, '\n\n').trim(),
    linkedPageIds: [...links],
  };
}

export function emptyDoc(): DocNode {
  return { type: 'doc', content: [{ type: 'paragraph' }] };
}

/** Builds a doc from plain paragraphs (used by templates, AI notes, tests). */
export function docFromParagraphs(paragraphs: string[]): DocNode {
  return {
    type: 'doc',
    content: paragraphs.map((p) => (p ? { type: 'paragraph', content: [{ type: 'text', text: p }] } : { type: 'paragraph' })),
  };
}
