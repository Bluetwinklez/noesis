import { describe, expect, it } from 'vitest';
import { aliasesFromText, cleanAliases, matchName, pageSearchTitle, parseAliases } from '../../src/core/aliases';
import { docFromParagraphs } from '../../src/core/doc';
import { suggestLinks } from '../../src/core/link-suggestions';
import { applyBatches, enableSync, exportBatch, markExported } from '../../src/core/sync/engine';
import { search } from '../../src/search/search';
import { memoryStore } from '../helpers';

describe('alias helpers', () => {
  it('clean, parse and format aliases', () => {
    expect(cleanAliases(['  NYC ', 'nyc', '', 'Big  Apple', 'New York'], 'New York')).toEqual(['NYC', 'Big Apple']);
    expect(aliasesFromText('NYC, Big Apple\nGotham', 'New York')).toBe('["NYC","Big Apple","Gotham"]');
    expect(parseAliases('not json')).toEqual([]);
    expect(parseAliases('{"a":1}')).toEqual([]);
    expect(parseAliases(null)).toEqual([]);
    expect(pageSearchTitle('New York', '["NYC"]')).toBe('New York NYC');
    expect(pageSearchTitle('New York', '[]')).toBe('New York');
    expect(matchName('New York', '["NYC","Gotham"]', 'goth')).toBe('Gotham');
    expect(matchName('New York', '["NYC"]', 'york')).toBe('New York');
    expect(matchName('New York', '["NYC"]', 'paris')).toBeNull();
  });

  it('link suggestions find a page by any of its names, once', () => {
    const found = suggestLinks('We flew to NYC and then New York again.', [], [
      { id: 'ny', title: 'New York' },
      { id: 'ny', title: 'NYC' },
    ]);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ id: 'ny', title: 'New York' });
    expect(suggestLinks('Only NYC here.', [], [{ id: 'ny', title: 'New York' }, { id: 'ny', title: 'NYC' }])[0]).toMatchObject({ id: 'ny', title: 'NYC' });
  });
});

describe('locked pages and aliases in the database', () => {
  it('a locked page refuses edits until unlocked', async () => {
    const r = await memoryStore();
    const ws = (await r.workspaces.create('Main')).id;
    const page = await r.pages.create({ workspaceId: ws, title: 'Contract', content: docFromParagraphs(['Final text']) });
    expect(page.is_locked).toBe(0);
    await r.pages.updateMeta(page.id, { is_locked: 1 });
    await expect(r.pages.saveContent(page.id, docFromParagraphs(['Changed']))).rejects.toThrow(/locked/);
    expect((await r.pages.get(page.id))?.content_text).toBe('Final text');
    await r.pages.updateMeta(page.id, { is_locked: 0 });
    await r.pages.saveContent(page.id, docFromParagraphs(['Changed']));
    expect((await r.pages.get(page.id))?.content_text).toBe('Changed');
  });

  it('search and link suggestions use aliases', async () => {
    const r = await memoryStore();
    const ws = (await r.workspaces.create('Main')).id;
    const city = await r.pages.create({ workspaceId: ws, title: 'New York' });
    await r.pages.updateMeta(city.id, { aliases: aliasesFromText('Gotham, NYC') });
    const hits = await search(r.db, 'Gotham', { workspaceId: ws, mode: 'fulltext' });
    expect(JSON.stringify(hits)).toContain(city.id);
    const other = await r.pages.create({ workspaceId: ws, title: 'Trip', content: docFromParagraphs(['Two days in Gotham.']) });
    const index = await r.pages.linkTitleIndex(other.id);
    expect(index.suggestions([{ from: 0, to: 19, text: 'Two days in Gotham.', wordBefore: false, wordAfter: false } as never], [other.id]).map((s) => s.id)).toContain(city.id);
  });

  it('lock and aliases sync to another PC', async () => {
    const a = await memoryStore();
    const b = await memoryStore();
    await enableSync(a.db, { deviceName: 'A' });
    await enableSync(b.db, { deviceName: 'B' });
    const ws = (await a.workspaces.create('Main')).id;
    const page = await a.pages.create({ workspaceId: ws, title: 'Handbook' });
    await a.pages.updateMeta(page.id, { is_locked: 1, aliases: '["Guide"]' });
    const batch = (await exportBatch(a.db))!;
    await markExported(a.db, batch.seqTo);
    await applyBatches(b.db, [batch]);
    const there = await b.pages.get(page.id);
    expect(there).toMatchObject({ is_locked: 1, aliases: '["Guide"]' });
    expect((await search(b.db, 'Guide', { workspaceId: ws, mode: 'fulltext' })).length).toBeGreaterThan(0);
  });
});
