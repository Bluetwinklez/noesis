// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Database } from '../../src/core/db/driver';
import { NodeDriver } from '../../src/core/db/node-driver';
import { LATEST_VERSION, migrate, migrations } from '../../src/core/db/migrations';
import { createBackup, restoreBackup } from '../../src/core/backup';
import { docFromParagraphs } from '../../src/core/doc';
import { enableSync } from '../../src/core/sync/engine';
import { createRepos, type Repos } from '../../src/core/store';
import { handleMcp, toolList, type McpContext } from '../../src/mcp/server';
import { formatApprovalBody, formatApprovalPreview } from '../../src/features/mcp/McpApprovalDialog';
import { translate } from '../../src/i18n';
import { memoryBlobs, memoryStore } from '../helpers';

let repos: Repos;
let ctx: McpContext;
const approve = vi.fn<McpContext['approve']>().mockResolvedValue(true);
const notify = vi.fn();
const snapshot = vi.fn();
const create = (title = 'Page', parentId?: string) => repos.pages.create({ workspaceId: ctx.workspaceId, title, parentId });
const call = async (changes: unknown, dry_run = false) => {
  const response = await handleMcp({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'batch_update_pages', arguments: { changes, dry_run } } }, ctx);
  const result = response!.result as { isError?: boolean; content: { text: string }[] };
  return { error: !!result.isError, text: result.content[0].text, json: () => JSON.parse(result.content[0].text) };
};
const batches = () => repos.db.all('SELECT * FROM page_batches');

beforeEach(async () => {
  vi.clearAllMocks();
  approve.mockResolvedValue(true);
  repos = await memoryStore();
  ctx = { repos, workspaceId: (await repos.workspaces.create('Batch tests')).id, client: 'Test agent', approve, notify, beforeDestructive: snapshot };
});
afterEach(async () => {
  vi.restoreAllMocks();
  await repos.db.driver.close?.();
});

