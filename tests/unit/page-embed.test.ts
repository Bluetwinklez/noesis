// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { extractDoc, type DocNode } from '../../src/core/doc';
import { rewriteDocPageLinks } from '../../src/core/duplicates';
import { docToHtml, htmlToDoc } from '../../src/editor/serialize';
import { htmlToMarkdown } from '../../src/editor/markdown';
import { docToPdfDefinition } from '../../src/editor/pdf';
import { docToDocx } from '../../src/editor/docx';
import { embedCandidates } from '../../src/editor/page-embed';

const doc: DocNode = {
  type: 'doc',
  content: [
    { type: 'paragraph', content: [{ type: 'text', text: 'Before' }] },
    { type: 'pageEmbed', attrs: { id: 'p-target', label: 'Meeting notes' } },
    { type: 'pageEmbed', attrs: { id: null, label: '' } },
  ],
};

describe('page embeds', () => {
  it('count as links for backlinks and the graph, and their title is searchable', () => {
    const { text, linkedPageIds } = extractDoc(doc);
    expect(linkedPageIds).toEqual(['p-target']);
    expect(text).toContain('Meeting notes');
  });

  it('survive an HTML round trip', () => {
    const html = docToHtml(doc);
    expect(html).toContain('data-type="page-embed"');
    expect(html).toContain('data-id="p-target"');
    expect(html).toContain('href="noesis://page/p-target"');
    const back = htmlToDoc(html);
    const embeds = (back.content ?? []).filter((n) => n.type === 'pageEmbed');
    expect(embeds[0].attrs).toMatchObject({ id: 'p-target', label: 'Meeting notes' });
  });

  it('export to Markdown as an embed link and drop unfinished embeds', () => {
    const md = htmlToMarkdown(docToHtml(doc));
    expect(md).toContain('![[Meeting notes]](noesis://page/p-target)');
    expect(md.match(/!\[\[/g)).toHaveLength(1);
  });

  it('are re-pointed when pages are merged', () => {
    const { doc: out, count } = rewriteDocPageLinks(doc, new Map([['p-target', 'p-new']]), 'Merged');
    expect(count).toBe(1);
    expect(out.content?.[1].attrs).toMatchObject({ id: 'p-new', label: 'Merged' });
    expect(doc.content?.[1].attrs?.id).toBe('p-target');
  });

  it('appear in PDF and Word exports as a reference line', async () => {
    const def = await docToPdfDefinition('T', doc);
    expect(JSON.stringify(def)).toContain('↪ Meeting notes');
    const bytes = await docToDocx('T', doc);
    expect(bytes.byteLength).toBeGreaterThan(0);
  });

  it('picker ranks titles that start with the query first', () => {
    const pages = [{ title: 'Project plan' }, { title: 'Plan' }, { title: 'Holiday' }, { title: null }];
    expect(embedCandidates(pages, 'plan').map((p) => p.title)).toEqual(['Plan', 'Project plan']);
    expect(embedCandidates(pages, '  ')).toHaveLength(4);
  });
});
