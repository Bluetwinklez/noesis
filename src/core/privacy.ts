import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { extractDoc, type DocNode } from './doc';

const OPEN = /<private>/i;
const INLINE_BLOCK_TYPES = new Set(['paragraph', 'heading', 'codeBlock', 'detailsSummary']);

interface Range {
  from: number;
  to: number;
}

interface ScanState {
  depth: number;
}

interface WalkState extends ScanState {
  onText?: (node: DocNode, ranges: Range[]) => void;
}

interface WalkResult {
  node: DocNode | null;
  touched: boolean;
  cutAtStart?: boolean;
  cutAtEnd?: boolean;
}

export function hasPrivateMarkers(text: string): boolean {
  return OPEN.test(text);
}

/** Scans one contiguous run. Only the depth carries over to another run or block. */
function publicRanges(text: string, state: ScanState): Range[] {
  const ranges: Range[] = [];
  let from = 0;
  for (const match of text.matchAll(/<\/?private>/gi)) {
    const at = match.index;
    if (state.depth === 0 && from < at) ranges.push({ from, to: at });
    state.depth = match[0][1] === '/' ? Math.max(0, state.depth - 1) : state.depth + 1;
    from = at + match[0].length;
  }
  if (state.depth === 0 && from < text.length) ranges.push({ from, to: text.length });
  return ranges;
}

function joinRanges(text: string, ranges: Range[]): string {
  let result = '';
  for (const { from, to } of ranges) {
    const piece = text.slice(from, to);
    result += /[ \t]$/.test(result) && /^[ \t]/.test(piece) ? piece.slice(1) : piece;
  }
  return result;
}

export function redactPlainText(text: string): string {
  const ranges = publicRanges(text, { depth: 0 });
  if (ranges[0]?.to === text.length && ranges[0].from === 0) return text;
  if (!ranges.length) return '';
  let result = joinRanges(text, ranges);
  if (ranges[0].from > 0) result = result.trimStart();
  if (ranges[ranges.length - 1].to < text.length) result = result.trimEnd();
  return result.replace(/\n{3,}/g, '\n\n');
}

/** Labels have their own scope and may display a delimiter literally. */
function labelRanges(text: string): Range[] {
  if (text.trim() && /^<\/?private>$/i.test(text.trim())) return [{ from: 0, to: text.length }];
  return publicRanges(text, { depth: 0 });
}

function redactAttribute(value: unknown): unknown {
  if (typeof value === 'string') return joinRanges(value, labelRanges(value));
  if (Array.isArray(value)) return value.map(redactAttribute);
  if (value && typeof value === 'object') return redactAttrs(value as Record<string, unknown>);
  return value;
}

function redactAttrs(attrs: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(attrs).map(([key, value]) => [key, redactAttribute(value)]));
}

function redactMetadata(node: DocNode): DocNode {
  return {
    ...node,
    ...(node.attrs && { attrs: redactAttrs(node.attrs) }),
    ...(node.marks && { marks: node.marks.map((mark) => mark.attrs ? { ...mark, attrs: redactAttrs(mark.attrs) } : mark) }),
  };
}

function isLinkText(node: DocNode): boolean {
  return node.marks?.some((mark) => mark.type === 'link') ?? false;
}

/** Maps public intervals in a run back to the original text nodes and their marks. */
function walkTextRun(nodes: DocNode[], state: WalkState, linked: boolean): WalkResult[] {
  const text = nodes.map((node) => node.text ?? '').join('');
  const ranges = linked ? (state.depth > 0 ? [] : labelRanges(text)) : publicRanges(text, state);
  let offset = 0;
  let rangeIndex = 0;
  return nodes.map((node) => {
    const end = offset + (node.text?.length ?? 0);
    const kept: Range[] = [];
    while (rangeIndex < ranges.length && ranges[rangeIndex].from < end) {
      const range = ranges[rangeIndex];
      if (range.to > offset) kept.push({ from: Math.max(range.from, offset) - offset, to: Math.min(range.to, end) - offset });
      if (range.to > end) break;
      rangeIndex++;
    }
    offset = end;
    state.onText?.(node, kept);
    if (!kept.length) return { node: null, touched: true };
    const publicPart = joinRanges(node.text ?? '', kept);
    const touched = publicPart !== node.text;
    return {
      node: { ...redactMetadata(node), text: publicPart },
      touched,
      cutAtStart: kept[0].from > 0,
      cutAtEnd: kept[kept.length - 1].to < node.text!.length,
    };
  });
}

