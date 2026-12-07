/**
 * Sync core: turning the local change log into batches and merging batches from other PCs
 * (docs/architecture/sync-design.md). Transport-independent: a shared folder (phase 1) or a
 * server only moves `SyncBatch` objects around.
 *
 * Merge rules:
 *  - every field merges on its own, last writer wins by hybrid logical clock (ties: device id);
 *  - two PCs that both changed a page body without seeing each other's edit keep the winner in
 *    place and the other version as a "conflict" sibling page, so no text is lost;
 *  - a delete wins over edits made before it was seen; a row re-added later comes back;
 *  - tags with the same name merge; two daily notes for the same day keep the earlier one.
 */
import type { Database, Executor, SqlValue } from '../db/driver';
import { LATEST_VERSION } from '../db/migrations';
import { uid } from '../../lib/util';
import { SYNC_TABLES, syncTable, type SyncTable } from './schema';

export const SYNC_FORMAT = 'noesis-sync';

export interface SyncOp {
  hlc: number;
  tbl: string;
  key: (string | number)[];
  /** Column name, '*' for a whole new row (value is a JSON object), '-' for a delete. */
  col: string;
  /** JSON text. */
  value: string | null;
  /** The version of this field the writer had seen before changing it (0: none). */
  prev: number;
}

export interface SyncBatch {
  format: typeof SYNC_FORMAT;
  version: 1;
  /** Schema version of the writer; a PC never applies a batch from a newer schema. */
  schema: number;
  device: string;
  deviceName: string;
  seqFrom: number;
  seqTo: number;
  ops: SyncOp[];
}

export type SyncConflict =
  | { kind: 'page-content'; pageId: string; copyId: string; otherDevice: string }
  | { kind: 'daily-note'; workspaceId: string; day: string; keptPageId: string; otherPageId: string }
  | { kind: 'tag-merged'; name: string; localId: string; remoteId: string };

export interface ApplyResult {
  applied: number;
  skipped: { op: SyncOp; device: string; reason: string }[];
  conflicts: SyncConflict[];
  /** Pages whose content or metadata changed: their search index and links need refreshing. */
  touchedPages: string[];
}

export class SyncSchemaError extends Error {}

export type SyncMode = 'off' | 'on' | 'applying';

interface Version {
  hlc: number;
  device: string;
}
const newer = (a: Version, b: Version) => a.hlc > b.hlc || (a.hlc === b.hlc && a.device > b.device);

async function meta(ex: Executor, key: string): Promise<string> {
  return (await ex.get<{ value: string }>('SELECT value FROM sync_meta WHERE key = ?', [key]))?.value ?? '';
}
const setMeta = (ex: Executor, key: string, value: string) =>
  ex.run('INSERT INTO sync_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', [key, value]);

