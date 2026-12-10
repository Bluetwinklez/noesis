// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { extractDoc, type DocNode } from '../../src/core/doc';
import { collectFootnotes, withFootnotes } from '../../src/editor/footnote';
import { docToHtml, htmlToDoc } from '../../src/editor/serialize';
import { htmlToMarkdown } from '../../src/editor/markdown';
import { docToPdfDefinition } from '../../src/editor/pdf';
import { docToDocx } from '../../src/editor/docx';

const doc: DocNode = {
  type: 'doc',
  content: [
    { type: 'paragraph', content: [{ type: 'text', text: 'Water boils at 100 °C' }, { type: 'footnote', attrs: { text: 'At sea level.' } }, { type: 'text', text: ' usually.' }] },
    { type: 'paragraph', content: [{ type: 'text', text: 'Second claim' }, { type: 'footnote', attrs: { text: 'See <Smith> & "Jones" 2020' } }] },
  ],
};

describe('footnotes', () => {
  it('are collected in document order and searchable', () => {
    expect(collectFootnotes(doc)).toEqual(['At sea level.', 'See <Smith> & "Jones" 2020']);
    expect(extractDoc(doc).text).toContain('At sea level.');
  });

  it('survive an HTML round trip with their text escaped', () => {
    const html = docToHtml(doc);
    expect(html).toContain('data-type="footnote"');
    expect(html).not.toContain('"Jones"');
    const back = htmlToDoc(html);
    expect(collectFootnotes(back)).toEqual(collectFootnotes(doc));
  });

  it('export to Markdown as numbered references with definitions at the end', () => {
    const md = htmlToMarkdown(docToHtml(doc));
    expect(md).toContain('100 °C[^1] usually.');
    expect(md).toContain('Second claim[^2]');
    expect(md.trim().endsWith('[^1]: At sea level.\n[^2]: See <Smith> & "Jones" 2020')).toBe(true);
    // A second conversion starts numbering again.
    expect(htmlToMarkdown(docToHtml(doc))).toContain('[^1]: At sea level.');
  });

  it('are numbered and listed in standalone HTML', () => {
    const html = withFootnotes(docToHtml(doc));
    expect(html).toContain('<a href="#fn-1">1</a>');
    expect(html).toContain('<a href="#fn-2">2</a>');
    expect(html).toContain('<li id="fn-2">See &lt;Smith&gt; &amp; &quot;Jones&quot; 2020</li>');
    expect(withFootnotes('<p>none</p>')).toBe('<p>none</p>');
  });

  it('become superscript numbers and a note list in PDF, and real footnotes in Word', async () => {
    const def = JSON.stringify(await docToPdfDefinition('T', doc));
    expect(def).toContain('"text":"1","sup":true');
    expect(def).toContain('"ol":[{"text":"At sea level."');
    const bytes = await docToDocx('T', doc);
    const JSZip = (await import('jszip')).default;
    const zip = await JSZip.loadAsync(bytes);
    const notes = await zip.file('word/footnotes.xml')?.async('string');
    expect(notes).toContain('At sea level.');
  });
});
