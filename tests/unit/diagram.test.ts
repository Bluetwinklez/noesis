// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { extractDoc, type DocNode } from '../../src/core/doc';
import { docToHtml, htmlToDoc } from '../../src/editor/serialize';
import { htmlToMarkdown, markdownToHtml } from '../../src/editor/markdown';
import { docToPdfDefinition } from '../../src/editor/pdf';
import { docToDocx } from '../../src/editor/docx';

const SOURCE = 'flowchart LR\n  A[Start] --> B{Ready?}\n  B -->|yes| C<"End">';
const doc: DocNode = { type: 'doc', content: [{ type: 'diagram', attrs: { source: SOURCE } }] };

describe('text diagrams', () => {
  it('keep their source through HTML, escaped', () => {
    const html = docToHtml(doc);
    expect(html).toContain('data-type="diagram"');
    expect(html).toContain('class="language-mermaid"');
    expect(html).not.toContain('C<"End">');
    const back = htmlToDoc(html);
    expect(back.content?.[0]).toMatchObject({ type: 'diagram', attrs: { source: SOURCE } });
  });

  it('export to Markdown as a mermaid fence and import from one', () => {
    const md = htmlToMarkdown(docToHtml(doc));
    expect(md).toContain('```mermaid\nflowchart LR');
    const imported = htmlToDoc(markdownToHtml('Intro\n\n```mermaid\nsequenceDiagram\n  A->>B: hi\n```\n\n```js\nconst x = 1;\n```\n'));
    const types = (imported.content ?? []).map((n) => n.type);
    expect(types).toContain('diagram');
    expect(types).toContain('codeBlock');
    expect(imported.content?.find((n) => n.type === 'diagram')?.attrs?.source).toBe('sequenceDiagram\n  A->>B: hi');
  });

  it('are searchable by their text', () => {
    expect(extractDoc(doc).text).toContain('Ready?');
  });

  it('appear as code in PDF and Word exports', async () => {
    expect(JSON.stringify(await docToPdfDefinition('T', doc))).toContain('Ready?');
    expect((await docToDocx('T', doc)).byteLength).toBeGreaterThan(0);
  });
});