export async function syncStatus(db: Executor) {
  const pending = (await db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM sync_ops WHERE seq > (SELECT CAST(value AS INTEGER) FROM sync_meta WHERE key = 'exported')`))?.n ?? 0;
  return { mode: (await meta(db, 'mode')) as SyncMode, device: await meta(db, 'device'), deviceName: await meta(db, 'device_name'), pending: Number(pending) };
}

/**
 * Turns sync on for this PC. The first time, every existing row is recorded as a new-row op so
 * other PCs receive what was here before sync started.
 */
export async function enableSync(db: Database, opts: { deviceName: string; now?: number }): Promise<{ device: string; snapshotOps: number }> {
  return db.transaction(async (tx) => {
    let device = await meta(tx, 'device');
    if (!device) {
      device = uid();
      await setMeta(tx, 'device', device);
    }
    await setMeta(tx, 'device_name', opts.deviceName.trim().slice(0, 80) || 'PC');
    let snapshotOps = 0;
    if ((await meta(tx, 'snapshot')) !== '1') {
      snapshotOps = await snapshot(tx, device, opts.now ?? Date.now());
      await setMeta(tx, 'snapshot', '1');
    }
    await setMeta(tx, 'mode', 'on');
    return { device, snapshotOps };
  });
}

export async function disableSync(db: Database) {
  await db.run(`UPDATE sync_meta SET value = 'off' WHERE key = 'mode'`);
}

/** Forgets all sync state of this PC (after restoring a backup, or to rejoin as a new device). */
export async function resetSync(ex: Executor) {
  for (const t of ['sync_ops', 'sync_versions', 'sync_aliases']) await ex.run(`DELETE FROM ${t}`);
  await ex.run(`UPDATE sync_meta SET value = CASE key WHEN 'mode' THEN 'off' WHEN 'exported' THEN '0' ELSE '' END WHERE key IN ('mode', 'device', 'exported', 'snapshot')`);
}

/** Rows that reference other rows of the same table come after them. */
function selfOrder(t: SyncTable, rows: Record<string, unknown>[]): Record<string, unknown>[] {
  const refs = t.name === 'pages' ? ['parent_id'] : t.name === 'tasks' ? ['parent_id', 'next_task_id'] : [];
  if (!refs.length) return rows;
  const pending = new Map(rows.map((r) => [String(r.id), r]));
  const out: Record<string, unknown>[] = [];
  while (pending.size) {
    let progressed = false;
    for (const [id, r] of pending) {
      if (refs.every((c) => r[c] == null || !pending.has(String(r[c])) || r[c] === id)) {
        out.push(r);
        pending.delete(id);
        progressed = true;
      }
    }
    if (!progressed) {
      out.push(...pending.values()); // a reference cycle: keep the rest as is
      break;
    }
  }
  return out;
}

async function snapshot(tx: Executor, device: string, now: number): Promise<number> {
  let hlc = Number((await tx.get<{ hlc: number }>('SELECT hlc FROM sync_clock WHERE id = 1'))?.hlc ?? 0);
  let n = 0;
  for (const t of SYNC_TABLES) {
    const rows = selfOrder(t, await tx.all(`SELECT ${t.columns.join(', ')} FROM ${t.name}`));
    for (const r of rows) {
      hlc = Math.max(hlc + 1, now);
      const key = JSON.stringify(t.key.map((k) => r[k]));
      await tx.run(`INSERT INTO sync_ops(hlc, tbl, row_key, col, value, prev) VALUES (?, ?, ?, '*', ?, 0)`, [hlc, t.name, key, JSON.stringify(r)]);
      await tx.run(`INSERT OR REPLACE INTO sync_versions(tbl, row_key, col, hlc, device) VALUES (?, ?, '*', ?, ?)`, [t.name, key, hlc, device]);
      n++;
    }
  }
  await tx.run('UPDATE sync_clock SET hlc = MAX(hlc, ?) WHERE id = 1', [hlc]);
  return n;
}

/** The changes not yet handed to the transport, or null when there are none. */
export async function exportBatch(db: Executor, limit = 5000): Promise<SyncBatch | null> {
  const exported = Number(await meta(db, 'exported')) || 0;
  const rows = await db.all<{ seq: number; hlc: number; tbl: string; row_key: string; col: string; value: string | null; prev: number }>(
    'SELECT seq, hlc, tbl, row_key, col, value, prev FROM sync_ops WHERE seq > ? ORDER BY seq LIMIT ?',
    [exported, limit],
  );
  if (!rows.length) return null;
  return {
    format: SYNC_FORMAT,
    version: 1,
    schema: LATEST_VERSION,
    device: await meta(db, 'device'),
    deviceName: await meta(db, 'device_name'),
    seqFrom: rows[0].seq,
    seqTo: rows[rows.length - 1].seq,
    ops: rows.map((r) => ({ hlc: Number(r.hlc), tbl: r.tbl, key: JSON.parse(r.row_key), col: r.col, value: r.value, prev: Number(r.prev) })),
  };
}

/** Call once the batch is safely stored by the transport; its ops are then dropped locally. */
export async function markExported(db: Database, seqTo: number) {
  await db.transaction(async (tx) => {
    await setMeta(tx, 'exported', String(seqTo));
    await tx.run('DELETE FROM sync_ops WHERE seq <= ?', [seqTo]);
  });
}

function validBatch(b: unknown): b is SyncBatch {
  const x = b as SyncBatch;
  return (
    !!x &&
    x.format === SYNC_FORMAT &&
    x.version === 1 &&
    typeof x.device === 'string' &&
    !!x.device &&
    Number.isInteger(x.schema) &&
    Array.isArray(x.ops) &&
    x.ops.every(
      (o) =>
        o &&
        Number.isFinite(o.hlc) &&
        typeof o.tbl === 'string' &&
        typeof o.col === 'string' &&
        Array.isArray(o.key) &&
        o.key.every((k) => typeof k === 'string' || typeof k === 'number') &&
        (o.value === null || typeof o.value === 'string') &&
        Number.isFinite(o.prev),
    )
  );
}

/** FNV-1a based id so every PC derives the same id for the same conflict copy. */
function stableId(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193 ^ text.length;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ c, 0x5bd1e995) >>> 0;
  }
  return `conflict-${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

/** Merges batches from other PCs, oldest change first, in one transaction. */
export async function applyBatches(db: Database, batches: unknown[]): Promise<ApplyResult> {
  for (const b of batches) {
    if (!validBatch(b)) throw new Error('A sync batch is damaged or not from Noesis.');
    if (b.schema > LATEST_VERSION) throw new SyncSchemaError(`Another PC runs a newer Noesis (schema ${b.schema}). Update Noesis on this PC to continue syncing.`);
  }
  const list = batches as SyncBatch[];
  return db.transaction(async (tx) => {
    const me = await meta(tx, 'device');
    const myName = await meta(tx, 'device_name');
    const mode = await meta(tx, 'mode');
    const ops = list
      .filter((b) => b.device !== me)
      .flatMap((b) => b.ops.map((op, i) => ({ op, device: b.device, name: b.deviceName || b.device.slice(0, 8), i })))
      .sort((a, b) => a.op.hlc - b.op.hlc || (a.device < b.device ? -1 : a.device > b.device ? 1 : a.i - b.i));
    const res: ApplyResult = { applied: 0, skipped: [], conflicts: [], touchedPages: [] };
    const touched = new Set<string>();
    await setMeta(tx, 'mode', 'applying');
    try {
      for (const item of ops) {
        await tx.run('UPDATE sync_clock SET hlc = MAX(hlc, ?) WHERE id = 1', [item.op.hlc]);
        const reason = await applyOp(tx, item.op, { device: item.device, name: item.name }, { me, myName }, res, touched);
        if (reason) res.skipped.push({ op: item.op, device: item.device, reason });
        else res.applied++;
      }
    } finally {
      await setMeta(tx, 'mode', mode === 'applying' ? 'on' : mode);
    }
    res.touchedPages = [...touched];
    return res;
  });
}

type Who = { device: string; name: string };

async function version(tx: Executor, tbl: string, key: string, col: string): Promise<Version | undefined> {
  const r = await tx.get<{ hlc: number; device: string }>('SELECT hlc, device FROM sync_versions WHERE tbl = ? AND row_key = ? AND col = ?', [tbl, key, col]);
  return r ? { hlc: Number(r.hlc), device: r.device } : undefined;
}
const setVersion = (tx: Executor, tbl: string, key: string, col: string, v: Version) =>
  tx.run('INSERT OR REPLACE INTO sync_versions(tbl, row_key, col, hlc, device) VALUES (?, ?, ?, ?, ?)', [tbl, key, col, v.hlc, v.device]);

const where = (t: SyncTable) => t.key.map((k) => `${k} = ?`).join(' AND ');

async function alias(tx: Executor, tbl: string, id: unknown): Promise<unknown> {
  if (typeof id !== 'string') return id;
  return (await tx.get<{ local_id: string }>('SELECT local_id FROM sync_aliases WHERE tbl = ? AND remote_id = ?', [tbl, id]))?.local_id ?? id;
}

/** Points ids of merged tags at the tag this PC already had. */
async function translate(tx: Executor, op: SyncOp): Promise<SyncOp> {
  if (op.tbl === 'tags') return { ...op, key: [(await alias(tx, 'tags', op.key[0])) as string] };
  if (op.tbl === 'page_tags') {
    const key = [op.key[0], (await alias(tx, 'tags', op.key[1])) as string];
    let value = op.value;
    if (op.col === '*' && value) {
      const row = JSON.parse(value) as Record<string, unknown>;
      row.tag_id = await alias(tx, 'tags', row.tag_id);
      value = JSON.stringify(row);
    }
    return { ...op, key, value };
  }
  return op;
}

const deleted = (ins: Version | undefined, del: Version | undefined) => !!del && (!ins || newer(del, ins));

async function applyOp(
  tx: Executor,
  raw: SyncOp,
  who: Who,
  local: { me: string; myName: string },
  res: ApplyResult,
  touched: Set<string>,
): Promise<string | null> {
  const t = syncTable(raw.tbl);
  if (!t) return 'unknown table';
  if (raw.key.length !== t.key.length) return 'bad key';
  const op = await translate(tx, raw);
  const key = JSON.stringify(op.key);
  const incoming: Version = { hlc: op.hlc, device: who.device };
  const ins = await version(tx, t.name, key, '*');
  const del = await version(tx, t.name, key, '-');
  const exists = !!(await tx.get(`SELECT 1 AS x FROM ${t.name} WHERE ${where(t)}`, op.key as SqlValue[]));
  if (t.name === 'pages') touched.add(String(op.key[0]));

  if (op.col === '-') {
    if (ins && newer(ins, incoming)) return 'added again later';
    if (exists) await tx.run(`DELETE FROM ${t.name} WHERE ${where(t)}`, op.key as SqlValue[]);
    await setVersion(tx, t.name, key, '-', incoming);
    return null;
  }

  if (op.col === '*') {
    if (del && newer(del, incoming)) return 'deleted later';
    let row: Record<string, unknown>;
    try {
      row = JSON.parse(op.value ?? 'null') as Record<string, unknown>;
    } catch {
      return 'bad value';
    }
    if (!row || typeof row !== 'object') return 'bad value';
    if (exists) {
      // The same row already exists here (the same data on both PCs, or a re-added link): merge field by field.
      if (t.name === 'daily_notes') return mergeDailyNote(tx, t, op, row, incoming, ins, res);
      for (const c of t.columns.filter((x) => !t.key.includes(x) && x in row)) {
        await applyField(tx, t, { ...op, col: c, value: JSON.stringify(row[c]), prev: 0 }, key, row[c], incoming, who, local, res, touched);
      }
      if (!ins || newer(incoming, ins)) await setVersion(tx, t.name, key, '*', incoming);
      return null;
    }
    const cols = t.columns.filter((c) => c in row);
    try {
      await tx.run(
        `INSERT INTO ${t.name} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`,
        cols.map((c) => row[c] as SqlValue),
      );
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (/UNIQUE/i.test(msg) && t.name === 'tags') return mergeTag(tx, row, res);
      return /FOREIGN KEY/i.test(msg) ? 'missing parent' : `rejected: ${msg}`;
    }
    await setVersion(tx, t.name, key, '*', incoming);
    if (del) await tx.run(`DELETE FROM sync_versions WHERE tbl = ? AND row_key = ? AND col = '-'`, [t.name, key]);
    return null;
  }

  if (!t.columns.includes(op.col) || t.key.includes(op.col)) return 'unknown column';
  if (deleted(ins, del)) return 'deleted';
  if (!exists) return 'missing row';
  let value: unknown;
  try {
    value = JSON.parse(op.value ?? 'null');
  } catch {
    return 'bad value';
  }
  return applyField(tx, t, op, key, value, incoming, who, local, res, touched);
}

async function applyField(
  tx: Executor,
  t: SyncTable,
  op: SyncOp,
  key: string,
  value: unknown,
  incoming: Version,
  who: Who,
  local: { me: string; myName: string },
  res: ApplyResult,
  touched: Set<string>,
): Promise<string | null> {
  const current = (await version(tx, t.name, key, op.col)) ?? (await version(tx, t.name, key, '*'));
  const remoteWins = !current || newer(incoming, current);
  // Concurrent: this PC's version was written without the other PC having seen it.
  const concurrent = !!current && current.device !== who.device && op.prev !== current.hlc;
  if (t.name === 'pages' && op.col === 'content_json' && concurrent) {
    const cur = (await tx.get<{ content_json: string | null }>('SELECT content_json FROM pages WHERE id = ?', [op.key[0] as string]))?.content_json ?? null;
    if (cur !== value) {
      const loser = remoteWins
        ? { content: cur, device: current!.device, hlc: current!.hlc, name: current!.device === local.me ? local.myName : current!.device.slice(0, 8) }
        : { content: value as string | null, device: who.device, hlc: op.hlc, name: who.name };
      const copyId = await conflictCopy(tx, String(op.key[0]), loser);
      if (copyId) {
        res.conflicts.push({ kind: 'page-content', pageId: String(op.key[0]), copyId, otherDevice: loser.device });
        touched.add(copyId);
      }
    }
  }
  if (!remoteWins) return 'older than this PC';
  try {
    await tx.run(`UPDATE ${t.name} SET ${op.col} = ? WHERE ${where(t)}`, [value as SqlValue, ...(op.key as SqlValue[])]);
  } catch (e) {
    return `rejected: ${e instanceof Error ? e.message : String(e)}`;
  }
  await setVersion(tx, t.name, key, op.col, incoming);
  return null;
}

/** Keeps the losing page body as a sibling page; every PC derives the same id, title and dates. */
async function conflictCopy(tx: Executor, pageId: string, loser: { content: string | null; device: string; hlc: number; name: string }): Promise<string | null> {
  const page = await tx.get<Record<string, unknown>>('SELECT workspace_id, parent_id, kind, title, icon, sort_order FROM pages WHERE id = ?', [pageId]);
  if (!page || page.kind !== 'page') return null;
  const id = stableId(`${pageId}|${loser.hlc}|${loser.device}`);
  const day = new Date(loser.hlc).toISOString().slice(0, 10);
  const title = `${String(page.title || 'Untitled')} (conflict, ${loser.name || 'other PC'}, ${day})`.slice(0, 500);
  await tx.run(
    `INSERT OR IGNORE INTO pages (id, workspace_id, parent_id, kind, title, icon, content_json, content_text, sort_order, created_at, updated_at)
     VALUES (?, ?, ?, 'page', ?, ?, ?, '', ?, ?, ?)`,
    [id, page.workspace_id as string, (page.parent_id as string | null) ?? null, title, (page.icon as string | null) ?? null, loser.content, Number(page.sort_order) + 0.0001, loser.hlc, loser.hlc],
  );
  return id;
}

/** Same tag name on both PCs: keep this PC's tag and route the other PC's id to it. */
async function mergeTag(tx: Executor, row: Record<string, unknown>, res: ApplyResult): Promise<string | null> {
  const existing = await tx.get<{ id: string }>('SELECT id FROM tags WHERE workspace_id = ? AND name = ?', [row.workspace_id as string, row.name as string]);
  if (!existing) return 'rejected: tag name';
  await tx.run('INSERT OR REPLACE INTO sync_aliases(tbl, remote_id, local_id) VALUES (?, ?, ?)', ['tags', String(row.id), existing.id]);
  res.conflicts.push({ kind: 'tag-merged', name: String(row.name), localId: existing.id, remoteId: String(row.id) });
  return null;
}

/** Two PCs created a daily note for the same day: the earlier one stays the day's note on every PC. */
async function mergeDailyNote(
  tx: Executor,
  t: SyncTable,
  op: SyncOp,
  row: Record<string, unknown>,
  incoming: Version,
  ins: Version | undefined,
  res: ApplyResult,
): Promise<string | null> {
  const cur = await tx.get<{ page_id: string }>(`SELECT page_id FROM daily_notes WHERE ${where(t)}`, op.key as SqlValue[]);
  const remotePage = String(row.page_id);
  if (!cur || cur.page_id === remotePage) return null;
  const remoteEarlier = !ins || newer(ins, incoming);
  const kept = remoteEarlier ? remotePage : cur.page_id;
  const other = remoteEarlier ? cur.page_id : remotePage;
  if (remoteEarlier) {
    try {
      await tx.run(`UPDATE daily_notes SET page_id = ? WHERE ${where(t)}`, [remotePage, ...(op.key as SqlValue[])]);
    } catch (e) {
      return `rejected: ${e instanceof Error ? e.message : String(e)}`;
    }
    await setVersion(tx, t.name, JSON.stringify(op.key), '*', incoming);
  }
  res.conflicts.push({ kind: 'daily-note', workspaceId: String(op.key[0]), day: String(op.key[1]), keptPageId: kept, otherPageId: other });
  return null;
}