function walkChildren(children: DocNode[], state: WalkState): WalkResult[] {
  const results: WalkResult[] = [];
  let i = 0;
  while (i < children.length) {
    const child = children[i];
    if (child.type !== 'text') {
      results.push(walkNode(child, state));
      i++;
      continue;
    }
    const linked = isLinkText(child);
    let end = i + 1;
    while (end < children.length && children[end].type === 'text' && isLinkText(children[end]) === linked) end++;
    for (const result of walkTextRun(children.slice(i, end), state, linked)) results.push(result);
    i = end;
  }
  return results;
}

function walkInlineChildren(
  children: DocNode[],
  state: WalkState,
  preserveWhitespace: boolean,
): { nodes: DocNode[]; touched: boolean } {
  const items: { node: DocNode; cutAtStart: boolean; cutAtEnd: boolean }[] = [];
  let touched = state.depth > 0;
  let droppedSinceLast = false;

  for (const r of walkChildren(children, state)) {
    if (r.touched) touched = true;
    if (!r.node) {
      droppedSinceLast = true;
      continue;
    }
    if (droppedSinceLast && items.length > 0) {
      items[items.length - 1].cutAtEnd = true;
    }
    items.push({
      node: r.node,
      cutAtStart: Boolean(r.cutAtStart) || droppedSinceLast,
      cutAtEnd: Boolean(r.cutAtEnd),
    });
    droppedSinceLast = false;
  }

  if (droppedSinceLast && items.length > 0) {
    items[items.length - 1].cutAtEnd = true;
  }

  if (!touched || preserveWhitespace) {
    return { nodes: items.map((i) => i.node), touched };
  }

  const cleaned: DocNode[] = [];
  for (let i = 0; i < items.length; i++) {
    let cur = items[i].node;
    if (cur.type === 'text' && cur.text) {
      let text = cur.text;
      if (cleaned.length === 0 && items[i].cutAtStart) {
        text = text.replace(/^[ \t]+/, '');
      } else if (cleaned.length > 0 && items[i].cutAtStart) {
        const prev = cleaned[cleaned.length - 1];
        if (prev.type === 'text' && prev.text && /[ \t]$/.test(prev.text) && /^[ \t]/.test(text)) {
          text = text.slice(1);
        }
      }
      if (i === items.length - 1 && items[i].cutAtEnd) {
        text = text.replace(/[ \t]+$/, '');
      }
      if (!text) continue;
      if (text !== cur.text) cur = { ...cur, text };
    }
    cleaned.push(cur);
  }

  if (cleaned.length > 0 && items.length > cleaned.length) {
    const last = cleaned[cleaned.length - 1];
    if (last.type === 'text' && last.text && /[ \t]+$/.test(last.text)) {
      const trimmed = last.text.replace(/[ \t]+$/, '');
      if (trimmed) cleaned[cleaned.length - 1] = { ...last, text: trimmed };
      else cleaned.pop();
    }
  }

  return { nodes: cleaned, touched };
}

