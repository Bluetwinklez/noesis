import { beforeEach, describe, expect, it } from 'vitest';
import { docFromParagraphs } from '../../src/core/doc';
import type { Repos } from '../../src/core/store';
import { search, searchPublic, type SearchMode } from '../../src/search/search';
import { memoryStore } from '../helpers';

let s: Repos;
let workspaceId: string;

const page = async (title: string, ...paragraphs: string[]) => {
  const p = await s.pages.create({ workspaceId, title });
  await s.pages.saveContent(p.id, docFromParagraphs(paragraphs));
};
const publicTitles = async (q: string) => (await searchPublic(s.db, q, { workspaceId })).map((h) => h.title);
const appTitles = async (q: string, mode: SearchMode) => (await search(s.db, q, { workspaceId, mode })).map((h) => h.title);

beforeEach(async () => {
  s = await memoryStore();
  workspaceId = (await s.workspaces.create('Ranking')).id;
});

describe('MCP search ranking', () => {
  it('ranks a page with the rare word above pages with only the common words', async () => {
    for (let i = 0; i < 6; i++) await page(`Garden diary ${i}`, 'How we water the garden and how the garden grows');
    await page('Beds', 'Rhubarb in the garden');
    expect((await publicTitles('how we water the rhubarb'))[0]).toBe('Beds');
  });

  it('does not favour a long page that mentions a word in passing', async () => {
    await page('Everything', ...Array.from({ length: 60 }, (_, i) => `Entry ${i} about pans, spoons and shelves`), 'A kettle was seen');
    await page('Tea', 'Descale the kettle, then boil the kettle twice');
    expect(await publicTitles('kettle')).toEqual(['Tea', 'Everything']);
  });

  it('prefers the exact name to a longer word that starts with it', async () => {
    await page('Orbiter notes', 'Orbiter orbiters');
    await page('Orbit notes', 'Orbit plans');
    expect((await publicTitles('orbit'))[0]).toBe('Orbit notes');
  });

  it('matches Turkish dotted and dotless i either way', async () => {
    await page('Kapı kilidi', 'IŞIK ve çıkış');
    expect(await publicTitles('kapi')).toEqual(['Kapı kilidi']);
    expect(await publicTitles('ışık')).toEqual(['Kapı kilidi']);
    expect(await publicTitles('isik')).toEqual(['Kapı kilidi']);
  });

  it('takes nothing from private text, not even word counts', async () => {
    await page('Open', 'Lantern');
    await page('Closed', 'Lantern <private>zeppelin lantern lantern lantern</private>');
    expect(await publicTitles('zeppelin')).toEqual([]);
    const [a, b] = await searchPublic(s.db, 'lantern', { workspaceId });
    expect(a.score).toBeCloseTo(b.score);
  });
});

describe('app full-text search', () => {
  it('falls back to pages with some of the words when none has them all', async () => {
    await page('Bread', 'Sourdough starter and flour');
    await page('Bikes', 'Chain and pedals');
    expect(await appTitles('which flour for sourdough pizza', 'fulltext')).toEqual(['Bread']);
    expect((await appTitles('which flour for sourdough pizza', 'hybrid'))[0]).toBe('Bread');
  });

  it('can leave partial matches out, so a command stays first in the palette', async () => {
    await page('Bread', 'Sourdough starter and flour');
    const strict = (q: string) => search(s.db, q, { workspaceId, mode: 'fulltext', everyWord: true });
    expect(await strict('flour settings')).toEqual([]);
    expect(await strict('flour starter')).toHaveLength(1);
  });

  it('keeps strict results when a page has every word', async () => {
    await page('Bread', 'Sourdough starter and flour');
    await page('Cake', 'Plain flour');
    expect(await appTitles('sourdough flour', 'fulltext')).toEqual(['Bread']);
    expect(await appTitles('zucchini', 'fulltext')).toEqual([]);
  });
});
