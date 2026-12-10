import { describe, expect, it } from 'vitest';
import JSZip from 'jszip';
import { docToDocx, wordComments } from '../../src/editor/docx';
import type { DocNode } from '../../src/core/doc';

const comment = (id: string, text: string, resolved = false) => ({ type: 'comment', attrs: { id, text, resolved, created: Date.UTC(2026, 11, 10) } });

const doc: DocNode = {
  type: 'doc',
  content: [
    {
      type: 'paragraph',
      content: [
        { type: 'text', text: 'Plain then ' },
        { type: 'text', text: 'commented', marks: [comment('c1', 'Check this <claim> & source')] },
        { type: 'text', text: ' and ' },
        { type: 'text', text: 'old note', marks: [comment('c2', 'Already handled', true)] },
        { type: 'text', text: ' and ' },
        { type: 'text', text: 'starts here', marks: [comment('c3', 'Spans two paragraphs')] },
      ],
    },
    { type: 'paragraph', content: [{ type: 'text', text: 'ends here', marks: [{ type: 'bold' }, comment('c3', 'Spans two paragraphs')] }, { type: 'text', text: ' after.' }] },
  ],
} as DocNode;

describe('comments in Word export', () => {
  it('maps open comments to one range each, first to last piece, and leaves resolved ones out', () => {
    const { comments, marks } = wordComments(doc);
    expect(comments.map((c) => c.text)).toEqual(['Check this <claim> & source', 'Spans two paragraphs']);
    const [p1, p2] = doc.content!;
    expect(marks.starts.get(p1.content![1])).toEqual([0]);
    expect(marks.ends.get(p1.content![1])).toEqual([0]);
    expect(marks.starts.get(p1.content![3])).toBeUndefined();
    expect(marks.starts.get(p1.content![5])).toEqual([1]);
    expect(marks.ends.get(p1.content![5])).toBeUndefined();
    expect(marks.ends.get(p2.content![0])).toEqual([1]);
    expect(wordComments(null).comments).toEqual([]);
  });

  it('writes Word comments around the commented text', async () => {
    const zip = await JSZip.loadAsync(await docToDocx('Notes', doc));
    const comments = await zip.file('word/comments.xml')!.async('string');
    expect(comments).toContain('Check this &lt;claim&gt; &amp; source');
    expect(comments).toContain('Spans two paragraphs');
    expect(comments).not.toContain('Already handled');
    const body = await zip.file('word/document.xml')!.async('string');
    for (const id of [0, 1]) {
      expect(body.match(new RegExp(`<w:commentRangeStart w:id="${id}"`, 'g'))).toHaveLength(1);
      expect(body.match(new RegExp(`<w:commentRangeEnd w:id="${id}"`, 'g'))).toHaveLength(1);
      expect(body.match(new RegExp(`<w:commentReference w:id="${id}"`, 'g'))).toHaveLength(1);
    }
    // The second comment opens in the first paragraph and closes in the second.
    const paragraphs = body.split('</w:p>');
    const opens = paragraphs.findIndex((p) => p.includes('<w:commentRangeStart w:id="1"'));
    const closes = paragraphs.findIndex((p) => p.includes('<w:commentRangeEnd w:id="1"'));
    expect(closes).toBe(opens + 1);
    expect(body).toContain('old note');
  });

  it('a page without comments exports as before', async () => {
    const zip = await JSZip.loadAsync(await docToDocx('Plain', { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Hi' }] }] } as DocNode));
    expect(await zip.file('word/document.xml')!.async('string')).not.toContain('commentRange');
  });
});
