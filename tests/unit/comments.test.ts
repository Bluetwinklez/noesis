// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { collectComments, Comment } from '../../src/editor/comments';
import { docToHtml, htmlToDoc } from '../../src/editor/serialize';
import { htmlToMarkdown } from '../../src/editor/markdown';
import { extractDoc } from '../../src/core/doc';

const make = () => new Editor({ extensions: [StarterKit, Comment], content: '<p>The quick brown fox jumps.</p>' });

describe('comments', () => {
  it('attach to the selection, can be edited, resolved and removed', () => {
    const e = make();
    e.commands.setTextSelection({ from: 5, to: 16 });
    expect(e.commands.addComment('Which fox?')).toBe(true);
    let [c] = collectComments(e.getJSON());
    expect(c).toMatchObject({ text: 'Which fox?', resolved: false, quote: 'quick brown' });
    e.commands.updateComment(c.id, { text: 'Red fox?' });
    e.commands.updateComment(c.id, { resolved: true });
    [c] = collectComments(e.getJSON());
    expect(c).toMatchObject({ text: 'Red fox?', resolved: true });
    expect(e.commands.removeComment(c.id)).toBe(true);
    expect(collectComments(e.getJSON())).toEqual([]);
    expect(e.getText()).toBe('The quick brown fox jumps.');
    expect(e.commands.removeComment('missing')).toBe(false);
    e.destroy();
  });

  it('cannot be added to an empty selection', () => {
    const e = make();
    e.commands.setTextSelection(4);
    expect(e.commands.addComment('x')).toBe(false);
    e.destroy();
  });

  it('survive HTML, are searchable once, and leave Markdown with just the text', () => {
    const e = make();
    e.commands.setTextSelection({ from: 5, to: 10 });
    e.commands.addComment('Note <A> & "B"');
    const doc = e.getJSON();
    const html = docToHtml(doc as never);
    expect(html).not.toContain('"B""');
    expect(html).toMatch(/data-comment="Note (&lt;|<)A(&gt;|>) &amp; &quot;B&quot;"/);
    expect(collectComments(htmlToDoc(html))[0]).toMatchObject({ text: 'Note <A> & "B"', quote: 'quick' });
    expect(extractDoc(doc as never).text.match(/Note <A>/g)).toHaveLength(1);
    expect(htmlToMarkdown(html).trim()).toBe('The quick brown fox jumps.');
    e.destroy();
  });
});
