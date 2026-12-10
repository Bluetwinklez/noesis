import { mergeAttributes, Node } from '@tiptap/core';
import { EditorContent, NodeViewWrapper, ReactNodeViewRenderer, useEditor, type NodeViewProps } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import { TaskItem, TaskList } from '@tiptap/extension-list';
import { TableKit } from '@tiptap/extension-table';
import { Details, DetailsContent, DetailsSummary } from '@tiptap/extension-details';
import { Mathematics } from '@tiptap/extension-mathematics';
import Image from '@tiptap/extension-image';
import Highlight from '@tiptap/extension-highlight';
import { useEffect, useMemo, useState } from 'react';
import { ExternalLink, FileText, Layers } from 'lucide-react';
import { findBlock, pageHref, parsePageHref, type DocNode } from '../core/doc';
import type { PageMeta } from '../core/types';
import { repos, useApp, wsId } from '../app/state';
import { translate, useT } from '../i18n';
import { cx, Input } from '../components/ui';
import { Bookmark, Callout, FileAttachment, imageNodeView, PageMention } from './nodes';
import { TableOfContents } from './table-of-contents';
import { Diagram } from './diagram';
import { Footnote } from './footnote';
import { Canvas } from './canvas';
import { BlockId } from './block-id';
import { Column, Columns } from './columns';
import { Comment } from './comments';

/**
 * A block that shows another page's content live inside the current page (a
 * "transclusion"). The embedded copy is read-only; edits happen on the source page
 * and appear everywhere it is embedded. Embeds inside an embedded page are shown as
 * links rather than expanded, so cycles (A embeds B embeds A) cannot recurse.
 */

declare module '@tiptap/core' {
  interface Commands<ReturnType> {
    pageEmbed: { setPageEmbed: (attrs?: { id?: string | null; label?: string }) => ReturnType };
  }
}

const embedAttributes = () => ({
  id: { default: null as string | null, parseHTML: (el: HTMLElement) => el.getAttribute('data-id'), renderHTML: (a: Record<string, unknown>) => (a.id ? { 'data-id': a.id } : {}) },
  label: { default: '', parseHTML: (el: HTMLElement) => el.textContent?.trim() ?? '', renderHTML: () => ({}) },
  /** Embed only this block of the page (a block reference). */
  block: { default: null as string | null, parseHTML: (el: HTMLElement) => el.getAttribute('data-block') || null, renderHTML: (a: Record<string, unknown>) => (a.block ? { 'data-block': a.block } : {}) },
});

const embedBase = {
  name: 'pageEmbed',
  group: 'block',
  atom: true,
  draggable: true,
  selectable: true,
};

function renderEmbedHtml(node: { attrs: Record<string, unknown> }, HTMLAttributes: Record<string, unknown>) {
  const label = String(node.attrs.label || 'page');
  const id = node.attrs.id ? String(node.attrs.id) : '';
  return [
    'div',
    mergeAttributes(HTMLAttributes, { 'data-type': 'page-embed' }),
    id ? ['a', { href: pageHref(id, node.attrs.block ? String(node.attrs.block) : null) }, label] : label,
  ] as const;
}

function usePage(id: string | null) {
  const version = useApp((s) => s.version);
  const [page, setPage] = useState<{ meta: PageMeta | null; content: DocNode | null } | undefined>(undefined);
  useEffect(() => {
    if (!id) return setPage({ meta: null, content: null });
    let alive = true;
    void repos()
      .pages.get(id)
      .then((p) => {
        if (!alive) return;
        if (!p || p.deleted_at) return setPage({ meta: null, content: null });
        let content: DocNode | null = null;
        try {
          content = p.content_json ? (JSON.parse(p.content_json) as DocNode) : null;
        } catch {
          content = null;
        }
        setPage({ meta: p, content });
      });
    return () => {
      alive = false;
    };
  }, [id, version]);
  return page;
}

function pageTitle(p: PageMeta | null, fallback: string, lang: 'en' | 'tr') {
  if (!p) return fallback;
  return (p.icon ? p.icon + ' ' : '') + (p.title || translate(lang, 'common.untitled'));
}

// ---------------- Nested (read-only) view ----------------

