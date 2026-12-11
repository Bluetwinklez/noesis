import { describe, expect, it } from 'vitest';
import { SNIPPET_LENGTH, snippetOf } from '../../src/lib/snippet';
import { memoryStore } from '../helpers';
import { docFromParagraphs } from '../../src/core/doc';

describe('note previews in the phone list', () => {
  it('puts the text on one line', () => {
    expect(snippetOf('  Milk\n\nOat   bread\t')).toBe('Milk Oat bread');
  });

  it('stops before a private section', () => {
    expect(snippetOf('Call the bank <private>PIN 1234</private> later')).toBe('Call the bank');
    expect(snippetOf('<PRIVATE>secret</PRIVATE>')).toBe('');
  });

  it('keeps a short preview', () => {
    expect(snippetOf('a'.repeat(500))).toHaveLength(SNIPPET_LENGTH);
  });

  it('lists the start of live notes only', async () => {
    const repos = await memoryStore();
    const ws = await repos.workspaces.create('Snippets');
    const shown = await repos.pages.create({ workspaceId: ws.id, title: 'Shown', content: docFromParagraphs(['First line', 'Second line']) });
    await repos.pages.create({ workspaceId: ws.id, title: 'Empty' });
    const trashed = await repos.pages.create({ workspaceId: ws.id, title: 'Gone', content: docFromParagraphs(['Old']) });
    await repos.pages.trash(trashed.id);
    const rows = await repos.pages.listSnippets(ws.id);
    expect(rows.map((r) => r.id)).toEqual([shown.id]);
    expect(snippetOf(rows[0].snippet)).toBe('First line Second line');
  });
});
