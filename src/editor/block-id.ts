import { Extension } from '@tiptap/core';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';

/** Briefly highlights the block a block link pointed to. Meta: the block id, or null to clear. */
export const blockHighlightKey = new PluginKey<string | null>('blockHighlight');

/**
 * Stable ids for blocks that someone links to or embeds. Blocks get an id only when
 * it is needed (Copy link to block / Copy block embed), so ordinary pages stay clean.
 * Copies of a block (duplicate, copy-paste) lose the id, keeping ids unique.
 */

export const BLOCK_ID_TYPES = [
  'paragraph', 'heading', 'blockquote', 'codeBlock', 'callout', 'listItem', 'taskItem', 'bulletList', 'orderedList', 'taskList',
  'table', 'details', 'image', 'blockMath', 'diagram', 'canvas', 'bookmark', 'fileAttachment',
];

export function newBlockId(): string {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let id = '';
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  for (const b of bytes) id += chars[b % chars.length];
  return id;
}

export const BlockId = Extension.create({
  name: 'blockId',
  addGlobalAttributes() {
    return [
      {
        types: BLOCK_ID_TYPES,
        attributes: {
          blockId: {
            default: null,
            keepOnSplit: false,
            parseHTML: (el) => (el as HTMLElement).getAttribute('data-block-id') || null,
            renderHTML: (attrs) => (attrs.blockId ? { 'data-block-id': attrs.blockId } : {}),
          },
        },
      },
    ];
  },
  addProseMirrorPlugins() {
    return [
      new Plugin<string | null>({
        key: blockHighlightKey,
        state: {
          init: () => null,
          apply: (tr, value) => {
            const meta = tr.getMeta(blockHighlightKey) as string | null | undefined;
            return meta === undefined ? value : meta;
          },
        },
        props: {
          decorations: (state) => {
            const id = blockHighlightKey.getState(state);
            if (!id) return null;
            let found: Decoration | null = null;
            state.doc.descendants((node, pos) => {
              if (found) return false;
              if (node.attrs?.blockId === id) found = Decoration.node(pos, pos + node.nodeSize, { class: 'noesis-block-target' });
              return !found;
            });
            return found ? DecorationSet.create(state.doc, [found]) : null;
          },
        },
      }),
      new Plugin({
        key: new PluginKey('blockIdUnique'),
        appendTransaction: (trs, _old, state) => {
          if (!trs.some((tr) => tr.docChanged)) return null;
          const seen = new Set<string>();
          let tr = state.tr;
          let changed = false;
          state.doc.descendants((node, pos) => {
            const id = node.attrs?.blockId as string | null | undefined;
            if (!id) return;
            if (seen.has(id)) {
              tr = tr.setNodeMarkup(pos, undefined, { ...node.attrs, blockId: null });
              changed = true;
            } else seen.add(id);
          });
          return changed ? tr.setMeta('addToHistory', false) : null;
        },
      }),
    ];
  },
});