describe('batch_update_pages', () => {
  it('registers a modify tool and no MCP undo tool', () => {
    const tools = toolList({ create: true, modify: false, trash: true });
    expect(tools.find((t) => t.name === 'batch_update_pages')?.description).toMatch(/^\[Disabled/);
    expect(tools.some((t) => /undo/.test(t.name))).toBe(false);
  });

  it('approves once, drops no-ops, creates shared tags once, snapshots/notifies once and groups per-page activity', async () => {
    const a = await create('Alpha');
    const b = await create('Beta');
    const noop = await create('Unchanged');
    const old = await repos.pages.addTag(a.id, 'Old', 'blue');
    const result = await call([
      { page_id: a.id, title: 'Renamed', parent_id: b.id, add_tags: ['New'], remove_tags: ['old'] },
      { page_id: b.id, add_tags: ['new', 'Old'] },
      { page_id: noop.id, title: 'Unchanged' },
    ]);
    expect(result.error).toBe(false);
    expect(result.json()).toMatchObject({ changed_pages: 2 });
    expect(result.json().plan).toHaveLength(2);
    expect(approve).toHaveBeenCalledTimes(1);
    expect(approve.mock.calls[0][0]).toMatchObject({ risk: 'low', detail: { kind: 'batch', pages: 2, renamed: 1, moved: 1, tagged: 2 } });
    expect(snapshot).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(await repos.pages.get(a.id)).toMatchObject({ title: 'Renamed', parent_id: b.id });
    expect((await repos.pages.listTags(ctx.workspaceId)).filter((t) => t.name === 'New')).toHaveLength(1);
    expect(await repos.pages.pageTags(b.id)).toContainEqual(old);
    const activity = await repos.activity.list(ctx.workspaceId);
    expect(activity).toHaveLength(2);
    expect(activity.every((a) => a.batch_id === result.json().batch_id)).toBe(true);
    const grouped = await repos.activity.listFiltered(ctx.workspaceId, { limit: 1 });
    expect(grouped).toMatchObject({ total: 1, hasMore: false, items: [{ batch_count: 2, batch_available: result.json().batch_id }] });
    const indexed = await repos.db.get<{ title: string; parent_id: string }>('SELECT title, parent_id FROM search_index WHERE ref_id = ?', [a.id]);
    expect(indexed).toMatchObject({ title: 'Renamed', parent_id: b.id });
    for (const lang of ['en', 'tr'] as const) {
      const t = (key: Parameters<typeof translate>[1], vars?: Record<string, string | number>) => translate(lang, key, vars);
      expect(formatApprovalBody(approve.mock.calls[0][0], t)).toContain('2');
      const preview = formatApprovalPreview(approve.mock.calls[0][0], t);
      expect(preview).toContain('Alpha');
      expect(preview).toContain('Renamed');
      expect(preview).toContain('New');
    }
  });

  it('validates dry runs without approval, snapshot, editor flush, transport write hook or persisted writes', async () => {
    const a = await create();
    ctx.beforePageReplace = vi.fn();
    ctx.prepareWrite = vi.fn();
    repos.db.driver.flush = vi.fn().mockResolvedValue(undefined);
    const before = await repos.pages.get(a.id);
    const result = await call([{ page_id: a.id, title: 'Proposed', add_tags: ['New'] }], true);
    expect(result.json()).toMatchObject({ dry_run: true, changed_pages: 1 });
    expect(await repos.pages.get(a.id)).toEqual(before);
    expect(await repos.pages.listTags(ctx.workspaceId)).toEqual([]);
    expect(await batches()).toEqual([]);
    for (const fn of [approve, snapshot, notify, ctx.beforePageReplace, ctx.prepareWrite]) expect(fn).not.toHaveBeenCalled();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(repos.db.driver.flush).not.toHaveBeenCalled();
  });

  it('returns without approval for an entirely ineffective batch', async () => {
    const a = await create('Same');
    expect((await call([{ page_id: a.id, title: ' Same ', remove_tags: ['missing'] }])).json().changed_pages).toBe(0);
    expect(approve).not.toHaveBeenCalled();
    expect(snapshot).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
    expect(await batches()).toEqual([]);
  });

  it('supports a parent/child swap and its atomic undo', async () => {
    const parent = await create('Parent');
    const child = await create('Child', parent.id);
    const result = await call([{ page_id: parent.id, parent_id: child.id }, { page_id: child.id, parent_id: null }]);
    expect(result.error).toBe(false);
    expect(await repos.pages.get(parent.id)).toMatchObject({ parent_id: child.id });
    expect(await repos.pages.get(child.id)).toMatchObject({ parent_id: null });
    expect(await repos.pageBatches.undo(ctx.workspaceId, result.json().batch_id)).toMatchObject({ restored_pages: 2, skipped: [] });
    expect(await repos.pages.get(parent.id)).toMatchObject({ parent_id: null, sort_order: parent.sort_order });
    expect(await repos.pages.get(child.id)).toMatchObject({ parent_id: parent.id, sort_order: child.sort_order });
  });

  it('keeps the requested order of pages moved together', async () => {
    const parent = await create('Parent');
    const pages = [await create('C'), await create('A'), await create('B')];
    const order = [pages[1], pages[2], pages[0]];
    expect((await call(order.map((p) => ({ page_id: p.id, parent_id: parent.id })))).error).toBe(false);
    const rows = await repos.db.all<{ title: string }>('SELECT title FROM pages WHERE parent_id = ? ORDER BY sort_order, created_at', [parent.id]);
    expect(rows.map((r) => r.title)).toEqual(['A', 'B', 'C']);
  });

  it('rejects a cycle created only by the combined moves', async () => {
    const a = await create('A');
    const b = await create('B');
    const result = await call([{ page_id: a.id, parent_id: b.id }, { page_id: b.id, parent_id: a.id }]);
    expect(result.error).toBe(true);
    expect(result.text).toMatch(/Item 1.*cycle/);
    expect(approve).not.toHaveBeenCalled();
    expect(await repos.pages.get(a.id)).toMatchObject({ parent_id: null });
  });

  it('rolls back earlier page/tag/activity writes when the last item fails during execution', async () => {
    const a = await create('A');
    const b = await create('B');
    await repos.db.run(`CREATE TRIGGER fail_last_batch BEFORE UPDATE OF title ON pages WHEN NEW.id = '${b.id}' BEGIN SELECT RAISE(ABORT, 'injected last item failure'); END`);
    const result = await call([{ page_id: a.id, title: 'Changed A', add_tags: ['New'] }, { page_id: b.id, title: 'Changed B' }]);
    expect(result.error).toBe(true);
    expect(result.text).toMatch(/Item 2.*injected last item failure/);
    expect(await repos.pages.get(a.id)).toMatchObject({ title: 'A' });
    expect(await repos.pages.listTags(ctx.workspaceId)).toEqual([]);
    expect(await repos.activity.list(ctx.workspaceId)).toEqual([]);
    expect(await batches()).toEqual([]);
    expect(notify).not.toHaveBeenCalled();
  });

  it.each(['page', 'content', 'membership', 'tag', 'newTag'])('refuses a %s change while waiting for approval', async (kind) => {
    const a = await create('A');
    const tag = await repos.pages.addTag(a.id, 'Existing', 'blue');
    approve.mockImplementationOnce(async () => {
      if (kind === 'page') await repos.pages.updateMeta(a.id, { title: 'Manual' });
      if (kind === 'content') await repos.pages.saveContent(a.id, docFromParagraphs(['Manual text']));
      if (kind === 'membership') await repos.pages.addTag(a.id, 'Other');
      if (kind === 'tag') await repos.db.run('UPDATE tags SET color = ? WHERE id = ?', ['red', tag.id]);
      if (kind === 'newTag') await repos.pages.addTag((await create('Other')).id, 'New');
      return true;
    });
    const result = await call([{ page_id: a.id, title: 'Agent', add_tags: ['New'] }]);
    expect(result.error).toBe(true);
    expect(result.text).toMatch(/changed while waiting.*retry/);
    expect(await batches()).toEqual([]);
  });

  it('revalidates a destination and combined ancestors after approval', async () => {
    const a = await create('A');
    const b = await create('B');
    approve.mockImplementationOnce(async () => { await repos.pages.move(b.id, a.id); return true; });
    expect((await call([{ page_id: a.id, parent_id: b.id }])).text).toContain('cycle');
    expect(await batches()).toEqual([]);
  });

  it('flushes pending edits before planning and after approval without requesting editor replacement', async () => {
    const a = await create();
    ctx.beforePageReplace = vi.fn().mockImplementationOnce(async () => repos.pages.saveContent(a.id, docFromParagraphs(['Unsaved draft'])));
    ctx.afterPageReplace = vi.fn();
    expect((await call([{ page_id: a.id, title: 'Renamed' }])).error).toBe(false);
    expect(ctx.beforePageReplace).toHaveBeenCalledTimes(2);
    expect(ctx.afterPageReplace).not.toHaveBeenCalled();
    expect(await repos.pages.get(a.id)).toMatchObject({ content_text: 'Unsaved draft' });
  });

  it('declines and rechecks disabled permissions after approval', async () => {
    const a = await create();
    approve.mockResolvedValueOnce(false);
    expect((await call([{ page_id: a.id, title: 'Changed' }])).text).toContain('declined');
    approve.mockImplementationOnce(async () => { ctx.permissions = () => ({ create: true, modify: false, trash: true }); return true; });
    expect((await call([{ page_id: a.id, title: 'Changed' }])).text).toContain('turned off');
    expect(await batches()).toEqual([]);
  });

  it.each([[], Array(101).fill({}), [{ page_id: 'missing' }], [{ page_id: 'missing', markdown: 'not allowed' }]].map((changes) => ({ changes })))('rejects invalid batch input $changes', async ({ changes }) => {
    expect((await call(changes)).error).toBe(true);
    expect(approve).not.toHaveBeenCalled();
  });

  it('names invalid/duplicate items and rejects foreign, trashed and archived destinations', async () => {
    const a = await create();
    expect((await call([{ page_id: a.id, title: 'One' }, { page_id: a.id, title: 'Two' }])).text).toMatch(/Item 2.*only once/);
    const other = await repos.workspaces.create('Other');
    const foreign = await repos.pages.create({ workspaceId: other.id, title: 'Foreign' });
    const trashed = await create();
    await repos.pages.trash(trashed.id);
    const archived = await create();
    await repos.db.run('UPDATE pages SET archived_at = 1 WHERE id = ?', [archived.id]);
    for (const id of [foreign.id, trashed.id, 'missing']) {
      expect((await call([{ page_id: a.id, title: 'One' }, { page_id: id, title: 'Two' }])).text).toMatch(/Item 2/);
      expect((await call([{ page_id: a.id, parent_id: id }])).text).toMatch(/Item 1/);
    }
    expect((await call([{ page_id: a.id, parent_id: archived.id }])).error).toBe(true);
    expect(approve).not.toHaveBeenCalled();
  });

  it('handles 100 items and keeps the complete localized approval preview', async () => {
    const changes = [];
    for (let i = 0; i < 100; i++) changes.push({ page_id: (await create(`Page ${i}`)).id, title: `New ${i}` });
    const result = await call(changes);
    expect(result.json().changed_pages).toBe(100);
    expect(approve.mock.calls[0][0].preview).toContain('New 99');
    expect(approve).toHaveBeenCalledTimes(1);
  });

  it('keeps private title/tag text out of dry-run plans and approval previews', async () => {
    const a = await create('Public <private>hidden title</private>');
    await repos.pages.addTag(a.id, '<private>hidden tag</private>');
    const result = await call([{ page_id: a.id, title: 'Visible <private>hidden replacement</private>', add_tags: ['Public tag'] }]);
    expect(result.error).toBe(false);
    expect(result.text).not.toContain('hidden');
    expect(JSON.stringify(approve.mock.calls)).not.toContain('hidden');
    const dry = await call([{ page_id: a.id, title: 'Changed' }], true);
    expect(dry.text).not.toContain('hidden');
  });

  it('retains only the newest 50 batches while keeping historical grouped activity', async () => {
    const a = await create();
    for (let i = 0; i < 51; i++) expect((await call([{ page_id: a.id, title: `Version ${i}` }])).error).toBe(false);
    expect(await batches()).toHaveLength(50);
    expect((await repos.activity.listFiltered(ctx.workspaceId, { limit: 100 })).items).toHaveLength(51);
  });
});

describe('user-only batch undo', () => {
  it('preserves pre-existing unused tags and tags edited after the batch', async () => {
    const a = await create('Original');
    await repos.db.run('INSERT INTO tags(id, workspace_id, name, color) VALUES (?,?,?,?)', ['existing-unused', ctx.workspaceId, 'Existing', 'blue']);
    const first = await call([{ page_id: a.id, add_tags: ['Existing'] }]);
    expect(await repos.pageBatches.undo(ctx.workspaceId, first.json().batch_id)).toEqual({ restored_pages: 1, skipped: [] });
    expect(await repos.db.get('SELECT color FROM tags WHERE id = ?', ['existing-unused'])).toEqual({ color: 'blue' });
    const second = await call([{ page_id: a.id, title: 'Agent', add_tags: ['New'] }]);
    const newTag = (await repos.pages.pageTags(a.id))[0];
    await repos.db.run('UPDATE tags SET color = ? WHERE id = ?', ['red', newTag.id]);
    const undo = await repos.pageBatches.undo(ctx.workspaceId, second.json().batch_id);
    expect(undo).toEqual({ restored_pages: 1, skipped: [{ page_id: a.id, field: 'tags', reason: 'changed' }] });
    expect(await repos.pages.pageTags(a.id)).toMatchObject([{ id: newTag.id, color: 'red' }]);
  });

  it('reports a recreated tag name collision without clobbering that tag', async () => {
    const a = await create('Original');
    await repos.pages.addTag(a.id, 'Old', 'blue');
    const result = await call([{ page_id: a.id, title: 'Agent', remove_tags: ['Old'] }]);
    const other = await create();
    const later = await repos.pages.addTag(other.id, 'Old', 'red');
    const undo = await repos.pageBatches.undo(ctx.workspaceId, result.json().batch_id);
    expect(undo.skipped).toEqual([{ page_id: a.id, field: 'tags', reason: 'tagConflict' }]);
    expect(await repos.pages.pageTags(a.id)).toEqual([]);
    expect(await repos.pages.pageTags(other.id)).toEqual([later]);
  });

  it('keeps a later manual title edit, restores other fields, recreates a deleted tag with the same identity and refuses a second undo', async () => {
    const a = await create('Original');
    const b = await create('Parent');
    const tag = await repos.pages.addTag(a.id, 'Original tag', 'blue');
    const result = await call([{ page_id: a.id, title: 'Agent title', parent_id: b.id, add_tags: ['New'], remove_tags: ['Original tag'] }]);
    expect(await repos.db.get('SELECT * FROM tags WHERE id = ?', [tag.id])).toBeUndefined();
    await repos.pages.updateMeta(a.id, { title: 'Later manual title' });
    await repos.pages.saveContent(a.id, docFromParagraphs(['Later body']));
    expect(await repos.pageBatches.undo(ctx.workspaceId, result.json().batch_id)).toEqual({ restored_pages: 1, skipped: [{ page_id: a.id, field: 'title', reason: 'changed' }] });
    expect(await repos.pages.get(a.id)).toMatchObject({ title: 'Later manual title', parent_id: null, sort_order: a.sort_order, content_text: 'Later body' });
    expect(await repos.pages.pageTags(a.id)).toEqual([tag]);
    await expect(repos.pageBatches.undo(ctx.workspaceId, result.json().batch_id)).rejects.toThrow('already undone');
  });

  it('preserves later tag membership and manual move/position changes independently', async () => {
    const a = await create('Original');
    const b = await create('B');
    const c = await create('C');
    const result = await call([{ page_id: a.id, title: 'Agent', parent_id: b.id, add_tags: ['Batch'] }]);
    await repos.pages.addTag(a.id, 'Later');
    await repos.pages.move(a.id, c.id);
    const later = await repos.pages.get(a.id);
    const undo = await repos.pageBatches.undo(ctx.workspaceId, result.json().batch_id);
    expect(undo).toMatchObject({ restored_pages: 1 });
    expect(undo.skipped.map((s) => s.field).sort()).toEqual(['parent_id', 'sort_order', 'tags']);
    expect(await repos.pages.get(a.id)).toMatchObject({ title: 'Original', parent_id: c.id, sort_order: later!.sort_order });
    expect((await repos.pages.pageTags(a.id)).map((t) => t.name).sort()).toEqual(['Batch', 'Later']);
  });

  it.each(['trashed', 'deleted', 'cycle'])('skips a %s original parent without losing other restorations', async (kind) => {
    const parent = await create('Parent');
    const a = await create('Original', parent.id);
    const result = await call([{ page_id: a.id, title: 'Changed', parent_id: null }]);
    if (kind === 'trashed') await repos.pages.trash(parent.id);
    if (kind === 'deleted') await repos.db.run('DELETE FROM pages WHERE id = ?', [parent.id]);
    if (kind === 'cycle') await repos.pages.move(parent.id, a.id);
    const undo = await repos.pageBatches.undo(ctx.workspaceId, result.json().batch_id);
    expect(undo.restored_pages).toBe(1);
    expect(undo.skipped).toContainEqual({ page_id: a.id, field: 'parent_id', reason: kind === 'cycle' ? 'cycle' : 'unavailable' });
    expect(await repos.pages.get(a.id)).toMatchObject({ title: 'Original', parent_id: null });
  });

  it('skips missing/trashed pages and rejects a foreign workspace undo', async () => {
    const a = await create();
    const result = await call([{ page_id: a.id, title: 'Changed' }]);
    const other = await repos.workspaces.create('Other');
    await expect(repos.pageBatches.undo(other.id, result.json().batch_id)).rejects.toThrow('no longer available');
    await repos.pages.trash(a.id);
    expect(await repos.pageBatches.undo(ctx.workspaceId, result.json().batch_id)).toMatchObject({ restored_pages: 0, skipped: [{ field: 'page', reason: 'unavailable' }] });
  });

  it('rolls back undo and leaves it available when the final page write fails', async () => {
    const a = await create('A');
    const b = await create('B');
    const result = await call([{ page_id: a.id, title: 'Changed A' }, { page_id: b.id, title: 'Changed B' }]);
    await repos.db.run(`CREATE TRIGGER fail_undo BEFORE UPDATE ON pages WHEN NEW.id = '${b.id}' BEGIN SELECT RAISE(ABORT, 'undo failure'); END`);
    await expect(repos.pageBatches.undo(ctx.workspaceId, result.json().batch_id)).rejects.toThrow('undo failure');
    expect(await repos.pages.get(a.id)).toMatchObject({ title: 'Changed A' });
    expect(await repos.db.get('SELECT undone_at FROM page_batches')).toEqual({ undone_at: null });
  });

  it('records ordinary page and tag changes in sync without syncing undo history', async () => {
    const a = await create();
    await enableSync(repos.db, { deviceName: 'Batch PC' });
    await repos.db.run('DELETE FROM sync_ops');
    const result = await call([{ page_id: a.id, title: 'Synced title', add_tags: ['Synced tag'] }]);
    const tables = (await repos.db.all<{ tbl: string }>('SELECT DISTINCT tbl FROM sync_ops')).map((r) => r.tbl);
    expect(tables.sort()).toEqual(['page_tags', 'pages', 'tags']);
    await repos.db.run('DELETE FROM sync_ops');
    await repos.pageBatches.undo(ctx.workspaceId, result.json().batch_id);
    expect((await repos.db.all<{ tbl: string }>('SELECT DISTINCT tbl FROM sync_ops')).map((r) => r.tbl).sort()).toEqual(['page_tags', 'pages', 'tags']);
  });

  it('round-trips undo records through backup/restore and can still undo', async () => {
    const a = await create('Original');
    const tag = await repos.pages.addTag(a.id, 'Gone', 'blue');
    const result = await call([{ page_id: a.id, title: 'Changed', remove_tags: ['Gone'] }]);
    const blobs = memoryBlobs();
    const backup = await createBackup(repos.db, blobs);
    await repos.pageBatches.undo(ctx.workspaceId, result.json().batch_id);
    await restoreBackup(repos.db, backup, blobs);
    expect(await repos.pages.get(a.id)).toMatchObject({ title: 'Changed' });
    await repos.pageBatches.undo(ctx.workspaceId, result.json().batch_id);
    expect(await repos.pages.pageTags(a.id)).toEqual([tag]);
  });

  it('migrates v14 without losing pages/activity or disabling page sync triggers', async () => {
    const driver = new NodeDriver(':memory:');
    const db = new Database(driver);
    try {
      await migrate(db, migrations.filter((m) => m.version <= 14));
      await db.run("INSERT INTO workspaces(id, name, created_at, updated_at) VALUES ('old-ws','Old',1,1)");
      await db.run("INSERT INTO pages(id, workspace_id, title, created_at, updated_at) VALUES ('old-page','old-ws','Old page',1,1)");
      await db.run("INSERT INTO agent_activity(id,workspace_id,client,action,page_id,created_at) VALUES ('old-activity','old-ws','Agent','rename_page','old-page',1)");
      expect(await migrate(db)).toBe(LATEST_VERSION - 14);
      expect(await db.get('SELECT MAX(version) AS v FROM schema_migrations')).toEqual({ v: LATEST_VERSION });
      expect(await db.get('SELECT batch_id FROM agent_activity')).toEqual({ batch_id: null });
      const migrated = createRepos(db);
      const changes = [{ page_id: 'old-page', title: 'New', add_tags: [], remove_tags: [] }];
      const plan = await migrated.pageBatches.plan('old-ws', changes);
      await migrated.pageBatches.apply('old-ws', 'Agent', changes, plan, async () => {});
      expect(await migrated.pages.get('old-page')).toMatchObject({ title: 'New' });
    } finally { await driver.close(); }
  });
});