function walkNode(node: DocNode, state: WalkState): WalkResult {
  if (node.type === 'text') return walkTextRun([node], state, isLinkText(node))[0];
  const startedPrivate = state.depth > 0;
  if (!node.content) {
    return startedPrivate ? { node: null, touched: true } : { node: redactMetadata(node), touched: false };
  }

  // A container entered inside a span may still have public children after a close.
  const clean = startedPrivate ? { type: node.type } : redactMetadata(node);
  if (INLINE_BLOCK_TYPES.has(node.type)) {
    const { nodes, touched } = walkInlineChildren(node.content, state, node.type === 'codeBlock');
    if (touched && !nodes.some((child) => child.type !== 'text' || child.text?.trim())) return { node: null, touched };
    return { node: { ...clean, content: nodes }, touched };
  }

  const children = walkChildren(node.content, state);
  const touched = startedPrivate || children.some((child) => child.touched);
  const kept = children.flatMap((child) => child.node ? [child.node] : []);
  if (!kept.length && touched && node.type !== 'doc') return { node: null, touched };

  if (node.type === 'tableRow' && touched) {
    // Keep the grid shape without reintroducing attributes from a removed cell.
    const cells = node.content.map((cell, i) => childOrEmptyCell(children[i].node, cell));
    return { node: { ...clean, content: cells }, touched };
  }
  if (touched && (node.type === 'listItem' || node.type === 'taskItem') && kept[0]?.type !== 'paragraph') {
    kept.unshift({ type: 'paragraph' });
  }
  if (touched && node.type === 'details') {
    if (!kept.some((child) => child.type === 'detailsSummary')) kept.unshift({ type: 'detailsSummary' });
    if (!kept.some((child) => child.type === 'detailsContent')) {
      kept.push({ type: 'detailsContent', content: [{ type: 'paragraph' }] });
    }
  }
  return { node: { ...clean, content: kept }, touched };
}

function childOrEmptyCell(kept: DocNode | null, original: DocNode): DocNode {
  const { colspan, rowspan, colwidth } = original.attrs ?? {};
  const geometry = {
    ...(typeof colspan === 'number' && { colspan }),
    ...(typeof rowspan === 'number' && { rowspan }),
    ...(Array.isArray(colwidth) && colwidth.every((width) => typeof width === 'number') && { colwidth }),
  };
  return kept ? { ...kept, attrs: { ...geometry, ...kept.attrs } } : {
    type: original.type,
    attrs: geometry,
    content: [{ type: 'paragraph' }],
  };
}

/** Removes private content without changing the stored document or its search text. */
export function redactDoc(doc: DocNode): DocNode {
  return walkNode(doc, { depth: 0 }).node ?? { type: 'doc', content: [] };
}

export function publicText(doc: DocNode): string {
  return extractDoc(redactDoc(doc)).text;
}

/** Intersects the original editor selection with public text ranges after scanning the entire document. */
export function publicSelection(doc: ProseMirrorNode, from: number, to: number, separator = '\n\n'): { text: string; hasPrivate: boolean } {
  const json: DocNode = doc.toJSON();
  const ranges = new Map<DocNode, Range[]>();
  walkNode(json, { depth: 0, onText: (node, kept) => ranges.set(node, kept) });

  const parts: string[] = [];
  let hasPrivate = false;
  function visit(node: ProseMirrorNode, source: DocNode, pos: number) {
    if (node.isText) {
      const start = Math.max(0, from - pos);
      const end = Math.min(node.nodeSize, to - pos);
      let visible = 0;
      for (const range of ranges.get(source) ?? []) {
        const left = Math.max(start, range.from);
        const right = Math.min(end, range.to);
        if (left >= right) continue;
        parts.push(node.text!.slice(left, right));
        visible += right - left;
      }
      hasPrivate ||= visible < end - start;
      return;
    }
    if (node.isTextblock) parts.push(separator);
    const contentStart = node === doc ? 0 : pos + 1;
    node.forEach((child, offset, i) => {
      const start = contentStart + offset;
      if (start < to && start + child.nodeSize > from) visit(child, source.content![i], start);
    });
  }
  visit(doc, json, -1);
  return { text: parts.join('').trim(), hasPrivate };
}

export function escapeContentDelimiters(text: string): string {
  return text.replace(/<\/?content>/gi, (token) => '‹' + token.slice(1));
}

/** The optional limit includes the opening and closing tags. */
export function fenceContent(text: string, limit = Infinity): string {
  const open = '<content>\n';
  const close = '\n</content>';
  const body = escapeContentDelimiters(text).slice(0, Math.max(0, limit - open.length - close.length));
  return open + body + close;
}

