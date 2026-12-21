// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Repos } from '../../src/core/store';
import { docFromParagraphs } from '../../src/core/doc';
import { DISABLED_CAPABILITY_ERROR, handleMcp, toolList, type ApprovalRequest, type McpContext } from '../../src/mcp/server';
import { formatApprovalBody, formatApprovalPreview } from '../../src/features/mcp/McpApprovalDialog';
import { translate } from '../../src/i18n';
import { memoryStore } from '../helpers';

let repos: Repos;
let ctx: McpContext;
let approvals: ApprovalRequest[];
let notices: string[];
const page = (title = 'Tag note') => repos.pages.create({ workspaceId: ctx.workspaceId, title });
const names = async (id: string) => (await repos.pages.pageTags(id)).map((tag) => tag.name);
const call = async (name: string, args: Record<string, unknown> = {}) => {
  const response = await handleMcp({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, ctx);
  const result = response!.result as { content: { text: string }[]; isError?: boolean };
  return { isError: !!result.isError, text: result.content[0].text, json: () => JSON.parse(result.content[0].text) };
};

beforeEach(async () => {
  repos = await memoryStore();
  approvals = [];
  notices = [];
  ctx = {
    repos, workspaceId: (await repos.workspaces.create('Tags')).id, client: 'Test client',
    approve: async (req) => { approvals.push(req); return true; },
    notify: (message) => notices.push(message),
  };
});

afterEach(async () => {
  vi.restoreAllMocks();
  await repos.db.driver.close?.();
});

describe('MCP tags', () => {
  it('registers read/modify tools with permission-aware discovery', () => {
    const tools = toolList({ create: true, modify: false, trash: true });
    expect(tools.find((t) => t.name === 'set_page_tags')?.description).toMatch(/^\[Disabled/);
    expect(tools.find((t) => t.name === 'list_tags')?.annotations?.readOnlyHint).toBe(true);
  });

  it('lists workspace tags with live counts and filtered pagination', async () => {
    const first = await page();
    const second = await page();
    const deleted = await page();
    const tag = await repos.pages.addTag(first.id, 'Alpha', 'blue');
    await repos.pages.addTag(second.id, 'Alpha');
    await repos.pages.addTag(deleted.id, 'Alpha');
    await repos.pages.addTag(deleted.id, 'Beta');
    await repos.pages.addTag(first.id, '<private>hidden</private>');
    await repos.pages.trash(deleted.id);
    const other = await repos.workspaces.create('Other');
    const foreign = await repos.pages.create({ workspaceId: other.id, title: 'Other' });
    await repos.pages.addTag(foreign.id, 'Other');
    expect((await call('list_tags', { limit: 1 })).json()).toEqual({
      tags: [{ id: tag.id, name: 'Alpha', color: 'blue', page_count: 2 }], total: 2, offset: 0, limit: 1, has_more: true,
    });
    expect((await call('list_tags', { offset: 1, limit: 1 })).json()).toMatchObject({
      tags: [{ name: 'Beta', page_count: 0 }], total: 2, has_more: false,
    });
    expect((await call('list_tags', { offset: 50 })).json().tags).toEqual([]);
  });

  it('atomically adds, removes and creates tags, reuses Turkish case variants and records activity', async () => {
    const target = await page('Visible <private>hidden title</private>');
    const reference = await page();
    const existing = await repos.pages.addTag(reference.id, 'İŞ', 'blue');
    await repos.pages.addTag(reference.id, 'IŞIK', 'amber');
    await repos.pages.addTag(target.id, 'Old');
    const result = await call('set_page_tags', { page_id: target.id, add: ['#iş', 'İŞ', 'ışık', 'New'], remove: ['old'] });
    expect(result.isError).toBe(false);
    expect(result.json()).toMatchObject({ added: ['İŞ', 'IŞIK', 'New'], removed: ['Old'], created: ['New'] });
    expect((await repos.pages.pageTags(target.id)).find((t) => t.id === existing.id)?.color).toBe('blue');
    expect((await repos.pages.listTags(ctx.workspaceId)).filter((t) => t.name === 'Old')).toEqual([]);
    expect(approvals).toHaveLength(1);
    expect(approvals[0]).toMatchObject({ action: 'tags', target: 'Visible', detail: { kind: 'tags', created: ['New'] } });
    expect(JSON.stringify(approvals)).not.toContain('hidden title');
    expect(notices).toHaveLength(1);
    expect((await repos.activity.listFiltered(ctx.workspaceId)).items).toMatchObject([{ action: 'set_page_tags', page_id: target.id }]);
    for (const args of [{}, { outline_only: true }]) {
      expect((await call('read_page', { page_id: target.id, ...args })).json().tags).toEqual(['IŞIK', 'New', 'İŞ']);
    }
    const again = await call('set_page_tags', { page_id: target.id, add: ['iş'], remove: ['missing'] });
    expect(again.json()).toMatchObject({ added: [], removed: [], created: [] });
    expect(approvals).toHaveLength(1);
    expect(notices).toHaveLength(1);
    expect((await repos.activity.listFiltered(ctx.workspaceId)).total).toBe(1);
  });

  it('matches names with a Latin capital I regardless of case', async () => {
    const reference = await page();
    const existing = await repos.pages.addTag(reference.id, 'API');
    const target = await page();
    const result = await call('set_page_tags', { page_id: target.id, add: ['api'] });
    expect(result.json()).toMatchObject({ added: ['API'], created: [] });
    expect((await repos.pages.pageTags(target.id)).map((tag) => tag.id)).toEqual([existing.id]);
  });

  it('localizes the approval body and all three preview lists', async () => {
    const target = await page();
    await repos.settings.set('lang', 'tr');
    await repos.pages.addTag(target.id, 'Old');
    await call('set_page_tags', { page_id: target.id, add: ['New'], remove: ['Old'] });
    expect(notices).toEqual(['Test client, “Tag note” sayfasının etiketlerini değiştirdi.']);
    for (const lang of ['en', 'tr'] as const) {
      const t = (key: Parameters<typeof translate>[1], vars?: Record<string, string | number>) => translate(lang, key, vars);
      expect(formatApprovalBody(approvals[0], t)).toContain('Tag note');
      const preview = formatApprovalPreview(approvals[0], t);
      expect(preview).toContain(lang === 'tr' ? 'Eklenecek etiketler: New' : 'Added tags: New');
      expect(preview).toContain(lang === 'tr' ? 'Kaldırılacak etiketler: Old' : 'Removed tags: Old');
      expect(preview).toContain(lang === 'tr' ? 'Yeni oluşturulacak etiketler: New' : 'Newly created tags: New');
    }
  });

  it('declines without creating tags and skips approval for empty changes', async () => {
    const target = await page();
    ctx.approve = vi.fn().mockResolvedValue(false);
    expect((await call('set_page_tags', { page_id: target.id })).isError).toBe(false);
    expect(ctx.approve).not.toHaveBeenCalled();
    expect((await call('set_page_tags', { page_id: target.id, add: ['New'] })).text).toContain('declined');
    expect(await repos.pages.listTags(ctx.workspaceId)).toEqual([]);
    expect(notices).toEqual([]);
  });

  it.each([
    { add: 'x' }, { remove: null }, { add: [1] }, { add: [''] }, { add: ['#'] },
    { add: ['x'.repeat(61)] }, { remove: Array(51).fill('x') },
    { add: ['<PRIVATE>secret</PRIVATE>'] }, { remove: ['</private>'] },
    { add: ['a\nb'] }, { add: ['İŞ'], remove: ['iş'] },
  ])('rejects malformed names/counts before approval: %j', async (args) => {
    const target = await page();
    const result = await call('set_page_tags', { page_id: target.id, ...args });
    expect(result.isError).toBe(true);
    expect(result.text).not.toContain('secret');
    expect(approvals).toEqual([]);
    expect(await repos.pages.listTags(ctx.workspaceId)).toEqual([]);
  });

  it('accepts the count and length boundaries and deduplicates canonical Unicode names', async () => {
    const target = await page();
    const add = ['x'.repeat(60), 'İş', 'I\u0307ş', ...Array.from({ length: 47 }, (_, i) => `Tag ${i}`)];
    expect((await call('set_page_tags', { page_id: target.id, add })).isError).toBe(false);
    expect(await names(target.id)).toHaveLength(49);
  });

  it.each(['suggest_tags', 'set_page_tags'])('rejects trashed and cross-workspace pages for %s', async (tool) => {
    const trashed = await page();
    await repos.pages.trash(trashed.id);
    const other = await repos.workspaces.create('Other');
    const foreign = await repos.pages.create({ workspaceId: other.id, title: 'Other' });
    for (const page_id of [trashed.id, foreign.id, 'missing']) {
      expect((await call(tool, { page_id, add: ['New'] })).isError).toBe(true);
    }
    expect(approvals).toEqual([]);
  });

  it.each(['permission', 'disabled', 'trashed', 'workspace', 'tags'])('rechecks %s after approval without partial writes', async (change) => {
    const target = await page();
    let modify = true;
    let enabled = true;
    ctx.permissions = () => ({ create: true, modify, trash: true });
    ctx.isEnabled = () => enabled;
    ctx.approve = async () => {
      if (change === 'permission') modify = false;
      if (change === 'disabled') enabled = false;
      if (change === 'trashed') await repos.pages.trash(target.id);
      if (change === 'workspace') await repos.db.run('UPDATE pages SET workspace_id = ? WHERE id = ?', [(await repos.workspaces.create('Other')).id, target.id]);
      if (change === 'tags') await repos.pages.addTag(target.id, 'New');
      return true;
    };
    const result = await call('set_page_tags', { page_id: target.id, add: ['New', 'Another'] });
    expect(result.isError).toBe(true);
    if (change === 'permission') expect(result.text).toBe(DISABLED_CAPABILITY_ERROR);
    if (change === 'tags') expect(result.text).toContain('fresh approval');
    expect(await names(target.id)).toEqual(change === 'tags' ? ['New'] : []);
    expect(notices).toEqual([]);
    expect((await repos.activity.listFiltered(ctx.workspaceId)).total).toBe(0);
  });

  it('checks permissions inside the transaction and blocks disabled modify before approval', async () => {
    const target = await page();
    ctx.permissions = (ex) => ({ create: true, modify: !ex, trash: true });
    expect((await call('set_page_tags', { page_id: target.id, add: ['New'] })).text).toBe(DISABLED_CAPABILITY_ERROR);
    expect(await names(target.id)).toEqual([]);
    ctx.permissions = () => ({ create: true, modify: false, trash: true });
    approvals = [];
    expect((await call('set_page_tags', { page_id: target.id, add: ['New'] })).text).toBe(DISABLED_CAPABILITY_ERROR);
    expect(approvals).toEqual([]);
    expect((await call('list_tags')).isError).toBe(false);
    expect((await call('suggest_tags', { page_id: target.id })).isError).toBe(false);
  });

  it('rolls back removed links, new tags, timestamps and activity if the transaction fails', async () => {
    const target = await page();
    await repos.pages.addTag(target.id, 'Old');
    await repos.db.run("CREATE TRIGGER fail_activity BEFORE INSERT ON agent_activity BEGIN SELECT RAISE(ABORT, 'fixture failure'); END");
    expect((await call('set_page_tags', { page_id: target.id, add: ['New'], remove: ['Old'] })).isError).toBe(true);
    expect(await names(target.id)).toEqual(['Old']);
    expect((await repos.pages.listTags(ctx.workspaceId)).map((t) => t.name)).toEqual(['Old']);
    expect((await repos.pages.get(target.id))?.updated_at).toBe(target.updated_at);
    expect((await repos.activity.listFiltered(ctx.workspaceId)).total).toBe(0);
    expect(notices).toEqual([]);
  });

  it('filters list_pages and search_notes by Turkish-aware tag name alongside existing filters', async () => {
    const parent = await page('Parent');
    const tagged = await repos.pages.create({ workspaceId: ctx.workspaceId, parentId: parent.id, title: 'Orchard tagged' });
    const untagged = await page('Orchard untagged');
    await repos.pages.addTag(tagged.id, 'İŞ');
    await repos.pages.addTag(untagged.id, '<private>hidden</private>');
    expect((await call('list_pages', { tag: 'iş', parent_id: parent.id, query: 'Orchard', limit: 1 })).json()).toMatchObject({ pages: [{ id: tagged.id }], total: 1 });
    expect((await call('search_notes', { query: 'Orchard', tag: '#iş', parent_id: parent.id, kind: 'page', detail: 'index', sort: 'recent' })).json()).toMatchObject([{ id: tagged.id }]);
    expect((await call('search_notes', { query: 'Orchard', tag: 'iş', kind: 'task' })).json()).toEqual([]);
    expect((await call('list_pages', { tag: 'missing' })).json().total).toBe(0);
    expect((await call('search_notes', { query: 'Orchard', tag: 'missing' })).json()).toEqual([]);
    expect((await call('read_page', { page_id: untagged.id })).json().tags).toEqual([]);
  });

  it('suggests tags using only public target and reference text, and omits private tag names', async () => {
    const reference = await page('Reference');
    await repos.pages.saveContent(reference.id, docFromParagraphs(['<private>', 'classified orchard trees apples', '</private>']));
    await repos.pages.addTag(reference.id, 'Classified');
    await repos.pages.addTag(reference.id, '<private>hidden tag</private>');
    const target = await page('Public');
    await repos.pages.saveContent(target.id, docFromParagraphs(['<PRIVATE>classified orchard trees apples</PRIVATE>']));
    expect((await call('suggest_tags', { page_id: target.id })).json()).toEqual([]);
    // A public target must not match private text in the reference corpus either.
    await repos.pages.saveContent(target.id, docFromParagraphs(['orchard trees apples']));
    expect((await call('suggest_tags', { page_id: target.id })).json()).toEqual([]);
    await repos.pages.saveContent(reference.id, docFromParagraphs(['orchard trees apples']));
    const suggestions = (await call('suggest_tags', { page_id: target.id, limit: 1 })).json();
    expect(suggestions).toMatchObject([{ name: 'Classified', reason: 'similar', score: expect.any(Number) }]);
    await repos.pages.addTag(target.id, 'Classified');
    expect((await call('suggest_tags', { page_id: target.id })).json()).toEqual([]);
  });
});
