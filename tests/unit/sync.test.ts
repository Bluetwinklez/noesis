import { describe, expect, it } from 'vitest';
import { docFromParagraphs } from '../../src/core/doc';
import type { Repos } from '../../src/core/store';
import { createBackup, restoreBackup } from '../../src/core/backup';
import { LOCAL_TABLES, SYNC_TABLES } from '../../src/core/sync/schema';
import {
  applyBatches,
  disableSync,
  enableSync,
  exportBatch,
  markExported,
  SyncSchemaError,
  syncStatus,
  type ApplyResult,
} from '../../src/core/sync/engine';
import { ensureDailyNote } from '../../src/features/daily-notes/daily';
import { memoryBlobs, memoryStore } from '../helpers';

async function pc(name: string): Promise<Repos> {
  const repos = await memoryStore();
  await enableSync(repos.db, { deviceName: name });
  return repos;
}

/** Both PCs hand over what they have, then each applies the other's batch (as a shared folder would). */
async function sync(a: Repos, b: Repos): Promise<{ a: ApplyResult | null; b: ApplyResult | null }> {
  const fromA = await exportBatch(a.db);
  const fromB = await exportBatch(b.db);
  if (fromA) await markExported(a.db, fromA.seqTo);
  if (fromB) await markExported(b.db, fromB.seqTo);
  return {
    b: fromA ? await applyBatches(b.db, [fromA]) : null,
    a: fromB ? await applyBatches(a.db, [fromB]) : null,
  };
}

/** Synced columns of every synced table, so two PCs can be compared. */
async function syncedData(r: Repos) {
  const out: Record<string, unknown[]> = {};
  for (const t of SYNC_TABLES) {
    const rows = await r.db.all(`SELECT ${t.columns.join(', ')} FROM ${t.name} ORDER BY ${t.key.join(', ')}`);
    out[t.name] = rows;
  }
  return out;
}

const tick = () => new Promise((r) => setTimeout(r, 2));