function NestedEmbedView({ node }: NodeViewProps) {
  const t = useT();
  const id = node.attrs.id ? String(node.attrs.id) : null;
  return (
    <NodeViewWrapper data-type="page-embed" className="my-1">
      <button
        contentEditable={false}
        className="inline-flex items-center gap-1.5 rounded border border-line px-2 py-0.5 text-sm text-muted hover:bg-hover"
        onClick={() => id && useApp.getState().navigate({ name: 'page', id })}
      >
        <Layers className="size-3.5" /> {String(node.attrs.label || t('embed.untitled'))}
      </button>
    </NodeViewWrapper>
  );
}

/** Embed node used inside an embedded page: shows a link instead of expanding again. */
const NestedPageEmbed = Node.create({
  ...embedBase,
  addAttributes: embedAttributes,
  parseHTML: () => [{ tag: 'div[data-type="page-embed"]' }],
  renderHTML: ({ node, HTMLAttributes }) => renderEmbedHtml(node, HTMLAttributes) as never,
  addNodeView: () => ReactNodeViewRenderer(NestedEmbedView),
});

const READ_ONLY_EXTENSIONS = () => [
  StarterKit.configure({ link: { openOnClick: false, protocols: ['noesis'] } }),
  TaskList,
  TaskItem.configure({ nested: true }),
  TableKit,
  Details.configure({ persist: true, HTMLAttributes: { class: 'details' } }),
  DetailsSummary,
  DetailsContent,
  Mathematics.configure({ katexOptions: { throwOnError: false } }),
  Image.extend({ addNodeView: imageNodeView }),
  Highlight,
  Callout,
  PageMention,
  Bookmark,
  FileAttachment,
  TableOfContents,
  NestedPageEmbed,
  Diagram,
  Footnote,
  Canvas,
  BlockId,
  Columns,
  Column,
  Comment,
];

function EmbeddedContent({ content }: { content: DocNode }) {
  const extensions = useMemo(READ_ONLY_EXTENSIONS, []);
  const editor = useEditor({
    extensions,
    content: content as never,
    editable: false,
    editorProps: {
      attributes: { class: 'noesis-editor noesis-embed' },
      handleClickOn: (_view, _pos, _node, _nodePos, event) => {
        const a = (event.target as HTMLElement).closest('a');
        const href = a?.getAttribute('href') ?? '';
        const target = parsePageHref(href);
        if (target) {
          useApp.getState().navigate({ name: 'page', id: target.id, ...(target.blockId ? { blockId: target.blockId } : {}) });
          return true;
        }
        return false;
      },
    },
  });
  useEffect(() => {
    if (editor && !editor.isDestroyed) editor.commands.setContent(content as never, { emitUpdate: false });
  }, [editor, content]);
  return <EditorContent editor={editor} />;
}

// ---------------- Picker for an empty embed ----------------

function EmbedPicker({ hostPageId, onPick }: { hostPageId: string | null; onPick: (p: PageMeta) => void }) {
  const t = useT();
  const [q, setQ] = useState('');
  const [pages, setPages] = useState<PageMeta[]>([]);
  useEffect(() => {
    void repos()
      .pages.listTree(wsId())
      .then((all) => setPages(all.filter((p) => p.kind === 'page' && p.id !== hostPageId)));
  }, [hostPageId]);
  const matches = embedCandidates(pages, q).slice(0, 8);
  return (
    <div className="space-y-2">
      <Input autoFocus placeholder={t('embed.search')} value={q} onChange={(e) => setQ(e.target.value)} aria-label={t('embed.search')} />
      <div className="max-h-56 overflow-auto">
        {matches.map((p) => (
          <button key={p.id} className="flex w-full items-center gap-2 rounded px-2 py-1 text-left text-sm hover:bg-hover" onClick={() => onPick(p)}>
            <span>{p.icon ?? <FileText className="size-4 text-muted" />}</span>
            <span className="truncate">{p.title || t('common.untitled')}</span>
          </button>
        ))}
        {!matches.length ? <div className="px-2 py-1 text-sm text-faint">{t('editor.slash.empty')}</div> : null}
      </div>
    </div>
  );
}

/** Pages that match a picker query, best title matches first. Exported for tests. */
export function embedCandidates<T extends { title: string | null }>(pages: T[], query: string): T[] {
  const q = query.trim().toLocaleLowerCase();
  if (!q) return pages;
  const scored = pages
    .map((p) => {
      const title = (p.title || '').toLocaleLowerCase();
      const at = title.indexOf(q);
      return { p, at };
    })
    .filter((x) => x.at >= 0);
  scored.sort((a, b) => (a.at === 0 ? 0 : 1) - (b.at === 0 ? 0 : 1) || (a.p.title || '').length - (b.p.title || '').length);
  return scored.map((x) => x.p);
}

