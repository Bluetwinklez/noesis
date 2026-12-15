import { useEffect, useReducer, useState, type ReactNode } from 'react';
import type { Editor } from '@tiptap/react';
import {
  Bold,
  Heading2,
  Image as ImageIcon,
  Italic,
  KeyboardOff,
  Link2,
  List,
  ListIndentDecrease,
  ListIndentIncrease,
  ListOrdered,
  ListTodo,
  Plus,
  Redo2,
  Undo2,
} from 'lucide-react';
import { useT } from '../../i18n';
import { cx } from '../ui';
import { reportError } from '../../app/services';

/**
 * How far the on-screen keyboard covers the bottom of the layout. Android shrinks the page for the
 * keyboard, so this stays 0 there; iOS lays the keyboard over the page, and the visual viewport
 * shows by how much.
 */
function useKeyboardInset(): number {
  const [inset, setInset] = useState(0);
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const update = () => setInset(Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop)));
    update();
    vv.addEventListener('resize', update);
    vv.addEventListener('scroll', update);
    return () => {
      vv.removeEventListener('resize', update);
      vv.removeEventListener('scroll', update);
    };
  }, []);
  return inset;
}

/** The list item type under the cursor, for indenting: a to-do item or a plain list item. */
function listItemType(editor: Editor): 'taskItem' | 'listItem' | null {
  if (editor.isActive('taskItem')) return 'taskItem';
  if (editor.isActive('listItem')) return 'listItem';
  return null;
}

/** Types `chars` to open one of the editor's menus ("/" for blocks, "[[" for notes), with a space first when the cursor follows a word. */
function typeTrigger(editor: Editor, chars: string) {
  const { $from } = editor.state.selection;
  const before = $from.parent.textBetween(Math.max(0, $from.parentOffset - 1), $from.parentOffset);
  editor
    .chain()
    .focus()
    .insertContent(before && !/\s/.test(before) ? ` ${chars}` : chars)
    .run();
}

/**
 * Formatting buttons above the phone keyboard while a note is being written: the slash menu, a link to another note, to-do,
 * bullet and numbered lists, a heading, bold, italic, indent and outdent, undo and redo, and a
 * button that puts the keyboard away. Buttons keep the editor's focus, so the keyboard stays up.
 */
export function KeyboardBar({ editor }: { editor: Editor }) {
  const t = useT();
  const inset = useKeyboardInset();
  // Re-render on every change so the active and disabled states follow the cursor.
  const [, refresh] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    editor.on('transaction', refresh);
    return () => {
      editor.off('transaction', refresh);
    };
  }, [editor]);

  const item = listItemType(editor);
  const run = (fn: (e: Editor) => void) => () => fn(editor);
  const buttons: { id: string; label: string; icon: ReactNode; onPress: () => void; active?: boolean; disabled?: boolean }[] = [
    { id: 'block', label: t('mobile.kb.block'), icon: <Plus className="size-5" />, onPress: run((e) => typeTrigger(e, '/')) },
    { id: 'link', label: t('mobile.kb.link'), icon: <Link2 className="size-5" />, onPress: run((e) => typeTrigger(e, '[[')) },
    {
      id: 'image',
      label: t('mobile.kb.photo'),
      icon: <ImageIcon className="size-5" />,
      // Loaded on press: the editor module is already there while a note is open.
      onPress: run((e) => void import('../../editor/Editor').then((m) => m.insertImage(e)).catch(reportError)),
    },
    {
      id: 'todo',
      label: t('editor.slash.todo'),
      icon: <ListTodo className="size-5" />,
      active: editor.isActive('taskList'),
      onPress: run((e) => e.chain().focus().toggleTaskList().run()),
    },
    {
      id: 'bullet',
      label: t('editor.slash.bullet'),
      icon: <List className="size-5" />,
      active: editor.isActive('bulletList'),
      onPress: run((e) => e.chain().focus().toggleBulletList().run()),
    },
    {
      id: 'numbered',
      label: t('editor.slash.numbered'),
      icon: <ListOrdered className="size-5" />,
      active: editor.isActive('orderedList'),
      onPress: run((e) => e.chain().focus().toggleOrderedList().run()),
    },
    {
      id: 'heading',
      label: t('editor.slash.h2'),
      icon: <Heading2 className="size-5" />,
      active: editor.isActive('heading', { level: 2 }),
      onPress: run((e) => e.chain().focus().toggleHeading({ level: 2 }).run()),
    },
    { id: 'bold', label: t('shortcut.bold'), icon: <Bold className="size-5" />, active: editor.isActive('bold'), onPress: run((e) => e.chain().focus().toggleBold().run()) },
    {
      id: 'italic',
      label: t('shortcut.italic'),
      icon: <Italic className="size-5" />,
      active: editor.isActive('italic'),
      onPress: run((e) => e.chain().focus().toggleItalic().run()),
    },
    {
      id: 'outdent',
      label: t('mobile.kb.outdent'),
      icon: <ListIndentDecrease className="size-5" />,
      disabled: !item || !editor.can().liftListItem(item),
      onPress: run((e) => item && e.chain().focus().liftListItem(item).run()),
    },
    {
      id: 'indent',
      label: t('mobile.kb.indent'),
      icon: <ListIndentIncrease className="size-5" />,
      disabled: !item || !editor.can().sinkListItem(item),
      onPress: run((e) => item && e.chain().focus().sinkListItem(item).run()),
    },
    { id: 'undo', label: t('shortcut.undo'), icon: <Undo2 className="size-5" />, disabled: !editor.can().undo(), onPress: run((e) => e.chain().focus().undo().run()) },
    { id: 'redo', label: t('shortcut.redo'), icon: <Redo2 className="size-5" />, disabled: !editor.can().redo(), onPress: run((e) => e.chain().focus().redo().run()) },
  ];

  return (
    <div
      role="toolbar"
      aria-label={t('mobile.kb.toolbar')}
      data-testid="keyboard-bar"
      className="flex shrink-0 items-stretch border-t border-line bg-elevated pb-[env(safe-area-inset-bottom)]"
      style={inset ? { transform: `translateY(-${inset}px)` } : undefined}
    >
      <div className="flex min-w-0 flex-1 overflow-x-auto">
        {buttons.map((b) => (
          <button
            key={b.id}
            type="button"
            aria-label={b.label}
            title={b.label}
            aria-pressed={b.active === undefined ? undefined : b.active}
            disabled={b.disabled}
            // Keep the editor focused so the keyboard does not drop between taps.
            onMouseDown={(e) => e.preventDefault()}
            onClick={b.onPress}
            className={cx('flex size-11 shrink-0 items-center justify-center disabled:opacity-35', b.active ? 'text-accent' : 'text-muted')}
          >
            {b.icon}
          </button>
        ))}
      </div>
      <button
        type="button"
        aria-label={t('mobile.kb.done')}
        title={t('mobile.kb.done')}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => editor.commands.blur()}
        className="flex size-11 shrink-0 items-center justify-center border-l border-line text-muted"
      >
        <KeyboardOff className="size-5" />
      </button>
    </div>
  );
}
