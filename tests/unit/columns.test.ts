// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { Column, Columns, flattenColumns } from '../../src/editor/columns';
import { docToHtml, htmlToDoc } from '../../src/editor/serialize';
import { htmlToMarkdown } from '../../src/editor/markdown';
import { docToPdfDefinition } from '../../src/editor/pdf';
import { docToDocx } from '../../src/editor/docx';
import { extractDoc, type DocNode } from '../../src/core/doc';

const p = (text: string): DocNode => ({ type: 'paragraph', content: [{ type: 'text', text }] });
const doc: DocNode = { type: 'doc', content: [{ type: 'columns', content: [{ type: 'column', content: [p('Left side')] }, { type: 'column', content: [p('Right side')] }] }] };

const make = (content = '<p>Start</p>') => new Editor({ extensions: [StarterKit, Columns, Column], content });
const types = (e: Editor) => (e.getJSON().content ?? []).map((n) => `${n.type}${n.type === 'columns' ? n.content?.length : ''}`);

describe('columns in the editor', () => {
  it('inserts a layout with the cursor in the first column', () => {
    const e = make();
    e.commands.setTextSelection(6);
    expect(e.commands.insertColumns(3)).toBe(true);
    expect(types(e)).toContain('columns3');
    e.commands.insertContent('typed');
    const cols = e.getJSON().content!.find((n) => n.type === 'columns') as DocNode;
    expect(cols.content![0].content![0].content?.[0].text).toBe('typed');
    e.destroy();
  });

  it('adds columns up to four and removes them, unwrapping the last two', () => {
    const e = make();
    e.commands.insertColumns(2);
    expect(e.commands.addColumn()).toBe(true);
    expect(e.commands.addColumn()).toBe(true);
    expect(e.commands.addColumn()).toBe(false);
    expect(types(e)).toContain('columns4');
    e.commands.removeColumn();
    e.commands.removeColumn();
    expect(types(e)).toContain('columns2');
    e.commands.insertContent('kept');
    e.commands.removeColumn();
    expect(types(e).some((t) => t.startsWith('columns'))).toBe(false);
    expect(e.getText()).toContain('kept');
    e.destroy();
  });

  it('commands outside a column do nothing', () => {
    const e = make();
    expect(e.commands.addColumn()).toBe(false);
    expect(e.commands.removeColumn()).toBe(false);
    e.destroy();
  });
});

describe('columns in exports', () => {
  it('round-trip through HTML and read in order in Markdown, Word and search', async () => {
    const html = docToHtml(doc);
    expect(html).toContain('data-type="columns"');
    expect(html).toMatch(/--noesis-cols: ?2/);
    // Block references give every paragraph a `blockId` attribute (null until linked).
    const withoutNullAttrs = (value: unknown): unknown => JSON.parse(JSON.stringify(value, (k, v) => (k === 'attrs' && v && Object.values(v).every((x) => x === null) ? undefined : v)));
    expect(withoutNullAttrs(htmlToDoc(html))).toEqual(doc);
    const md = htmlToMarkdown(html);
    expect(md.indexOf('Left side')).toBeLessThan(md.indexOf('Right side'));
    expect(flattenColumns(doc.content![0]).length).toBe(2);
    expect(extractDoc(doc).text).toContain('Left side');
    expect((await docToDocx('T', doc)).byteLength).toBeGreaterThan(0);
  });

  it('become side-by-side columns in PDF', async () => {
    const def = JSON.stringify(await docToPdfDefinition('T', doc));
    expect(def).toContain('"columns":[{"width":"*","stack"');
  });
});
