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
  type SyncBatch,
} from '../../src/core/sync/engine';
import { ensureDailyNote } from '../../src/features/daily-notes/daily';
import { search } from '../../src/search/search';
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
    for (const r of [a, b]) {
      const bodies = [(await r.pages.get(page.id))?.content_json, (await r.pages.get(copyId))?.content_json].join('\n');
      expect(bodies).toContain('laptop version');
      expect(bodies).toContain('desk version, edited again');
      expect((await r.pages.get(copyId))?.title).toMatch(/^Draft \(conflict copy, \d{4}-\d{2}-\d{2}\)$/);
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

  it('keeps a child created under a page another PC deleted, at the top level', async () => {
    const a = await pc('A');
    const b = await pc('B');
    const ws = await a.workspaces.create('W');
    const page = await a.pages.create({ workspaceId: ws.id, title: 'Gone' });
    const moved = await a.pages.create({ workspaceId: ws.id, title: 'Moved' });
    await sync(a, b);
    const child = await b.pages.create({ workspaceId: ws.id, parentId: page.id, title: 'Late child', content: docFromParagraphs(['keep me']) });
    await b.pages.move(moved.id, page.id);
    await tick();
    await a.pages.trash(page.id);
    await a.pages.purge(page.id);
    const res = await sync(a, b);
    for (const r of [a, b]) {
      expect(await r.pages.get(page.id)).toBeFalsy();
      expect((await r.pages.get(child.id))?.parent_id).toBeNull();
      expect((await r.pages.get(moved.id))?.parent_id).toBeNull();
    }
    const rescued = [...(res.a?.conflicts ?? []), ...(res.b?.conflicts ?? [])].filter((c) => c.kind === 'moved-to-top');
    expect(rescued.length).toBeGreaterThanOrEqual(2);
    expect(await syncedData(b)).toEqual(await syncedData(a));
  });

  it('undoes concurrent moves that would put two pages inside each other', async () => {
    const a = await pc('A');
    const b = await pc('B');
    const ws = await a.workspaces.create('W');
    const x = await a.pages.create({ workspaceId: ws.id, title: 'X' });
    const y = await a.pages.create({ workspaceId: ws.id, title: 'Y' });
    await sync(a, b);
    await a.pages.move(x.id, y.id);
    await tick();
    await b.pages.move(y.id, x.id);
    const res = await sync(a, b);
    await sync(a, b); // the fix is an ordinary change and reaches the other PC
    const loops = [...(res.a?.conflicts ?? []), ...(res.b?.conflicts ?? [])].filter((c) => c.kind === 'moved-to-top' && c.reason === 'loop');
    expect(loops.length).toBeGreaterThan(0);
    expect(await syncedData(b)).toEqual(await syncedData(a));
    for (const r of [a, b]) {
      const parents = await r.db.all<{ id: string; parent_id: string | null }>('SELECT id, parent_id FROM pages WHERE id IN (?, ?) ORDER BY id', [x.id, y.id]);
      expect(parents.filter((p) => p.parent_id === null)).toHaveLength(1);
      // Walking the subtree ends (trashing used to loop forever on a loop).
      await r.pages.trash(parents.find((p) => p.parent_id === null)!.id);
    }
  });

  it('merges tags with the same name into the older tag on both PCs', async () => {
    const a = await pc('A');
    const b = await pc('B');
    const ws = await a.workspaces.create('W');
    const p1 = await a.pages.create({ workspaceId: ws.id, title: 'One' });
    const p2 = await a.pages.create({ workspaceId: ws.id, title: 'Two' });
    await sync(a, b);
    const older = await a.pages.addTag(p1.id, 'work');
    await tick();
    await b.pages.addTag(p2.id, 'work', 'red');
    const res = await sync(a, b);
    expect([...(res.a?.conflicts ?? []), ...(res.b?.conflicts ?? [])].some((c) => c.kind === 'tag-merged')).toBe(true);
    for (const r of [a, b]) {
      const tags = await r.pages.listTags(ws.id);
      expect(tags.map((t) => t.id)).toEqual([older.id]);
      // The newer tag's colour was set later, so it wins on the kept tag.
      expect(tags[0].color).toBe('red');
      expect((await r.pages.pageTags(p1.id)).map((t) => t.id)).toEqual([older.id]);
      expect((await r.pages.pageTags(p2.id)).map((t) => t.id)).toEqual([older.id]);
    }
    expect(await syncedData(b)).toEqual(await syncedData(a));
  });

  it('rebuilds text, links and search for changes from another PC', async () => {
    const a = await pc('A');
    const b = await pc('B');
    const ws = await a.workspaces.create('W');
    const target = await a.pages.create({ workspaceId: ws.id, title: 'Target' });
    const page = await a.pages.create({ workspaceId: ws.id, title: 'Zebra' });
    await a.pages.saveContent(page.id, {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'quokka ' }, { type: 'pageMention', attrs: { id: target.id, label: 'Target' } }] }],
    });
    await sync(a, b);
    expect((await b.pages.get(page.id))?.content_text).toContain('quokka');
    expect(await b.db.all('SELECT source_id, target_id FROM page_links')).toEqual([{ source_id: page.id, target_id: target.id }]);
    const hits = await search(b.db, 'quokka', { workspaceId: ws.id, mode: 'fulltext' });
    expect(hits.map((h) => h.refId)).toContain(page.id);

    await a.pages.saveContent(page.id, docFromParagraphs(['wombat only']));
    await sync(a, b);
    expect(await search(b.db, 'quokka', { workspaceId: ws.id, mode: 'fulltext' })).toEqual([]);
    expect(await b.db.all('SELECT * FROM page_links')).toEqual([]);
    // The body that was replaced stays in this PC's page history.
    expect((await b.pages.listSnapshots(page.id)).some((s) => s.content_json.includes('quokka'))).toBe(true);

    await a.pages.trash(page.id);
    await sync(a, b);
    expect(await search(b.db, 'wombat', { workspaceId: ws.id, mode: 'fulltext' })).toEqual([]);
  });

  it('records links to a page that arrives in a later batch', async () => {
    const a = await pc('A');
    const b = await pc('B');
    const ws = await a.workspaces.create('W');
    await sync(a, b);
    const target = await a.pages.create({ workspaceId: ws.id, title: 'Late target' });
    const first = await exportBatch(a.db);
    await markExported(a.db, first!.seqTo);
    const source = await a.pages.create({
      workspaceId: ws.id,
      title: 'Source',
      content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'pageMention', attrs: { id: target.id, label: 'x' } }] }] },
    });
    expect(source.id).toBeTruthy();
    // B gets the page with the link first; the target only arrives later.
    const second = await exportBatch(a.db);
    await markExported(a.db, second!.seqTo);
    const early = await applyBatches(b.db, [second!]);
    expect(early.batches).toBe(0);
    expect(early.waiting).toHaveLength(1);
    await applyBatches(b.db, [second!, first!]);
    expect(await b.db.all('SELECT source_id, target_id FROM page_links')).toEqual([{ source_id: source.id, target_id: target.id }]);
  });

  it('applies batches of one PC in order, waits for what their writer had merged, and skips duplicates', async () => {
    const a = await pc('A');
    const b = await pc('B');
    const c = await pc('C');
    const ws = await a.workspaces.create('W');
    const fromA = await exportBatch(a.db);
    await markExported(a.db, fromA!.seqTo);
    await applyBatches(b.db, [fromA!]);
    // B edits the workspace A created; C must not get B's change before A's.
    await b.db.run('UPDATE workspaces SET name = ? WHERE id = ?', ['Renamed', ws.id]);
    const fromB = await exportBatch(b.db);
    expect(fromB!.seen[fromA!.device]).toBe(fromA!.seqTo);
    const waiting = await applyBatches(c.db, [fromB!]);
    expect(waiting.batches).toBe(0);
    expect(waiting.waiting).toEqual([{ device: fromB!.device, after: fromB!.after, seqTo: fromB!.seqTo }]);
    const done = await applyBatches(c.db, [fromB!, fromA!]);
    expect(done.batches).toBe(2);
    expect(done.skipped).toEqual([]);
    expect((await c.db.get<{ name: string }>('SELECT name FROM workspaces WHERE id = ?', [ws.id]))?.name).toBe('Renamed');
    const again = await applyBatches(c.db, [fromA!, fromB!]);
    expect(again).toMatchObject({ batches: 0, duplicates: 2 });
    expect((await syncStatus(c.db)).peers.map((p) => p.name).sort()).toEqual(['A', 'B']);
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

  it('converges after random offline edits on three PCs with files arriving in any order', async () => {
    let seed = Number(process.env.SYNC_SEED ?? 7);
    const rand = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return Math.floor(seed / 65536) % n;
    };
    const pcs = [await pc('A'), await pc('B'), await pc('C')];
    const ws = await pcs[0].workspaces.create('W');
    // A shared folder: every batch ever written; each PC reads a random subset each time.
    const folder: SyncBatch[] = [];
    const write = async (r: Repos) => {
      const batch = await exportBatch(r.db, 1 + rand(40));
      if (batch) {
        folder.push(batch);
        await markExported(r.db, batch.seqTo);
      }
    };
    const read = async (r: Repos, all = false) => {
      const subset = folder.filter(() => all || rand(3) > 0).sort(() => rand(3) - 1);
      await applyBatches(r.db, subset);
    };
    await write(pcs[0]);
    for (const r of pcs) await read(r, true);
    const words = ['alpha', 'beta', 'gamma', 'delta'];
    for (let round = 0; round < 8; round++) {
      for (const r of pcs) {
        for (let i = 0; i < 5; i++) {
          const live = await r.db.all<{ id: string }>('SELECT id FROM pages WHERE workspace_id = ? AND deleted_at IS NULL ORDER BY id', [ws.id]);
          const pick = live.length ? live[rand(live.length)] : null;
          const other = live.length ? live[rand(live.length)] : null;
          const action = pick ? rand(8) : 0;
          try {
            if (action === 0) await r.pages.create({ workspaceId: ws.id, parentId: pick && rand(2) ? pick.id : null, title: words[rand(4)] });
            else if (action === 1) await r.pages.updateMeta(pick!.id, { title: `${words[rand(4)]} ${round}` });
            else if (action === 2) await r.pages.saveContent(pick!.id, docFromParagraphs([`${words[rand(4)]} ${round}`]));
            else if (action === 3) await r.pages.addTag(pick!.id, words[rand(4)], ['gray', 'red'][rand(2)]);
            else if (action === 4) await r.pages.trash(pick!.id);
            else if (action === 5) await r.pages.move(pick!.id, rand(3) ? other!.id : null);
            else if (action === 6) await r.pages.restore(pick!.id);
            else {
              await r.pages.trash(pick!.id);
              await r.pages.purge(pick!.id);
            }
          } catch {
            // Moves into a page's own subtree are refused by the app, as for a user.
          }
          await tick();
        }
        if (rand(2)) await write(r);
        if (rand(2)) await read(r);
      }
    }
    // Everyone writes what is left, then reads everything until nothing changes.
    // Merging can record follow-up changes (conflict copies, undone loops), so repeat until quiet.
    for (let pass = 0; pass < 10; pass++) {
      for (const r of pcs) await write(r);
      for (const r of pcs) await read(r, true);
      if ((await Promise.all(pcs.map((r) => syncStatus(r.db)))).every((st) => st.pending === 0)) break;
    }
    const [first, ...rest] = await Promise.all(pcs.map(syncedData));
    for (const other of rest) for (const table of Object.keys(first)) expect(other[table], table).toEqual(first[table]);
    for (const r of pcs) {
      // No page sits inside its own subtree, and derived text matches the body.
      const loops = await r.db.get<{ n: number }>(
        `WITH RECURSIVE up(start, id, depth) AS (SELECT id, parent_id, 1 FROM pages WHERE parent_id IS NOT NULL
           UNION ALL SELECT up.start, p.parent_id, depth + 1 FROM up JOIN pages p ON p.id = up.id WHERE p.parent_id IS NOT NULL AND depth < 200)
         SELECT COUNT(*) AS n FROM up WHERE start = id`,
      );
      expect(loops?.n).toBe(0);
      expect((await syncStatus(r.db)).pending).toBe(0);
    }
  });
});
