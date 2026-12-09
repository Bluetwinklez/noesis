import { mergeAttributes, Node, type Editor } from '@tiptap/core';
import { NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from '@tiptap/react';
import { useEffect, useRef, useState } from 'react';
import type { DocNode } from '../core/doc';
import { useT } from '../i18n';
import { Popover, Textarea, Button } from '../components/ui';

/**
 * Footnotes: an inline marker that holds its note text. Markers are numbered in
 * document order (by CSS counters on screen, by `collectFootnotes` for exports),
 * and the notes are listed under the page.
 */

declare module '@tiptap/core' {
  interface Commands<ReturnType> {
    footnote: { insertFootnote: (text?: string) => ReturnType };
  }
}

/** Numbers each footnote node object of `doc` in document order (for exporters). */
export function numberFootnotes(doc: DocNode | null | undefined): WeakMap<DocNode, number> {
  const map = new WeakMap<DocNode, number>();
  let n = 0;
  const walk = (node: DocNode) => {
    if (node.type === 'footnote') map.set(node, ++n);
    for (const c of node.content ?? []) walk(c);
  };
  if (doc) walk(doc);
  return map;
}

const FOOTNOTE_SUP = /<sup\b((?:[^>"]|"[^"]*")*\bdata-type="footnote"(?:[^>"]|"[^"]*")*)>[\s\S]*?<\/sup>/g;

/**
 * Numbers footnote markers in editor/serialized HTML and lists the notes at the end,
 * for standalone HTML export and printing. The note text comes from the (already
 * escaped) data-text attribute.
 */
export function withFootnotes(html: string): string {
  const notes: string[] = [];
  const out = html.replace(FOOTNOTE_SUP, (_m, attrs: string) => {
    const raw = /\bdata-text="([^"]*)"/.exec(attrs)?.[1] ?? '';
    // Attribute values may hold a literal "<" or ">"; escape them for use as text.
    notes.push(raw.replace(/</g, '&lt;').replace(/>/g, '&gt;'));
    const n = notes.length;
    return `<sup data-type="footnote" data-text="${raw}" id="fnref-${n}"><a href="#fn-${n}">${n}</a></sup>`;
  });
  if (!notes.length) return html;
  return `${out}\n<section data-type="footnotes"><hr><ol>${notes.map((t, i) => `<li id="fn-${i + 1}">${t}</li>`).join('')}</ol></section>`;
}

/** Footnote texts in document order. */
export function collectFootnotes(doc: DocNode | null | undefined): string[] {
  const out: string[] = [];
  const walk = (n: DocNode) => {
    if (n.type === 'footnote') out.push(String(n.attrs?.text ?? ''));
    for (const c of n.content ?? []) walk(c);
  };
  if (doc) walk(doc);
  return out;
}

function FootnoteView({ node, updateAttributes, editor, getPos, deleteNode }: NodeViewProps) {
  const t = useT();
  const text = String(node.attrs.text ?? '');
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const [draft, setDraft] = useState(text);
  const [number, setNumber] = useState(0);
  const ref = useRef<HTMLElement>(null);

  // Number = position among footnotes in the document; recomputed on every transaction.
  useEffect(() => {
    const compute = () => {
      const pos = typeof getPos === 'function' ? getPos() : undefined;
      if (pos === undefined) return;
      let n = 0;
      editor.state.doc.descendants((child, p) => {
        if (child.type.name === 'footnote' && p <= pos) n++;
        return p <= pos;
      });
      setNumber(n);
    };
    compute();
    editor.on('update', compute);
    return () => {
      editor.off('update', compute);
    };
  }, [editor, getPos]);

  // A freshly inserted, empty footnote opens for typing.
  useEffect(() => {
    if (!text && editor.isEditable && ref.current) setAnchor(ref.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const close = () => {
    if (draft !== text) updateAttributes({ text: draft });
    setAnchor(null);
  };

  return (
    <NodeViewWrapper as="span" data-type="footnote" className="noesis-footnote">
      <sup
        ref={ref}
        role="button"
        tabIndex={0}
        aria-label={t('footnote.label', { n: number })}
        title={text}
        className="cursor-pointer px-0.5 font-semibold text-accent"
        onClick={(e) => {
          setDraft(text);
          setAnchor(e.currentTarget);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            setDraft(text);
            setAnchor(e.currentTarget);
          }
        }}
      >
        [{number || '·'}]
      </sup>
      <Popover anchor={anchor} open={!!anchor} onClose={close}>
        <div className="w-80 space-y-2 p-2" onKeyDown={(e) => e.stopPropagation()}>
          {editor.isEditable ? (
            <>
              <Textarea
                autoFocus
                rows={3}
                value={draft}
                aria-label={t('footnote.text')}
                placeholder={t('footnote.placeholder')}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                    e.preventDefault();
                    close();
                  }
                }}
              />
              <div className="flex justify-between">
                <Button
                  size="sm"
                  variant="ghost"
                  className="text-danger"
                  onClick={() => {
                    setAnchor(null);
                    deleteNode();
                  }}
                >
                  {t('common.delete')}
                </Button>
                <Button size="sm" variant="primary" onClick={close}>
                  {t('common.done')}
                </Button>
              </div>
            </>
          ) : (
            <p className="text-sm">{text}</p>
          )}
        </div>
      </Popover>
    </NodeViewWrapper>
  );
}

export const Footnote = Node.create({
  name: 'footnote',
  group: 'inline',
  inline: true,
  atom: true,
  selectable: true,
  addAttributes() {
    return {
      text: { default: '', parseHTML: (el) => (el as HTMLElement).getAttribute('data-text') ?? '', renderHTML: (a) => ({ 'data-text': a.text }) },
    };
  },
  parseHTML() {
    return [{ tag: 'sup[data-type="footnote"]' }];
  },
  renderHTML({ HTMLAttributes }) {
    return ['sup', mergeAttributes(HTMLAttributes, { 'data-type': 'footnote' }), '*'];
  },
  renderText({ node }) {
    return ` (${String(node.attrs.text ?? '')})`;
  },
  addNodeView() {
    return ReactNodeViewRenderer(FootnoteView);
  },
  addKeyboardShortcuts() {
    return { 'Mod-Alt-f': () => this.editor.commands.insertFootnote() };
  },
  addCommands() {
    return {
      insertFootnote:
        (text = '') =>
        ({ commands }) =>
          commands.insertContent({ type: this.name, attrs: { text } }),
    };
  },
});

/** The page's footnotes, listed under the editor and kept up to date while typing. */
export function FootnoteList({ editor }: { editor: Editor | null }) {
  const t = useT();
  const [notes, setNotes] = useState<string[]>([]);
  useEffect(() => {
    if (!editor) return;
    const update = () => setNotes(collectFootnotes(editor.getJSON() as DocNode));
    update();
    editor.on('update', update);
    return () => {
      editor.off('update', update);
    };
  }, [editor]);
  if (!notes.length) return null;
  return (
    <section aria-label={t('footnote.list')} className="mt-6 border-t border-line pt-3 text-sm text-muted">
      <ol className="list-decimal space-y-1 pl-6">
        {notes.map((text, i) => (
          <li key={i}>{text || '…'}</li>
        ))}
      </ol>
    </section>
  );
}
