// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { extractDoc, findBlock, pageHref, parsePageHref, type DocNode } from '../../src/core/doc';
import { rewriteDocPageLinks } from '../../src/core/duplicates';
import { BlockId, newBlockId } from '../../src/editor/block-id';
import { docToHtml, htmlToDoc } from '../../src/editor/serialize';
import { htmlToMarkdown } from '../../src/editor/markdown';

describe('block links', () => {
  it('parse and build page hrefs with and without a block', () => {
    expect(parsePageHref('noesis://page/p1#b2')).toEqual({ id: 'p1', blockId: 'b2' });
    expect(parsePageHref('noesis://page/p1')).toEqual({ id: 'p1', blockId: null });
    expect(parsePageHref('noesis://page/p1#')).toEqual({ id: 'p1', blockId: null });
    expect(parsePageHref('https://example.com')).toBeNull();
    expect(pageHref('p1', 'b2')).toBe('noesis://page/p1#b2');
    expect(newBlockId()).toMatch(/^[a-z0-9]{8}$/);
  });

  const doc: DocNode = {
    type: 'doc',
    content: [
      { type: 'paragraph', content: [{ type: 'text', text: 'See ', marks: [] }, { type: 'text', text: 'that point', marks: [{ type: 'link', attrs: { href: 'noesis://page/p1#abc' } }] }] },
      { type: 'pageEmbed', attrs: { id: 'p2', label: 'Notes', block: 'xyz' } },
    ],
  };

  it('count as links to the page, and merges keep the block', () => {
    expect(extractDoc(doc).linkedPageIds.sort()).toEqual(['p1', 'p2']);
    const { doc: out } = rewriteDocPageLinks(doc, new Map([['p1', 'p9'], ['p2', 'p8']]));
    expect(out.content?.[0].content?.[1].marks?.[0].attrs?.href).toBe('noesis://page/p9#abc');
    expect(out.content?.[1].attrs).toMatchObject({ id: 'p8', block: 'xyz' });
  });

  it('block embeds survive HTML and export to Markdown with the block', () => {
    const html = docToHtml(doc);
    expect(html).toContain('data-block="xyz"');
    expect(htmlToDoc(html).content?.[1].attrs).toMatchObject({ id: 'p2', block: 'xyz' });
    expect(htmlToMarkdown(html)).toContain('![[Notes#^xyz]](noesis://page/p2#xyz)');
  });

  it('find a block anywhere in a document', () => {
    const d: DocNode = { type: 'doc', content: [{ type: 'bulletList', content: [{ type: 'listItem', attrs: { blockId: 'li1' }, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'deep' }] }] }] }] };
    expect(findBlock(d, 'li1')?.type).toBe('listItem');
    expect(findBlock(d, 'nope')).toBeNull();
  });
});

describe('block ids in the editor', () => {
  it('are kept through HTML and made unique when a block is copied', () => {
    const editor = new Editor({ extensions: [StarterKit, BlockId], content: '<p data-block-id="aaa">One</p><p>Two</p>' });
    expect(editor.getJSON().content?.[0].attrs?.blockId).toBe('aaa');
    expect(editor.getHTML()).toContain('data-block-id="aaa"');
    // Duplicate the first paragraph: the copy must not keep the id.
    editor.commands.insertContentAt(editor.state.doc.content.size, { type: 'paragraph', attrs: { blockId: 'aaa' }, content: [{ type: 'text', text: 'Copy' }] });
    const ids = (editor.getJSON().content ?? []).map((n) => n.attrs?.blockId ?? null);
    expect(ids.filter((x) => x === 'aaa')).toHaveLength(1);
    // Splitting a block does not copy its id to the new half.
    editor.commands.setTextSelection(3);
    editor.commands.splitBlock();
    expect((editor.getJSON().content ?? []).filter((n) => n.attrs?.blockId === 'aaa')).toHaveLength(1);
    editor.destroy();
  });
});
