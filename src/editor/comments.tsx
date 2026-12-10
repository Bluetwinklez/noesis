import { Mark, mergeAttributes, type Editor } from '@tiptap/core';
import { useEffect, useState } from 'react';
import { Check, MessageSquare, RotateCcw, Trash2 } from 'lucide-react';
import type { DocNode } from '../core/doc';
import { useT } from '../i18n';
import { Button, cx, Textarea } from '../components/ui';

/**
 * Comments: notes attached to a stretch of text (a mark), kept inside the page so they
 * travel with backups and sync. Comments can be resolved (kept but hidden from the
 * highlight) or deleted (the text stays, the comment goes).
 */

declare module '@tiptap/core' {
  interface Commands<ReturnType> {
    comment: {
      addComment: (text: string) => ReturnType;
      updateComment: (id: string, patch: { text?: string; resolved?: boolean }) => ReturnType;
      removeComment: (id: string) => ReturnType;
    };
  }
}

export interface CommentInfo {
  id: string;
  text: string;
  resolved: boolean;
  created: number;
  /** The commented text. */
  quote: string;
  /** Document position of the first commented character (for scrolling). */
  from: number;
}

export const newCommentId = () => `cm${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;

/** Comments of a stored document in reading order (pure, for exports and tests). */
export function collectComments(doc: DocNode | null | undefined): Omit<CommentInfo, 'from'>[] {
  const byId = new Map<string, Omit<CommentInfo, 'from'>>();
  const walk = (n: DocNode) => {
    for (const m of n.marks ?? []) {
      if (m.type !== 'comment' || typeof m.attrs?.id !== 'string') continue;
      const id = m.attrs.id;
      const cur = byId.get(id);
      if (cur) cur.quote += n.text ?? '';
      else byId.set(id, { id, text: String(m.attrs.text ?? ''), resolved: m.attrs.resolved === true, created: Number(m.attrs.created ?? 0), quote: n.text ?? '' });
    }
    for (const c of n.content ?? []) walk(c);
  };
  if (doc) walk(doc);
  return [...byId.values()];
}

function editorComments(editor: Editor): CommentInfo[] {
  const byId = new Map<string, CommentInfo>();
  editor.state.doc.descendants((node, pos) => {
    if (!node.isText) return;
    for (const m of node.marks) {
      if (m.type.name !== 'comment') continue;
      const id = String(m.attrs.id);
      const cur = byId.get(id);
      if (cur) cur.quote += node.text ?? '';
      else byId.set(id, { id, text: String(m.attrs.text ?? ''), resolved: m.attrs.resolved === true, created: Number(m.attrs.created ?? 0), quote: node.text ?? '', from: pos });
    }
  });
  return [...byId.values()];
}

/** Ranges covered by a comment id. */
function rangesOf(editor: Editor, id: string): { from: number; to: number; mark: import('@tiptap/pm/model').Mark }[] {
  const out: { from: number; to: number; mark: import('@tiptap/pm/model').Mark }[] = [];
  editor.state.doc.descendants((node, pos) => {
    if (!node.isText) return;
    const mark = node.marks.find((m) => m.type.name === 'comment' && m.attrs.id === id);
    if (mark) out.push({ from: pos, to: pos + node.nodeSize, mark });
  });
  return out;
}

export const Comment = Mark.create({
  name: 'comment',
  inclusive: false,
  excludes: '',
  addAttributes() {
    return {
      id: { default: null, parseHTML: (el) => el.getAttribute('data-comment-id'), renderHTML: (a) => ({ 'data-comment-id': a.id }) },
      text: { default: '', parseHTML: (el) => el.getAttribute('data-comment') ?? '', renderHTML: (a) => ({ 'data-comment': a.text }) },
      resolved: { default: false, parseHTML: (el) => el.getAttribute('data-resolved') === 'true', renderHTML: (a) => (a.resolved ? { 'data-resolved': 'true' } : {}) },
      created: { default: 0, parseHTML: (el) => Number(el.getAttribute('data-created') ?? 0), renderHTML: (a) => (a.created ? { 'data-created': String(a.created) } : {}) },
    };
  },
  parseHTML: () => [{ tag: 'span[data-comment-id]' }],
  renderHTML: ({ mark, HTMLAttributes }) => ['span', mergeAttributes(HTMLAttributes, { class: 'noesis-comment', title: String(mark.attrs.text ?? '') }), 0],
  addCommands() {
    return {
      addComment:
        (text) =>
        ({ commands, state }) =>
          !state.selection.empty && commands.setMark(this.name, { id: newCommentId(), text, resolved: false, created: Date.now() }),
      updateComment:
        (id, patch) =>
        ({ tr, dispatch, editor }) => {
          const ranges = rangesOf(editor, id);
          if (!ranges.length) return false;
          if (dispatch) {
            for (const r of ranges) {
              tr.removeMark(r.from, r.to, r.mark);
              tr.addMark(r.from, r.to, r.mark.type.create({ ...r.mark.attrs, ...patch }));
            }
          }
          return true;
        },
      removeComment:
        (id) =>
        ({ tr, dispatch, editor }) => {
          const ranges = rangesOf(editor, id);
          if (!ranges.length) return false;
          if (dispatch) for (const r of ranges) tr.removeMark(r.from, r.to, r.mark);
          return true;
        },
    };
  },
});

function CommentCard({ editor, c }: { editor: Editor; c: CommentInfo }) {
  const t = useT();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(c.text);
  return (
    <li className={cx('rounded-lg border border-line bg-elevated p-2.5', c.resolved && 'opacity-60')} data-comment={c.id}>
      <button
        className="mb-1 block w-full truncate text-left text-xs italic text-muted hover:text-fg"
        onClick={() => {
          editor.chain().focus().setTextSelection(c.from).scrollIntoView().run();
        }}
      >
        “{c.quote.slice(0, 80)}”
      </button>
      {editing ? (
        <div className="space-y-1.5">
          <Textarea rows={3} value={draft} aria-label={t('comment.text')} onChange={(e) => setDraft(e.target.value)} />
          <div className="flex gap-1.5">
            <Button
              size="sm"
              variant="primary"
              onClick={() => {
                editor.commands.updateComment(c.id, { text: draft.trim() });
                setEditing(false);
              }}
            >
              {t('common.save')}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setEditing(false)}>
              {t('common.cancel')}
            </Button>
          </div>
        </div>
      ) : (
        <p className="whitespace-pre-wrap text-sm" onDoubleClick={() => editor.isEditable && setEditing(true)}>
          {c.text}
        </p>
      )}
      {editor.isEditable && !editing ? (
        <div className="mt-1.5 flex gap-1 text-xs">
          <button className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-muted hover:bg-hover" onClick={() => editor.commands.updateComment(c.id, { resolved: !c.resolved })}>
            {c.resolved ? <RotateCcw className="size-3" /> : <Check className="size-3" />} {c.resolved ? t('comment.reopen') : t('comment.resolve')}
          </button>
          <button className="rounded px-1.5 py-0.5 text-muted hover:bg-hover" onClick={() => setEditing(true)}>
            {t('common.edit')}
          </button>
          <button className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-muted hover:bg-hover" onClick={() => editor.commands.removeComment(c.id)}>
            <Trash2 className="size-3" /> {t('common.delete')}
          </button>
        </div>
      ) : null}
    </li>
  );
}

/** The page's comments, listed under the editor and kept up to date while typing. */
export function CommentList({ editor }: { editor: Editor | null }) {
  const t = useT();
  const [comments, setComments] = useState<CommentInfo[]>([]);
  const [showResolved, setShowResolved] = useState(false);
  useEffect(() => {
    if (!editor) return;
    const update = () => setComments(editorComments(editor));
    update();
    editor.on('update', update);
    return () => {
      editor.off('update', update);
    };
  }, [editor]);
  if (!editor || !comments.length) return null;
  const open = comments.filter((c) => !c.resolved);
  const resolved = comments.filter((c) => c.resolved);
  return (
    <section aria-label={t('comment.list')} className="mt-6">
      <div className="mb-2 flex items-center gap-2 text-xs font-semibold uppercase tracking-wide text-faint">
        <MessageSquare className="size-3.5" /> {t('comment.list')} · {open.length}
        {resolved.length ? (
          <button className="ml-auto font-normal normal-case tracking-normal text-muted hover:text-fg" onClick={() => setShowResolved((s) => !s)}>
            {showResolved ? t('comment.hideResolved') : t('comment.showResolved', { n: resolved.length })}
          </button>
        ) : null}
      </div>
      <ul className="space-y-2">
        {(showResolved ? comments : open).map((c) => (
          <CommentCard key={c.id} editor={editor} c={c} />
        ))}
      </ul>
    </section>
  );
}
