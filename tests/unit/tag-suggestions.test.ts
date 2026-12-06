import { beforeEach, describe, expect, it } from 'vitest';
import type { Repos } from '../../src/core/store';
import { suggestTags } from '../../src/core/tag-suggestions';
import { memoryStore } from '../helpers';

const tags = [
  { id: 't-cook', name: 'cooking', color: 'green' },
  { id: 't-rust', name: 'rust', color: 'red' },
  { id: 't-travel', name: 'travel', color: 'blue' },
];
const tagged = [
  { tagId: 't-cook', text: 'Sourdough bread\nFlour, water, salt and a slow overnight proof in the oven.' },
  { tagId: 't-cook', text: 'Tomato soup\nRoast the tomatoes, blend with stock, season with salt and basil.' },
  { tagId: 't-rust', text: 'Borrow checker notes\nOwnership, lifetimes and the borrow checker in the compiler.' },
  { tagId: 't-travel', text: 'Lisbon trip\nTrams, viewpoints and a ferry across the river.' },
];

describe('suggestTags (local, offline)', () => {
  it('ranks the tag whose pages are most similar first', () => {
    const out = suggestTags('Focaccia\nFlour, water, salt and olive oil, proofed overnight and baked in a hot oven.', tags, tagged);
    expect(out[0]?.name).toBe('cooking');
    expect(out[0].reason).toBe('similar');
    expect(out.every((s) => s.score > 0 && s.score <= 1)).toBe(true);
    expect(out.map((s) => s.name)).not.toContain('travel');
  });

  it('suggests a tag whose name is mentioned in the page even when no tagged page is similar', () => {
    const out = suggestTags('Weekend plans\nRead the rust book chapter on traits.', tags, []);
    expect(out).toEqual([expect.objectContaining({ name: 'rust', reason: 'mentioned' })]);
  });

  it('never suggests tags the page already has, honours the limit and returns nothing for an empty page', () => {
    const text = 'Focaccia\nFlour, water, salt and olive oil, proofed overnight. A rust-coloured crust.';
    expect(suggestTags(text, tags, tagged, ['t-cook']).map((s) => s.name)).not.toContain('cooking');
    expect(suggestTags(text, tags, tagged, [], 1)).toHaveLength(1);
    expect(suggestTags('   ', tags, tagged)).toEqual([]);
    expect(suggestTags(text, tags, tagged, [], 0)).toEqual([]);
  });

  it('matches multi-word and hyphenated tag names only when every word appears', () => {
    const multi = [{ id: 't-ml', name: 'machine-learning', color: 'violet' }];
    expect(suggestTags('Notes on machine learning papers', multi, [])).toHaveLength(1);
    expect(suggestTags('Notes on the washing machine', multi, [])).toEqual([]);
  });
});

describe('PageRepo.suggestTags', () => {
  let s: Repos;
  let ws: string;

  beforeEach(async () => {
    s = await memoryStore();
    ws = (await s.workspaces.create('Main')).id;
  });

  const page = async (title: string, text: string, tag?: string) => {
    const p = await s.pages.create({ workspaceId: ws, title });
    await s.db.run('UPDATE pages SET content_text = ? WHERE id = ?', [text, p.id]);
    if (tag) await s.pages.addTag(p.id, tag, 'green');
    return p.id;
  };

  it('suggests existing workspace tags from similar tagged pages and adds nothing by itself', async () => {
    await page('Sourdough bread', 'Flour, water, salt and a slow overnight proof in the oven.', 'cooking');
    await page('Tomato soup', 'Roast the tomatoes, blend with stock, season with salt and basil.', 'cooking');
    await page('Lisbon trip', 'Trams, viewpoints and a ferry across the river.', 'travel');
    const target = await page('Focaccia', 'Flour, water, salt and olive oil, proofed overnight and baked in a hot oven.');

    const out = await s.pages.suggestTags(target);
    expect(out[0]?.name).toBe('cooking');
    expect(await s.pages.pageTags(target)).toEqual([]);

    await s.pages.addTag(target, out[0].name, out[0].color);
    expect((await s.pages.suggestTags(target)).map((t) => t.name)).not.toContain('cooking');
  });

  it('ignores tagged pages in the trash and other workspaces, and returns nothing without tags', async () => {
    const lonely = await page('Focaccia', 'Flour, water, salt and olive oil.');
    expect(await s.pages.suggestTags(lonely)).toEqual([]);

    const trashed = await page('Sourdough bread', 'Flour, water, salt and a slow overnight proof.', 'cooking');
    await s.pages.trash(trashed);
    const other = (await s.workspaces.create('Other')).id;
    const foreign = await s.pages.create({ workspaceId: other, title: 'Flour water salt bread' });
    await s.db.run('UPDATE pages SET content_text = ? WHERE id = ?', ['Flour, water, salt and olive oil.', foreign.id]);
    await s.pages.addTag(foreign.id, 'baking', 'amber');

    const names = (await s.pages.suggestTags(lonely)).map((t) => t.name);
    expect(names).not.toContain('baking');
    expect(names).not.toContain('cooking');
    expect(await s.pages.suggestTags('missing-id')).toEqual([]);
  });
});