// ---------------- Top-level view ----------------

function PageEmbedView({ node, updateAttributes, editor, selected, deleteNode }: NodeViewProps) {
  const t = useT();
  const lang = useApp((s) => s.lang);
  const id = node.attrs.id ? String(node.attrs.id) : null;
  const page = usePage(id);
  const hostPageId = (editor.storage as unknown as Record<string, { hostPageId?: string | null }>).pageEmbed?.hostPageId ?? null;
  const title = pageTitle(page?.meta ?? null, String(node.attrs.label || t('embed.untitled')), lang);
  const blockId = node.attrs.block ? String(node.attrs.block) : null;
  const block = blockId && page?.content ? findBlock(page.content, blockId) : null;

  useEffect(() => {
    // Keep the stored label in step with the source title (used by exports and search).
    if (editor.isEditable && page?.meta && page.meta.title && page.meta.title !== node.attrs.label) updateAttributes({ label: page.meta.title });
  }, [page?.meta, node.attrs.label, editor.isEditable, updateAttributes]);

  return (
    <NodeViewWrapper data-type="page-embed" className="my-3">
      <div contentEditable={false} className={cx('rounded-lg border border-line bg-elevated', selected && 'ring-2 ring-accent')}>
        <div className="flex items-center gap-2 border-b border-line px-3 py-1.5 text-xs text-muted">
          <Layers className="size-3.5" />
          <span className="truncate font-medium">{id ? (blockId ? t('embed.blockOf', { title }) : title) : t('embed.choose')}</span>
          <span className="flex-1" />
          {id && page?.meta ? (
            <button className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 hover:bg-hover" onClick={() => useApp.getState().navigate({ name: 'page', id, ...(blockId ? { blockId } : {}) })}>
              <ExternalLink className="size-3.5" /> {t('embed.open')}
            </button>
          ) : null}
          {editor.isEditable && id ? (
            <button className="rounded px-1.5 py-0.5 hover:bg-hover" onClick={() => updateAttributes({ id: null, label: '', block: null })}>
              {t('embed.change')}
            </button>
          ) : null}
          {editor.isEditable ? (
            <button className="rounded px-1.5 py-0.5 hover:bg-hover" onClick={() => deleteNode()}>
              {t('common.delete')}
            </button>
          ) : null}
        </div>
        <div className="px-4 py-2">
          {!id ? (
            editor.isEditable ? (
              <EmbedPicker hostPageId={hostPageId} onPick={(p) => updateAttributes({ id: p.id, label: p.title || '' })} />
            ) : (
              <div className="text-sm text-faint">{t('embed.choose')}</div>
            )
          ) : page === undefined ? (
            <div className="skeleton h-10 w-full" />
          ) : !page.meta ? (
            <div className="text-sm text-faint">{t('embed.missing')}</div>
          ) : id === hostPageId ? (
            <div className="text-sm text-faint">{t('embed.self')}</div>
          ) : blockId ? (
            block ? <EmbeddedContent content={{ type: 'doc', content: [block] }} /> : <div className="text-sm text-faint">{t('embed.blockMissing')}</div>
          ) : page.content ? (
            <EmbeddedContent content={page.content} />
          ) : (
            <div className="text-sm text-faint">{t('embed.empty')}</div>
          )}
        </div>
      </div>
    </NodeViewWrapper>
  );
}

/** Embed node for the main editor (and the schema used for conversions). */
export const PageEmbed = Node.create<{ hostPageId: string | null }, { hostPageId: string | null }>({
  ...embedBase,
  addOptions() {
    return { hostPageId: null };
  },
  addStorage() {
    return { hostPageId: this.options.hostPageId };
  },
  addAttributes: embedAttributes,
  parseHTML: () => [{ tag: 'div[data-type="page-embed"]' }],
  renderHTML: ({ node, HTMLAttributes }) => renderEmbedHtml(node, HTMLAttributes) as never,
  renderText: ({ node }) => `![[${String(node.attrs.label || 'page')}]]`,
  addNodeView() {
    return ReactNodeViewRenderer(PageEmbedView);
  },
  addCommands() {
    return {
      setPageEmbed:
        (attrs = {}) =>
        ({ commands }) =>
          commands.insertContent({ type: this.name, attrs: { id: attrs.id ?? null, label: attrs.label ?? '' } }),
    };
  },
});