describe('sync schema', () => {
  it('covers every table: synced columns plus local columns match the real table', async () => {
    const r = await memoryStore();
    const tables = (
      await r.db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    ).map((x) => x.name);
    const listed = new Set([...SYNC_TABLES.map((t) => t.name), ...LOCAL_TABLES]);
    // FTS tables and their shadow tables are derived search data.
    const unlisted = tables.filter((t) => !listed.has(t) && !t.startsWith('search_index') && !t.startsWith('chunks_fts'));
    expect(unlisted).toEqual([]);
    for (const t of SYNC_TABLES) {
      const cols = (await r.db.all<{ name: string }>(`PRAGMA table_info(${t.name})`)).map((c) => c.name).sort();
      expect([...t.columns, ...(t.local ?? [])].sort(), t.name).toEqual(cols);
      expect(t.key.every((k) => t.columns.includes(k)), t.name).toBe(true);
    }
  });

  it('logs nothing while sync is off', async () => {
    const r = await memoryStore();
    const ws = await r.workspaces.create('Off');
    await r.pages.create({ workspaceId: ws.id, title: 'Quiet' });
    expect(await r.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM sync_ops')).toEqual({ n: 0 });
    expect((await syncStatus(r.db)).mode).toBe('off');
  });
});

describe('sync between two PCs', () => {
  it('sends existing data on first enable and converges', async () => {
    const a = await memoryStore();
    const ws = await a.workspaces.create('Home');
    const parent = await a.pages.create({ workspaceId: ws.id, title: 'Parent' });
    const child = await a.pages.create({ workspaceId: ws.id, parentId: parent.id, title: 'Child', content: docFromParagraphs(['hello']) });
    await a.pages.addTag(child.id, 'idea');
    const { snapshotOps } = await enableSync(a.db, { deviceName: 'Desk' });
    expect(snapshotOps).toBeGreaterThanOrEqual(5);
    // Enabling again does not take a second snapshot.
    expect((await enableSync(a.db, { deviceName: 'Desk' })).snapshotOps).toBe(0);

    const b = await pc('Laptop');
    const res = await sync(a, b);
    expect(res.b?.skipped).toEqual([]);
    expect(await syncedData(b)).toEqual(await syncedData(a));
    expect((await b.pages.get(child.id))?.content_text).toBe('hello');
  });

  it('merges edits of different fields of the same page', async () => {
    const a = await pc('A');
    const b = await pc('B');
    const ws = await a.workspaces.create('W');
    const page = await a.pages.create({ workspaceId: ws.id, title: 'Plan' });
    await sync(a, b);
    await a.pages.updateMeta(page.id, { icon: '🚀' });
    await tick();
    await b.pages.updateMeta(page.id, { is_favorite: 1 });
    await sync(a, b);
    for (const r of [a, b]) {
      const p = await r.pages.get(page.id);
      expect(p?.icon).toBe('🚀');
      expect(p?.is_favorite).toBe(1);
    }
    expect(await syncedData(b)).toEqual(await syncedData(a));
  });

  it('a later edit of a field wins without a conflict when the writer had seen the earlier one', async () => {
    const a = await pc('A');
    const b = await pc('B');
    const ws = await a.workspaces.create('W');
    const page = await a.pages.create({ workspaceId: ws.id, title: 'Notes' });
    await a.pages.saveContent(page.id, docFromParagraphs(['one']));
    await sync(a, b);
    await b.pages.saveContent(page.id, docFromParagraphs(['two']));
    const res = await sync(a, b);
    expect(res.a?.conflicts).toEqual([]);
    expect((await a.pages.get(page.id))?.content_text).toBe('two');
  });

  it('keeps both bodies when two PCs edit the same page offline', async () => {
    const a = await pc('Desk');
    const b = await pc('Laptop');
    const ws = await a.workspaces.create('W');
    const page = await a.pages.create({ workspaceId: ws.id, title: 'Draft' });
    await sync(a, b);
    await a.pages.saveContent(page.id, docFromParagraphs(['desk version']));
    await a.pages.saveContent(page.id, docFromParagraphs(['desk version, edited again']));
    await tick();
    await b.pages.saveContent(page.id, docFromParagraphs(['laptop version']));
    // Repeated saves of one field are folded into one op.
    const pendingA = await exportBatch(a.db);
    expect(pendingA?.ops.filter((o) => o.col === 'content_json')).toHaveLength(1);

    const res = await sync(a, b);
    const conflicts = [...(res.a?.conflicts ?? []), ...(res.b?.conflicts ?? [])].filter((c) => c.kind === 'page-content');
    expect(conflicts).toHaveLength(2);
    const ids = new Set(conflicts.map((c) => (c.kind === 'page-content' ? c.copyId : '')));
    expect(ids.size).toBe(1); // both PCs created the same copy
    const copyId = [...ids][0];
    // Which side wins depends on the clocks; what matters is that both bodies survive, the same way on both PCs.
    const kept = (await a.pages.get(page.id))?.content_json ?? '';
    const loserName = kept.includes('laptop version') ? 'Desk' : 'Laptop';
    for (const r of [a, b]) {
      const bodies = [(await r.pages.get(page.id))?.content_json, (await r.pages.get(copyId))?.content_json].join('\n');
      expect(bodies).toContain('laptop version');
      expect(bodies).toContain('desk version, edited again');
      expect((await r.pages.get(copyId))?.title).toMatch(new RegExp(`^Draft \\(conflict, ${loserName}, \\d{4}-\\d{2}-\\d{2}\\)$`));
    }
    expect(await syncedData(b)).toEqual(await syncedData(a));
  });

  it('a delete wins over edits made before it was seen', async () => {
    const a = await pc('A');
    const b = await pc('B');
    const ws = await a.workspaces.create('W');
    const page = await a.pages.create({ workspaceId: ws.id, title: 'Old' });
    const child = await a.pages.create({ workspaceId: ws.id, parentId: page.id, title: 'Kid' });
    await sync(a, b);
    await b.pages.updateMeta(child.id, { title: 'Renamed kid' });
    await tick();
    await a.pages.trash(page.id);
    await a.pages.purge(page.id);
    const res = await sync(a, b);
    expect(res.a?.skipped.map((s) => s.reason)).toContain('deleted');
    for (const r of [a, b]) {
      expect(await r.pages.get(page.id)).toBeFalsy();
      expect(await r.pages.get(child.id)).toBeFalsy();
    }
    expect(await syncedData(b)).toEqual(await syncedData(a));
  });

  it('drops a child created under a page another PC deleted', async () => {
    const a = await pc('A');
    const b = await pc('B');
    const ws = await a.workspaces.create('W');
    const page = await a.pages.create({ workspaceId: ws.id, title: 'Gone' });
    await sync(a, b);
    await b.pages.create({ workspaceId: ws.id, parentId: page.id, title: 'Late child' });
    await tick();
    await a.pages.trash(page.id);
    await a.pages.purge(page.id);
    const res = await sync(a, b);
    expect(res.a?.skipped.map((s) => s.reason)).toContain('missing parent');
    expect(await syncedData(b)).toEqual(await syncedData(a));
  });

  it('merges tags with the same name and keeps page tags pointing at one tag', async () => {
    const a = await pc('A');
    const b = await pc('B');
    const ws = await a.workspaces.create('W');
    const p1 = await a.pages.create({ workspaceId: ws.id, title: 'One' });
    const p2 = await a.pages.create({ workspaceId: ws.id, title: 'Two' });
    await sync(a, b);
    await a.pages.addTag(p1.id, 'work');
    await tick();
    await b.pages.addTag(p2.id, 'work');
    const res = await sync(a, b);
    expect([...(res.a?.conflicts ?? []), ...(res.b?.conflicts ?? [])].some((c) => c.kind === 'tag-merged')).toBe(true);
    for (const r of [a, b]) {
      const tags = await r.pages.listTags(ws.id);
      expect(tags.filter((t) => t.name === 'work')).toHaveLength(1);
      expect((await r.pages.pageTags(p1.id)).map((t) => t.name)).toEqual(['work']);
      expect((await r.pages.pageTags(p2.id)).map((t) => t.name)).toEqual(['work']);
    }
  });

  it('keeps the earlier daily note when two PCs create one for the same day', async () => {
    const a = await pc('A');
    const b = await pc('B');
    const ws = await a.workspaces.create('W');
    await sync(a, b);
    const day = new Date(2026, 11, 7, 9);
    const first = await ensureDailyNote(a, ws.id, day, { format: 'iso', lang: 'en' });
    await tick();
    await new Promise((r) => setTimeout(r, 50));
    const second = await ensureDailyNote(b, ws.id, day, { format: 'iso', lang: 'en' });
    expect(second.id).not.toBe(first.id);
    const res = await sync(a, b);
    expect([...(res.a?.conflicts ?? []), ...(res.b?.conflicts ?? [])].some((c) => c.kind === 'daily-note')).toBe(true);
    for (const r of [a, b]) {
      const row = await r.db.get<{ page_id: string }>('SELECT page_id FROM daily_notes WHERE workspace_id = ? AND day = ?', [ws.id, '2026-12-07']);
      expect(row?.page_id).toBe(first.id);
    }
  });

  it('does not log remote changes it applies, so nothing echoes back', async () => {
    const a = await pc('A');
    const b = await pc('B');
    const ws = await a.workspaces.create('W');
    await a.pages.create({ workspaceId: ws.id, title: 'Echo' });
    await sync(a, b);
    expect((await syncStatus(b.db)).pending).toBe(0);
    expect((await syncStatus(b.db)).mode).toBe('on');
  });

  it('refuses batches from a newer schema and damaged batches', async () => {
    const a = await pc('A');
    const b = await pc('B');
    await a.workspaces.create('W');
    const batch = await exportBatch(a.db);
    await expect(applyBatches(b.db, [{ ...batch!, schema: batch!.schema + 1 }])).rejects.toBeInstanceOf(SyncSchemaError);
    await expect(applyBatches(b.db, [{ ...batch!, format: 'other' }])).rejects.toThrow(/damaged/);
    expect(await b.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM workspaces')).toEqual({ n: 0 });
  });

  it('stops logging when turned off', async () => {
    const a = await pc('A');
    await disableSync(a.db);
    await a.workspaces.create('W');
    expect(await exportBatch(a.db)).toBeNull();
  });

  it('restoring a backup turns sync off and forgets the device', async () => {
    const a = await pc('A');
    const ws = await a.workspaces.create('W');
    await a.pages.create({ workspaceId: ws.id, title: 'Kept' });
    const blobs = memoryBlobs();
    const bytes = await createBackup(a.db, blobs);
    await restoreBackup(a.db, bytes, blobs);
    const status = await syncStatus(a.db);
    expect(status).toMatchObject({ mode: 'off', device: '', pending: 0 });
    // Rejoining takes a new snapshot of the restored data under a new device id.
    const again = await enableSync(a.db, { deviceName: 'A' });
    expect(again.snapshotOps).toBeGreaterThanOrEqual(2);
  });

  it('converges after random offline edits on both PCs', async () => {
    let seed = Number(process.env.SYNC_SEED ?? 7);
    const rand = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % n;
    };
    const a = await pc('A');
    const b = await pc('B');
    const ws = await a.workspaces.create('W');
    await sync(a, b);
    const words = ['alpha', 'beta', 'gamma', 'delta'];
    for (let round = 0; round < 6; round++) {
      for (const r of [a, b]) {
        for (let i = 0; i < 6; i++) {
          const pages = await r.db.all<{ id: string; deleted_at: number | null }>('SELECT id, deleted_at FROM pages WHERE kind = ? ORDER BY id', ['page']);
          const live = pages.filter((p) => !p.deleted_at);
          const pick = live.length ? live[rand(live.length)] : null;
          const action = pick ? rand(6) : 0;
          if (action === 0) await r.pages.create({ workspaceId: ws.id, parentId: pick && rand(2) ? pick.id : null, title: words[rand(4)] });
          else if (action === 1) await r.pages.updateMeta(pick!.id, { title: `${words[rand(4)]} ${round}` });
          else if (action === 2) await r.pages.saveContent(pick!.id, docFromParagraphs([`${words[rand(4)]} ${round}`]));
          else if (action === 3) await r.pages.addTag(pick!.id, words[rand(4)]);
          else if (action === 4) await r.pages.trash(pick!.id);
          else {
            await r.pages.trash(pick!.id);
            await r.pages.purge(pick!.id);
          }
          await tick();
        }
      }
      if (rand(2)) await sync(a, b);
    }
    await sync(a, b);
    await sync(a, b);
    expect(await syncedData(b)).toEqual(await syncedData(a));
  });
});
