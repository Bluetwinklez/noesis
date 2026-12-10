import { mergeAttributes, Node } from '@tiptap/core';
import type { Node as PMNode } from '@tiptap/pm/model';
import { TextSelection } from '@tiptap/pm/state';
import type { DocNode } from '../core/doc';

/**
 * Side-by-side columns: a `columns` block holding 2–4 `column` blocks, each with any
 * blocks inside. On narrow windows (and when printing) the columns stack.
 */

declare module '@tiptap/core' {
  interface Commands<ReturnType> {
    columns: {
      insertColumns: (count?: number) => ReturnType;
      /** Adds a column after the one holding the cursor (max 4). */
      addColumn: () => ReturnType;
      /** Removes the column holding the cursor; with two columns, the blocks of both stay, one after the other. */
      removeColumn: () => ReturnType;
    };
  }
}

export const MIN_COLUMNS = 2;
export const MAX_COLUMNS = 4;

const emptyColumn = () => ({ type: 'column', content: [{ type: 'paragraph' }] });

/** Blocks of a columns layout in reading order (column by column), for exports. */
export function flattenColumns(node: DocNode): DocNode[] {
  return (node.content ?? []).flatMap((col) => col.content ?? []);
}

export const Column = Node.create({
  name: 'column',
  content: 'block+',
  isolating: true,
  defining: true,
  parseHTML: () => [{ tag: 'div[data-type="column"]' }],
  renderHTML: ({ HTMLAttributes }) => ['div', mergeAttributes(HTMLAttributes, { 'data-type': 'column', class: 'noesis-column' }), 0],
});

export const Columns = Node.create({
  name: 'columns',
  group: 'block',
  content: 'column{2,4}',
  defining: true,
  isolating: true,
  parseHTML: () => [{ tag: 'div[data-type="columns"]' }],
  renderHTML: ({ node, HTMLAttributes }) => [
    'div',
    mergeAttributes(HTMLAttributes, { 'data-type': 'columns', class: 'noesis-columns', style: `--noesis-cols:${node.childCount}` }),
    0,
  ],
  addCommands() {
    return {
      insertColumns:
        (count = 2) =>
        ({ state, tr, dispatch }) => {
          const n = Math.min(MAX_COLUMNS, Math.max(MIN_COLUMNS, Math.round(count)));
          const node = state.schema.nodeFromJSON({ type: 'columns', content: Array.from({ length: n }, emptyColumn) });
          if (dispatch) {
            const from = tr.selection.from;
            tr.replaceSelectionWith(node);
            let at = -1;
            tr.doc.nodesBetween(Math.max(0, from - 2), Math.min(tr.doc.content.size, from + node.nodeSize + 2), (child, pos) => {
              if (at < 0 && child.type.name === 'columns') at = pos;
            });
            // Cursor into the first column's first paragraph.
            if (at >= 0) tr.setSelection(TextSelection.near(tr.doc.resolve(at + 3)));
            tr.scrollIntoView();
          }
          return true;
        },
      addColumn:
        () =>
        ({ state, dispatch }) => {
          const { $from } = state.selection;
          for (let d = $from.depth; d > 0; d--) {
            if ($from.node(d).type.name !== 'column') continue;
            if ($from.node(d - 1).childCount >= MAX_COLUMNS) return false;
            if (dispatch) {
              const at = $from.after(d);
              const tr = state.tr.insert(at, state.schema.nodeFromJSON(emptyColumn()));
              tr.setSelection(TextSelection.near(tr.doc.resolve(at + 2)));
              dispatch(tr.scrollIntoView());
            }
            return true;
          }
          return false;
        },
      removeColumn:
        () =>
        ({ state, dispatch }) => {
          const { $from } = state.selection;
          for (let d = $from.depth; d > 0; d--) {
            if ($from.node(d).type.name !== 'column') continue;
            const layout = $from.node(d - 1);
            if (!dispatch) return true;
            if (layout.childCount > MIN_COLUMNS) {
              const start = $from.before(d);
              const tr = state.tr.delete(start, $from.after(d));
              // Keep the cursor in the layout: end of the column before, or start of the next one.
              tr.setSelection(TextSelection.near(tr.doc.resolve(start > $from.before(d - 1) + 1 ? start - 1 : start + 1), start > $from.before(d - 1) + 1 ? -1 : 1));
              dispatch(tr.scrollIntoView());
            } else {
              const blocks: PMNode[] = [];
              layout.forEach((col) => col.forEach((b) => void blocks.push(b)));
              dispatch(state.tr.replaceWith($from.before(d - 1), $from.after(d - 1), blocks).scrollIntoView());
            }
            return true;
          }
          return false;
        },
    };
  },
});
