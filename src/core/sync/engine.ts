/**
 * Sync core: turning the local change log into batches and merging batches from other PCs
 * (docs/architecture/sync-design.md). Transport-independent: a shared folder (phase 1) or a
 * server only moves `SyncBatch` objects around.
 *
 * Delivery: batches from one PC apply in the order it wrote them, and a batch waits until the
 * batches its writer had already merged are here too (`after`, `seen`). A shared folder can
 * deliver files in any order; this keeps every PC applying changes in an order that respects
 * cause and effect.
 *
 * Merge rules:
 *  - every field merges on its own, last writer wins by hybrid logical clock (ties: device id);
 *  - two PCs that both changed a page body without seeing each other's edit keep the winner in
 *    place and the other version as a "conflict" sibling page, so no text is lost;
 *  - a delete wins over edits made before it was seen; a row re-added later comes back;
 *  - a page (or task) that another PC put under a parent that was deleted meanwhile moves to the
 *    top level instead of being lost; concurrent moves that would form a loop are undone for one
 *    of the pages;
 *  - tags with the same name merge into the older tag; two daily notes for the same day keep the
 *    earlier one.
 *
 * Derived data (page text, links between pages, the search index) is rebuilt on each PC from the
 * merged content, so it always matches the version that won.
 */
import type { Database, Executor, SqlValue } from '../db/driver';
import { LATEST_VERSION } from '../db/migrations';
import { extractDoc, type DocNode } from '../doc';
import { refreshSearchIndexFor } from '../search-rebuild';
import { parseJson, uid } from '../../lib/util';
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
  /** `seqTo` of the writer's previous batch (0 for its first): batches of one PC apply in order. */
  after: number;
  seqTo: number;
  /** What the writer had merged from other PCs when it wrote this batch (device id → seqTo). */
  seen: Record<string, number>;
  ops: SyncOp[];
}

export type SyncConflict =
  | { kind: 'page-content'; pageId: string; copyId: string; otherDevice: string }
  | { kind: 'daily-note'; workspaceId: string; day: string; keptPageId: string; otherPageId: string }
  | { kind: 'tag-merged'; name: string; keptId: string; mergedId: string }
  | { kind: 'moved-to-top'; table: 'pages' | 'tasks'; id: string; reason: 'parent-deleted' | 'loop' };

export interface ApplyResult {
  /** Batches merged in this call. */
  batches: number;
  applied: number;
  skipped: { op: SyncOp; device: string; reason: string }[];
  conflicts: SyncConflict[];
  /** Batches that wait for another PC's batch that is not here yet; pass them again later. */
  waiting: { device: string; after: number; seqTo: number }[];
  /** Batches that were merged before (safe to ignore). */
  duplicates: number;
  /** Pages whose content or metadata changed. */
  touchedPages: string[];
  /** Pages whose body changed or that are new here: open editors of these must reload. */
  changedBodies: string[];
  /** Sources added or changed by another PC: their text must be chunked and embedded on this PC. */
  touchedSources: string[];
  /** How far the newest merged change is ahead of this PC's clock, in ms (0 when not ahead). */
  clockAheadMs: number;
}

export class SyncSchemaError extends Error {}

/** `paused`: turned off by the user after it was on; changes are still recorded so they go out once it is on again. */
export type SyncMode = 'off' | 'on' | 'paused' | 'applying';

interface Version {
  hlc: number;
  device: string;
}
const newer = (a: Version, b: Version) => a.hlc > b.hlc || (a.hlc === b.hlc && a.device > b.device);

/** Tables whose rows can sit under another row of the same table. */
const PARENT_COL: Record<string, string> = { pages: 'parent_id', tasks: 'parent_id' };
/** References that become empty when their target is deleted (ON DELETE SET NULL). */
const SET_NULL: Record<string, Record<string, string>> = {
  tasks: { project_page_id: 'pages', source_page_id: 'pages', next_task_id: 'tasks' },
  sources: { attachment_id: 'attachments' },
  audio_overviews: { attachment_id: 'attachments' },
};
/** Changes stamped further ahead than this are refused: a PC with a wrong clock would win every edit. */
const MAX_AHEAD_MS = 24 * 60 * 60 * 1000;

async function meta(ex: Executor, key: string): Promise<string> {
  return (await ex.get<{ value: string }>('SELECT value FROM sync_meta WHERE key = ?', [key]))?.value ?? '';
}
const setMeta = (ex: Executor, key: string, value: string) =>
  ex.run('INSERT INTO sync_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', [key, value]);

export async function syncStatus(db: Executor) {
  const pending = (await db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM sync_ops WHERE seq > (SELECT CAST(value AS INTEGER) FROM sync_meta WHERE key = 'exported')`))?.n ?? 0;
  const peers = await db.all<{ device: string; name: string; seq: number; applied_at: number }>('SELECT device, name, seq, applied_at FROM sync_peers ORDER BY name, device');
  return {
    mode: (await meta(db, 'mode')) as SyncMode,
    device: await meta(db, 'device'),
    deviceName: await meta(db, 'device_name'),
    pending: Number(pending),
    peers: peers.map((p) => ({ device: p.device, name: p.name, seq: Number(p.seq), appliedAt: Number(p.applied_at) })),
  };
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

/**
 * Pauses sync. Changes keep being recorded so other PCs get them once sync is on again; only
 * merging stops. (A PC that never had sync on stays `off` and records nothing.)
 */
export async function disableSync(db: Database) {
  await db.run(`UPDATE sync_meta SET value = 'paused' WHERE key = 'mode' AND value IN ('on', 'applying')`);
}

/** Forgets all sync state of this PC (after restoring a backup, or to rejoin as a new device). */
export async function resetSync(ex: Executor) {
  for (const t of ['sync_ops', 'sync_versions', 'sync_aliases', 'sync_peers']) await ex.run(`DELETE FROM ${t}`);
  await ex.run(
    `UPDATE sync_meta SET value = CASE key WHEN 'mode' THEN 'off' WHEN 'exported' THEN '0' WHEN 'inflight' THEN '0' ELSE '' END
     WHERE key IN ('mode', 'device', 'exported', 'inflight', 'inflight_seen', 'snapshot')`,
  );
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

/**
 * Records every existing row as a new-row op. They are stamped with clock 0, older than any real
 * edit: data that was here before sync started (or came back with a restored backup) never
 * overwrites an edit or a delete another PC made meanwhile.
 */
async function snapshot(tx: Executor, device: string, now: number): Promise<number> {
  await tx.run('UPDATE sync_clock SET hlc = MAX(hlc, ?) WHERE id = 1', [now]);
  let n = 0;
  for (const t of SYNC_TABLES) {
    const rows = selfOrder(t, await tx.all(`SELECT ${t.columns.join(', ')} FROM ${t.name}`));
    for (const r of rows) {
      const key = JSON.stringify(t.key.map((k) => r[k]));
      await tx.run(`INSERT INTO sync_ops(hlc, tbl, row_key, col, value, prev) VALUES (0, ?, ?, '*', ?, 0)`, [t.name, key, JSON.stringify(r)]);
      await tx.run(`DELETE FROM sync_versions WHERE tbl = ? AND row_key = ?`, [t.name, key]);
      await tx.run(`INSERT INTO sync_versions(tbl, row_key, col, hlc, device) VALUES (?, ?, '*', 0, ?)`, [t.name, key, device]);
      n++;
    }
  }
  return n;
}

/**
 * The changes not yet handed to the transport, or null when there are none. Until `markExported`
 * confirms it, the same batch is returned again (after a crash between writing the file and
 * confirming it, the file and the next export agree), and those ops are no longer folded.
 * `maxChars` ends a new batch early once its values add up to that much, for transports with a
 * size limit per file; a batch always holds at least one change.
 */
export async function exportBatch(db: Executor, limit = 5000, maxChars = Infinity): Promise<SyncBatch | null> {
  const exported = Number(await meta(db, 'exported')) || 0;
  const inflight = Number(await meta(db, 'inflight')) || 0;
  type Row = { seq: number; hlc: number; tbl: string; row_key: string; col: string; value: string | null; prev: number };
  let rows: Row[];
  let seen: Record<string, number>;
  if (inflight > exported) {
    rows = await db.all<Row>('SELECT seq, hlc, tbl, row_key, col, value, prev FROM sync_ops WHERE seq > ? AND seq <= ? ORDER BY seq', [exported, inflight]);
    seen = parseJson<Record<string, number>>(await meta(db, 'inflight_seen'), {});
  } else {
    rows = await db.all<Row>('SELECT seq, hlc, tbl, row_key, col, value, prev FROM sync_ops WHERE seq > ? ORDER BY seq LIMIT ?', [exported, limit]);
    let chars = 0;
    const end = rows.findIndex((r, i) => (chars += (r.value?.length ?? 0) + r.row_key.length + 100) > maxChars && i > 0);
    if (end > 0) rows = rows.slice(0, end);
    seen = Object.fromEntries(
      (await db.all<{ device: string; seq: number }>('SELECT device, seq FROM sync_peers ORDER BY device')).map((p) => [p.device, Number(p.seq)]),
    );
  }
  if (!rows.length) return null;
  if (inflight <= exported) {
    await setMeta(db, 'inflight', String(rows[rows.length - 1].seq));
    await setMeta(db, 'inflight_seen', JSON.stringify(seen));
  }
  return {
    format: SYNC_FORMAT,
    version: 1,
    schema: LATEST_VERSION,
    device: await meta(db, 'device'),
    deviceName: await meta(db, 'device_name'),
    after: exported,
    seqTo: rows[rows.length - 1].seq,
    seen,
    ops: rows.map((r) => ({ hlc: Number(r.hlc), tbl: r.tbl, key: JSON.parse(r.row_key), col: r.col, value: r.value, prev: Number(r.prev) })),
  };
}

/** Call once the batch is safely stored by the transport; its ops are then dropped locally. */
export async function markExported(db: Database, seqTo: number) {
  await db.transaction(async (tx) => {
    const exported = Math.max(Number(await meta(tx, 'exported')) || 0, seqTo);
    await setMeta(tx, 'exported', String(exported));
    if ((Number(await meta(tx, 'inflight')) || 0) <= exported) {
      await setMeta(tx, 'inflight', '0');
      await setMeta(tx, 'inflight_seen', '');
    }
    await tx.run('DELETE FROM sync_ops WHERE seq <= ?', [exported]);
  });
}

const isSeq = (n: unknown) => Number.isSafeInteger(n) && (n as number) >= 0;

function validBatch(b: unknown): b is SyncBatch {
  const x = b as SyncBatch;
  return (
    !!x &&
    x.format === SYNC_FORMAT &&
    x.version === 1 &&
    typeof x.device === 'string' &&
    !!x.device &&
    typeof x.deviceName === 'string' &&
    Number.isInteger(x.schema) &&
    isSeq(x.after) &&
    isSeq(x.seqTo) &&
    x.seqTo > x.after &&
    !!x.seen &&
    typeof x.seen === 'object' &&
    !Array.isArray(x.seen) &&
    Object.values(x.seen).every(isSeq) &&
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

/** What changed while merging, for the clean-up pass afterwards. */
interface Touched {
  rows: Map<string, Set<string>>;
  /** Pages whose body changed or that are new here: their text and links are recomputed. */
  bodies: Set<string>;
  /** Pages new on this PC: links from other pages to them can now be recorded. */
  newPages: Set<string>;
  /** Pages/tasks moved to the top level because their parent was deleted. */
  rescued: { table: 'pages' | 'tasks'; id: string }[];
  /** Conflict copies to create once merging is done. */
  copies: Map<string, { pageId: string; content: string | null; hlc: number; device: string }>;
  /** Sources that are new here or whose text changed: they need chunking and embedding here. */
  sources: Set<string>;
  /** Select options that lost a concurrent edit of their property, to be added back. */
  options: Map<string, SelectOpt[]>;
}
const touch = (t: Touched, tbl: string, id: unknown) => {
  if (typeof id !== 'string') return;
  let s = t.rows.get(tbl);
  if (!s) t.rows.set(tbl, (s = new Set()));
  s.add(id);
};

/**
 * Merges batches from other PCs in one transaction. Batches that cannot be merged yet (an earlier
 * batch of the same PC, or one its writer had merged, is missing) are reported in `waiting`.
 */
export async function applyBatches(db: Database, batches: unknown[], opts: { now?: number } = {}): Promise<ApplyResult> {
  for (const b of batches) {
    if (!validBatch(b)) throw new Error('A sync batch is damaged or not from Noesis.');
    if (b.schema > LATEST_VERSION) throw new SyncSchemaError(`Another PC runs a newer Noesis (schema ${b.schema}). Update Noesis on this PC to continue syncing.`);
  }
  const list = batches as SyncBatch[];
  const now = opts.now ?? Date.now();
  for (const b of list) {
    if (b.ops.some((o) => o.hlc > now + MAX_AHEAD_MS)) {
      throw new Error(`The clock of PC "${b.deviceName}" is more than a day ahead. Fix its date and time, then sync again.`);
    }
  }
  return db.transaction(async (tx) => {
    const me = await meta(tx, 'device');
    const mode = await meta(tx, 'mode');
    if (mode !== 'on') throw new Error('Sync is not on for this PC.');
    const sent = Math.max(Number(await meta(tx, 'exported')) || 0, Number(await meta(tx, 'inflight')) || 0);
    if (list.some((b) => b.device === me && b.seqTo > sent)) {
      throw new Error('Another PC uses the same sync identity as this one (a copied Noesis folder?). Reset sync on one of them.');
    }
    const res: ApplyResult = { batches: 0, applied: 0, skipped: [], conflicts: [], waiting: [], duplicates: 0, touchedPages: [], changedBodies: [], touchedSources: [], clockAheadMs: 0 };

    // Pick the batches that can be merged now, in an order that respects their dependencies.
    const peers = new Map(
      (await tx.all<{ device: string; seq: number }>('SELECT device, seq FROM sync_peers')).map((p) => [p.device, Number(p.seq)]),
    );
    const merged = new Map(peers);
    let pending = list.filter((b) => b.device !== me);
    const ready: SyncBatch[] = [];
    for (let progressed = true; progressed; ) {
      progressed = false;
      const rest: SyncBatch[] = [];
      for (const b of pending) {
        const have = merged.get(b.device) ?? 0;
        if (b.seqTo <= have) {
          res.duplicates++;
          continue;
        }
        const deps = Object.entries(b.seen).every(([d, seq]) => d === me || d === b.device || (merged.get(d) ?? 0) >= seq);
        if (b.after === have && deps) {
          ready.push(b);
          merged.set(b.device, b.seqTo);
          progressed = true;
        } else rest.push(b);
      }
      pending = rest;
    }
    res.waiting = pending.map((b) => ({ device: b.device, after: b.after, seqTo: b.seqTo }));
    if (!ready.length) return res;

    // Causally ordered batches have increasing clocks, so one sort by clock keeps that order.
    const ops = ready
      .flatMap((b) => b.ops.map((op, i) => ({ op, device: b.device, name: b.deviceName || b.device.slice(0, 8), i })))
      .sort((a, b) => a.op.hlc - b.op.hlc || (a.device < b.device ? -1 : a.device > b.device ? 1 : a.i - b.i));
    const touched: Touched = { rows: new Map(), bodies: new Set(), newPages: new Set(), rescued: [], copies: new Map(), sources: new Set(), options: new Map() };
    await setMeta(tx, 'mode', 'applying');
    try {
      for (const item of ops) {
        res.clockAheadMs = Math.max(res.clockAheadMs, item.op.hlc - now);
        await tx.run('UPDATE sync_clock SET hlc = MAX(hlc, ?) WHERE id = 1', [item.op.hlc]);
        const reason = await applyOp(tx, item.op, { device: item.device, name: item.name }, res, touched);
        if (reason) res.skipped.push({ op: item.op, device: item.device, reason });
        else res.applied++;
      }
      for (const b of ready) {
        await tx.run(
          'INSERT INTO sync_peers(device, seq, name, applied_at) VALUES (?, ?, ?, ?) ON CONFLICT(device) DO UPDATE SET seq = excluded.seq, name = excluded.name, applied_at = excluded.applied_at',
          [b.device, b.seqTo, b.deviceName.slice(0, 80), now],
        );
      }
    } finally {
      await setMeta(tx, 'mode', 'on');
    }
    res.batches = ready.length;
    await cleanUp(tx, touched, res, me);
    return res;
  });
}

/**
 * After merging: report pages that moved to the top level, undo move loops (recorded as a normal
 * local change so other PCs get it), and rebuild derived data for what changed.
 */
async function cleanUp(tx: Executor, touched: Touched, res: ApplyResult, me: string) {
  // Conflict copies are ordinary new pages that are sent on: whichever PC notices the conflict
  // first creates the copy and every other PC receives it, so all PCs end up with the same copies.
  // They share one id and one version per conflict, so two PCs creating it at once merge into one,
  // and a copy deleted on any PC is not brought back by a PC that notices the conflict later.
  for (const [id, c] of touched.copies) {
    if (await createConflictCopy(tx, id, c, me)) {
      touch(touched, 'pages', id);
      touched.bodies.add(id);
      touched.newPages.add(id);
    }
  }
  // A page another PC added under a parent that was moved to the trash here meanwhile would be
  // hidden (the trash only shows its top page): it moves to the top level. Recorded as a local
  // change; every PC makes the same one.
  const pages = touched.rows.get('pages') ?? new Set<string>();
  if (pages.size) {
    const orphans = await tx.all<{ id: string }>(
      `SELECT c.id FROM pages c JOIN pages p ON p.id = c.parent_id
       WHERE c.deleted_at IS NULL AND p.deleted_at IS NOT NULL AND (c.id IN (SELECT value FROM json_each(?)) OR p.id IN (SELECT value FROM json_each(?)))`,
      [JSON.stringify([...pages]), JSON.stringify([...pages])],
    );
    for (const o of orphans) {
      await tx.run('UPDATE pages SET parent_id = NULL WHERE id = ?', [o.id]);
      touched.rescued.push({ table: 'pages', id: o.id });
      touch(touched, 'pages', o.id);
    }
  }
  for (const [id, add] of touched.options) {
    const cur = await tx.get<{ v: string }>('SELECT options_json AS v FROM db_properties WHERE id = ?', [id]);
    const merged = withOptions(cur?.v, add);
    if (merged !== null) await tx.run('UPDATE db_properties SET options_json = ? WHERE id = ?', [merged, id]);
  }
  const reported = new Set<string>();
  for (const r of touched.rescued) {
    if (reported.has(`${r.table}/${r.id}`)) continue;
    reported.add(`${r.table}/${r.id}`);
    if (await tx.get(`SELECT 1 AS x FROM ${r.table} WHERE id = ?`, [r.id])) {
      res.conflicts.push({ kind: 'moved-to-top', table: r.table, id: r.id, reason: 'parent-deleted' });
    }
  }
  for (const table of ['pages', 'tasks'] as const) {
    for (const id of await breakLoops(tx, table, touched.rows.get(table) ?? new Set())) {
      res.conflicts.push({ kind: 'moved-to-top', table, id, reason: 'loop' });
      touch(touched, table, id);
    }
  }

  // Page text and links are derived from the merged body.
  for (const id of touched.bodies) {
    const p = await tx.get<{ content_json: string | null }>('SELECT content_json FROM pages WHERE id = ?', [id]);
    if (!p) continue;
    const { text, linkedPageIds } = extractDoc(parseJson<DocNode | null>(p.content_json ?? 'null', null));
    await tx.run('UPDATE pages SET content_text = ? WHERE id = ?', [text, id]);
    await setLinks(tx, id, linkedPageIds);
  }
  if (touched.newPages.size) {
    // Pages that link to a page that only now arrived (links to missing pages are not stored).
    const ids = [...touched.newPages];
    const candidates =
      ids.length <= 50
        ? await tx.all<{ id: string; content_json: string | null }>(
            `SELECT id, content_json FROM pages WHERE ${ids.map(() => 'instr(content_json, ?) > 0').join(' OR ')}`,
            ids,
          )
        : await tx.all<{ id: string; content_json: string | null }>(`SELECT id, content_json FROM pages WHERE content_json LIKE '%"pageMention"%' OR content_json LIKE '%"pageEmbed"%' OR content_json LIKE '%noesis://page/%'`);
    for (const c of candidates) {
      if (touched.bodies.has(c.id)) continue;
      await setLinks(tx, c.id, extractDoc(parseJson<DocNode | null>(c.content_json ?? 'null', null)).linkedPageIds);
    }
  }

  const rows = (tbl: string) => touched.rows.get(tbl) ?? new Set<string>();
  const databases = new Set<string>();
  for (const id of rows('db_properties')) {
    const p = await tx.get<{ database_id: string }>('SELECT database_id FROM db_properties WHERE id = ?', [id]);
    if (p) databases.add(p.database_id);
  }
  await refreshSearchIndexFor(tx, {
    pages: rows('pages'),
    databases,
    rows: rows('db_rows'),
    tasks: rows('tasks'),
    notebooks: rows('notebooks'),
    notes: rows('notebook_notes'),
  });
  res.touchedPages = [...rows('pages')];
  res.changedBodies = [...touched.bodies];
  res.touchedSources = [];
  for (const id of touched.sources) if (await tx.get('SELECT 1 AS x FROM sources WHERE id = ?', [id])) res.touchedSources.push(id);
}

async function setLinks(tx: Executor, sourceId: string, targets: string[]) {
  await tx.run('DELETE FROM page_links WHERE source_id = ?', [sourceId]);
  for (const target of targets) {
    if (target === sourceId) continue;
    await tx.run('INSERT OR IGNORE INTO page_links(source_id, target_id) SELECT ?, id FROM pages WHERE id = ?', [sourceId, target]);
  }
}

/**
 * Two PCs moved pages under each other at the same time (A under B here, B under A there).
 * The page in the loop whose move is the newest goes to the top level, the same one on every PC.
 */
async function breakLoops(tx: Executor, table: 'pages' | 'tasks', ids: Set<string>): Promise<string[]> {
  const moved: string[] = [];
  const parentOf = async (id: string) => (await tx.get<{ p: string | null }>(`SELECT parent_id AS p FROM ${table} WHERE id = ?`, [id]))?.p ?? null;
  for (const start of ids) {
    const path: string[] = [];
    const seen = new Set<string>();
    let cur: string | null = start;
    while (cur && !seen.has(cur) && path.length < 100_000) {
      seen.add(cur);
      path.push(cur);
      cur = await parentOf(cur);
    }
    if (!cur || !seen.has(cur)) continue;
    const loop = path.slice(path.indexOf(cur));
    let pick = loop[0];
    let best: Version = { hlc: -1, device: '' };
    for (const id of loop) {
      const key = JSON.stringify([id]);
      const v = (await version(tx, table, key, 'parent_id')) ?? (await version(tx, table, key, '*')) ?? { hlc: 0, device: '' };
      if (newer(v, best) || (v.hlc === best.hlc && v.device === best.device && id > pick)) {
        best = v;
        pick = id;
      }
    }
    await tx.run(`UPDATE ${table} SET parent_id = NULL WHERE id = ?`, [pick]);
    moved.push(pick);
  }
  return moved;
}

type Who = { device: string; name: string };

async function version(tx: Executor, tbl: string, key: string, col: string): Promise<Version | undefined> {
  const r = await tx.get<{ hlc: number; device: string }>('SELECT hlc, device FROM sync_versions WHERE tbl = ? AND row_key = ? AND col = ?', [tbl, key, col]);
  return r ? { hlc: Number(r.hlc), device: r.device } : undefined;
}
const setVersion = (tx: Executor, tbl: string, key: string, col: string, v: Version) =>
  tx.run('INSERT OR REPLACE INTO sync_versions(tbl, row_key, col, hlc, device) VALUES (?, ?, ?, ?, ?)', [tbl, key, col, v.hlc, v.device]);
/** Field versions of a row that is deleted or added again: they belonged to its earlier life. */
const clearFieldVersions = (tx: Executor, tbl: string, key: string) =>
  tx.run(`DELETE FROM sync_versions WHERE tbl = ? AND row_key = ? AND col NOT IN ('*', '-')`, [tbl, key]);

/** `values_json/<key>`: one entry of a JSON object column that merges entry by entry. */
function mapColumn(t: SyncTable, col: string): { col: string; entry: string } | null {
  const slash = col.indexOf('/');
  if (slash < 0) return null;
  const base = col.slice(0, slash);
  const entry = col.slice(slash + 1);
  if (!t.maps?.includes(base) || !entry || /["\\]/.test(entry)) return null;
  return { col: base, entry };
}
const jsonObject = (c: string) => `CASE WHEN json_valid(${c}) AND json_type(${c}) = 'object' THEN ${c} ELSE '{}' END`;

const where = (t: SyncTable) => t.key.map((k) => `${k} = ?`).join(' AND ');

async function alias(tx: Executor, tbl: string, id: unknown): Promise<unknown> {
  if (typeof id !== 'string') return id;
  return (await tx.get<{ local_id: string }>('SELECT local_id FROM sync_aliases WHERE tbl = ? AND remote_id = ?', [tbl, id]))?.local_id ?? id;
}

/** Points ids of merged tags at the tag kept on this PC. */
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
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

async function applyOp(
  tx: Executor,
  raw: SyncOp,
  who: Who,
  res: ApplyResult,
  touched: Touched,
): Promise<string | null> {
  const t = syncTable(raw.tbl);
  if (!t) return 'unknown table';
  if (raw.key.length !== t.key.length) return 'bad key';
  const op = await translate(tx, raw);
  const key = JSON.stringify(op.key);
  if (op.col === '-' && t.name === 'tags' && op.key[0] !== raw.key[0]) {
    // The other PC deleted a tag that was merged into another tag here: the kept tag stays (a
    // delete of the kept tag itself arrives under its own id).
    const rawKey = JSON.stringify(raw.key);
    const old = await version(tx, 'tags', rawKey, '-');
    if (!old || newer({ hlc: raw.hlc, device: who.device }, old)) await setVersion(tx, 'tags', rawKey, '-', { hlc: raw.hlc, device: who.device });
    return null;
  }
  const incoming: Version = { hlc: op.hlc, device: who.device };
  const ins = await version(tx, t.name, key, '*');
  const del = await version(tx, t.name, key, '-');
  const exists = !!(await tx.get(`SELECT 1 AS x FROM ${t.name} WHERE ${where(t)}`, op.key as SqlValue[]));
  touch(touched, t.name, op.key[0]);
  const parentCol = PARENT_COL[t.name];

  if (op.col === '-') {
    if (ins && newer(ins, incoming)) return 'added again later';
    if (exists) {
      if (parentCol) {
        // Children the other PC did not know about stay, at the top level. Children it did delete
        // have their own delete ops.
        for (const c of await tx.all<{ id: string }>(`SELECT id FROM ${t.name} WHERE ${parentCol} = ?`, [op.key[0] as string])) {
          await tx.run(`UPDATE ${t.name} SET ${parentCol} = NULL WHERE id = ?`, [c.id]);
          touched.rescued.push({ table: t.name as 'pages' | 'tasks', id: c.id });
          touch(touched, t.name, c.id);
        }
      }
      await tx.run(`DELETE FROM ${t.name} WHERE ${where(t)}`, op.key as SqlValue[]);
    }
    if (!del || newer(incoming, del)) {
      await setVersion(tx, t.name, key, '-', incoming);
      await clearFieldVersions(tx, t.name, key);
    }
    return null;
  }

  if (op.col === '*') {
    if (del && newer(del, incoming)) return 'deleted later';
    const row = parseJson<Record<string, unknown> | null>(op.value ?? 'null', null);
    if (!row || typeof row !== 'object' || Array.isArray(row)) return 'bad value';
    const rawRow = parseJson<Record<string, unknown> | null>(raw.value ?? 'null', null);
    if (!rawRow || t.key.some((k, i) => rawRow[k] !== raw.key[i])) return 'bad value';
    if (t.name === 'pages' && row.content_json != null && typeof row.content_json !== 'string') return 'bad value';
    if (exists) {
      // The same row already exists here (the same data on both PCs, or a re-added link): merge field by field.
      if (t.name === 'daily_notes') return mergeDailyNote(tx, t, op, row, incoming, ins, res);
      for (const c of t.columns.filter((x) => !t.key.includes(x) && x in row)) {
        if (t.maps?.includes(c)) {
          // Entry by entry, so entries set on this PC that the other PC never had stay.
          const obj = parseJson<Record<string, unknown> | null>(typeof row[c] === 'string' ? (row[c] as string) : 'null', null);
          if (!obj || typeof obj !== 'object' || Array.isArray(obj)) continue;
          for (const [k, v] of Object.entries(obj)) {
            const col = `${c}/${k}`;
            if (!mapColumn(t, col)) continue;
            await applyField(tx, t, { ...op, col, value: JSON.stringify(v), prev: 0 }, key, v, incoming, who, res, touched);
          }
          continue;
        }
        await applyField(tx, t, { ...op, col: c, value: JSON.stringify(row[c]), prev: 0 }, key, row[c], incoming, who, res, touched);
      }
      if (!ins || newer(incoming, ins)) await setVersion(tx, t.name, key, '*', incoming);
      return null;
    }
    const insert = async (r: Record<string, unknown>) => {
      const cols = t.columns.filter((c) => c in r);
      await tx.run(`INSERT INTO ${t.name} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`, cols.map((c) => r[c] as SqlValue));
    };
    try {
      await insert(row);
    } catch (e) {
      const msg = errText(e);
      if (/UNIQUE/i.test(msg) && t.name === 'tags') return mergeTag(tx, t, op, row, incoming, who, res, touched);
      if (!/FOREIGN KEY/i.test(msg)) return `rejected: ${msg}`;
      // A row it points to was deleted on another PC meanwhile. A parent becomes the top level and
      // optional references become empty, as the delete did on the PC that made it.
      const refs: Record<string, string> = { ...(SET_NULL[t.name] ?? {}), ...(parentCol ? { [parentCol]: t.name } : {}) };
      const fixed = { ...row };
      let rescued = false;
      for (const [c, target] of Object.entries(refs)) {
        if (typeof fixed[c] !== 'string' || (await tx.get(`SELECT 1 AS x FROM ${target} WHERE id = ?`, [fixed[c] as string]))) continue;
        fixed[c] = null;
        if (c === parentCol) rescued = true;
      }
      try {
        await insert(fixed);
      } catch (e2) {
        return /FOREIGN KEY/i.test(errText(e2)) ? 'missing parent' : `rejected: ${errText(e2)}`;
      }
      if (rescued) touched.rescued.push({ table: t.name as 'pages' | 'tasks', id: String(op.key[0]) });
    }
    // The delete version stays: edits made to the row before it was deleted must not apply to it now.
    await setVersion(tx, t.name, key, '*', incoming);
    await clearFieldVersions(tx, t.name, key);
    if (t.name === 'sources') touched.sources.add(String(op.key[0]));
    if (t.name === 'pages') {
      touched.bodies.add(String(op.key[0]));
      touched.newPages.add(String(op.key[0]));
    }
    return null;
  }

  const map = mapColumn(t, op.col);
  if (!map && (!t.columns.includes(op.col) || t.key.includes(op.col) || t.maps?.includes(op.col))) return 'unknown column';
  if (deleted(ins, del)) return 'deleted';
  if (!exists) return 'missing row';
  // An edit made to an earlier life of a row that was deleted and added again since.
  if (del && op.prev < del.hlc && who.device !== del.device) return 'deleted';
  const value = op.value === null && map ? null : parseJson<unknown>(op.value ?? 'null', undefined);
  if (value === undefined) return 'bad value';
  if (t.name === 'pages' && op.col === 'content_json' && value !== null && typeof value !== 'string') return 'bad value';
  return applyField(tx, t, op, key, value, incoming, who, res, touched);
}

async function applyField(
  tx: Executor,
  t: SyncTable,
  op: SyncOp,
  key: string,
  value: unknown,
  incoming: Version,
  who: Who,
  res: ApplyResult,
  touched: Touched,
): Promise<string | null> {
  const current = (await version(tx, t.name, key, op.col)) ?? (await version(tx, t.name, key, '*'));
  const remoteWins = !current || newer(incoming, current);
  const isBody = t.name === 'pages' && op.col === 'content_json';
  // Concurrent: this PC's version was written without the other PC having seen it.
  const concurrent = !!current && current.device !== who.device && op.prev !== current.hlc;
  if (isBody) {
    const page = await tx.get<{ title: string; content_json: string | null; web_origin: string | null }>('SELECT title, content_json, web_origin FROM pages WHERE id = ?', [op.key[0] as string]);
    const cur = page?.content_json ?? null;
    if (page && cur !== value) {
      if (concurrent) {
        const loser = remoteWins ? { content: cur, device: current!.device, hlc: current!.hlc } : { content: value as string | null, device: who.device, hlc: op.hlc };
        const copyId = stableId(`${String(op.key[0])}|${loser.hlc}|${loser.device}`);
        touched.copies.set(copyId, { pageId: String(op.key[0]), content: loser.content, hlc: loser.hlc, device: loser.device });
        res.conflicts.push({ kind: 'page-content', pageId: String(op.key[0]), copyId, otherDevice: loser.device });
      } else if (remoteWins && cur) {
        // Keep the body being replaced in this PC's page history.
        await tx.run('INSERT INTO page_snapshots(page_id, title, content_json, web_origin, created_at) VALUES (?, ?, ?, ?, ?)', [op.key[0] as string, page.title, cur, page.web_origin, Date.now()]);
        await tx.run(
          'DELETE FROM page_snapshots WHERE page_id = ? AND id NOT IN (SELECT id FROM page_snapshots WHERE page_id = ? ORDER BY created_at DESC, id DESC LIMIT 20)',
          [op.key[0] as string, op.key[0] as string],
        );
      }
    }
  }
  if (t.name === 'db_properties' && op.col === 'options_json' && concurrent) {
    // Select options added on two PCs at once are all kept: the losing side's options are added
    // back after merging, as a change of this PC, so PCs that merged in other orders catch up.
    const local = await tx.get<{ v: string }>('SELECT options_json AS v FROM db_properties WHERE id = ?', [op.key[0] as string]);
    const loser = remoteWins ? local?.v : value;
    const id = String(op.key[0]);
    touched.options.set(id, [...(touched.options.get(id) ?? []), ...optionsOf(loser)]);
  }
  if (!remoteWins) return 'older than this PC';
  const map = mapColumn(t, op.col);
  const parentCol = PARENT_COL[t.name];
  const ref = op.col === parentCol ? t.name : SET_NULL[t.name]?.[op.col];
  try {
    if (map) {
      const path = `$."${map.entry}"`;
      await tx.run(
        value === null
          ? `UPDATE ${t.name} SET ${map.col} = json_remove(${jsonObject(map.col)}, ?) WHERE ${where(t)}`
          : `UPDATE ${t.name} SET ${map.col} = json_set(${jsonObject(map.col)}, ?, json(?)) WHERE ${where(t)}`,
        value === null ? [path, ...(op.key as SqlValue[])] : [path, JSON.stringify(value), ...(op.key as SqlValue[])],
      );
    } else {
      await tx.run(`UPDATE ${t.name} SET ${op.col} = ? WHERE ${where(t)}`, [value as SqlValue, ...(op.key as SqlValue[])]);
    }
  } catch (e) {
    if (!(ref && /FOREIGN KEY/i.test(errText(e)))) return `rejected: ${errText(e)}`;
    // Pointed at a row another PC deleted meanwhile: the parent becomes the top level, an optional
    // reference becomes empty, as the delete did there.
    await tx.run(`UPDATE ${t.name} SET ${op.col} = NULL WHERE ${where(t)}`, op.key as SqlValue[]);
    if (op.col === parentCol) touched.rescued.push({ table: t.name as 'pages' | 'tasks', id: String(op.key[0]) });
  }
  await setVersion(tx, t.name, key, op.col, incoming);
  if (isBody) touched.bodies.add(String(op.key[0]));
  if (t.name === 'sources' && op.col === 'text_content') touched.sources.add(String(op.key[0]));
  // A changed reminder time is due again on this PC.
  if (t.name === 'tasks' && (op.col === 'remind_at' || op.col === 'due_at')) await tx.run('UPDATE tasks SET notified_at = NULL WHERE id = ?', [op.key[0] as string]);
  return null;
}

type SelectOpt = { id?: unknown; name?: unknown };
function optionsOf(json: unknown): SelectOpt[] {
  const x = parseJson<Record<string, unknown> | null>(typeof json === 'string' ? json : 'null', null);
  return x && typeof x === 'object' && Array.isArray(x.options) ? (x.options as SelectOpt[]).filter((o) => o && typeof o.id === 'string') : [];
}

/**
 * The property's current settings plus the given select options it lacks, or null when it lacks
 * none. The merged list is sorted by name, so it depends only on which options exist.
 */
function withOptions(current: string | null | undefined, add: SelectOpt[]): string | null {
  const cur = parseJson<Record<string, unknown> | null>(current ?? 'null', null);
  if (!cur || typeof cur !== 'object' || Array.isArray(cur)) return null;
  const have = optionsOf(current);
  const ids = new Set(have.map((o) => o.id));
  const extra: SelectOpt[] = [];
  for (const o of add) {
    if (ids.has(o.id)) continue;
    ids.add(o.id);
    extra.push(o);
  }
  if (!extra.length) return null;
  const name = (o: SelectOpt) => String(o.name ?? '').toLowerCase();
  const all = [...have, ...extra].sort((a, b) => (name(a) < name(b) ? -1 : name(a) > name(b) ? 1 : String(a.id) < String(b.id) ? -1 : 1));
  return JSON.stringify({ ...cur, options: all });
}

/**
 * Keeps the losing page body as a sibling page. The title has no PC name: PCs can know another PC
 * under different names (renamed meanwhile). Not created again if the copy was deleted on any PC.
 */
async function createConflictCopy(
  tx: Executor,
  id: string,
  loser: { pageId: string; content: string | null; hlc: number; device: string },
  me: string,
): Promise<boolean> {
  const page = await tx.get<Record<string, unknown>>('SELECT workspace_id, parent_id, kind, title, icon, web_origin, sort_order FROM pages WHERE id = ?', [loser.pageId]);
  if (!page || page.kind !== 'page') return false;
  const key = JSON.stringify([id]);
  if (await tx.get(`SELECT 1 AS x FROM sync_versions WHERE tbl = 'pages' AND row_key = ?`, [key])) return false;
  const day = new Date(loser.hlc).toISOString().slice(0, 10);
  const title = `${String(page.title || 'Untitled')} (conflict copy, ${day})`.slice(0, 500);
  // Written without the change log (its own op below carries the losing edit's clock).
  const mode = await meta(tx, 'mode');
  await setMeta(tx, 'mode', 'applying');
  let changes = 0;
  try {
    changes = (
      await tx.run(
        `INSERT OR IGNORE INTO pages (id, workspace_id, parent_id, kind, title, icon, web_origin, content_json, content_text, sort_order, created_at, updated_at)
         VALUES (?, ?, ?, 'page', ?, ?, ?, ?, '', ?, ?, ?)`,
        [id, page.workspace_id as string, (page.parent_id as string | null) ?? null, title, (page.icon as string | null) ?? null, (page.web_origin as string | null) ?? null, loser.content, Number(page.sort_order) + 0.0001, loser.hlc, loser.hlc],
      )
    ).changes;
  } finally {
    await setMeta(tx, 'mode', mode);
  }
  if (!changes) return false;
  const t = syncTable('pages')!;
  const row = await tx.get<Record<string, unknown>>(`SELECT ${t.columns.join(', ')} FROM pages WHERE id = ?`, [id]);
  await tx.run(`INSERT INTO sync_ops(hlc, tbl, row_key, col, value, prev) VALUES (?, 'pages', ?, '*', ?, 0)`, [loser.hlc, key, JSON.stringify(row)]);
  // Two PCs that create the same copy at once may take a different title or position from the page;
  // stamped with their own device, the same one wins on both when the copies meet.
  await setVersion(tx, 'pages', key, '*', { hlc: loser.hlc, device: me });
  return true;
}

/**
 * The same tag name was created on two PCs. Every PC keeps the older tag: page tags of the newer
 * one move over to it, and the newer tag's id is routed to it from then on.
 */
async function mergeTag(
  tx: Executor,
  t: SyncTable,
  op: SyncOp,
  row: Record<string, unknown>,
  incoming: Version,
  who: Who,
  res: ApplyResult,
  touched: Touched,
): Promise<string | null> {
  const existing = await tx.get<Record<string, unknown> & { id: string }>('SELECT * FROM tags WHERE workspace_id = ? AND name = ?', [row.workspace_id as string, row.name as string]);
  if (!existing) return 'rejected: tag name';
  const remoteId = String(row.id);
  const localKey = JSON.stringify([existing.id]);
  const localVersion = (await version(tx, 'tags', localKey, '*')) ?? { hlc: 0, device: '' };
  const fields = t.columns.filter((c) => !t.key.includes(c) && c !== 'workspace_id' && c !== 'name' && c in row);

  if (!newer(localVersion, incoming)) {
    // This PC's tag is older: it stays, and the other tag's fields merge into it.
    await tx.run('INSERT OR REPLACE INTO sync_aliases(tbl, remote_id, local_id) VALUES (?, ?, ?)', ['tags', remoteId, existing.id]);
    for (const c of fields) {
      await applyField(tx, t, { ...op, key: [existing.id], col: c, value: JSON.stringify(row[c]), prev: 0 }, localKey, row[c], incoming, who, res, touched);
    }
    res.conflicts.push({ kind: 'tag-merged', name: String(row.name), keptId: existing.id, mergedId: remoteId });
    return null;
  }

  // The other PC's tag is older: it replaces this PC's tag. Fields edited here later win.
  const remoteKey = JSON.stringify([remoteId]);
  const keep: Record<string, unknown> = { ...row };
  const fieldVersions = new Map<string, Version>();
  for (const c of fields) {
    const v = (await version(tx, 'tags', localKey, c)) ?? localVersion;
    if (newer(v, incoming)) {
      keep[c] = existing[c];
      fieldVersions.set(c, v);
    }
  }
  await tx.run('UPDATE tags SET name = ? WHERE id = ?', [`${String(existing.name)}\u0000${existing.id}`, existing.id]);
  const cols = t.columns.filter((c) => c in keep);
  await tx.run(`INSERT INTO tags (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`, cols.map((c) => keep[c] as SqlValue));
  for (const pt of await tx.all<{ page_id: string }>('SELECT page_id FROM page_tags WHERE tag_id = ?', [existing.id])) {
    await tx.run('INSERT OR IGNORE INTO page_tags(page_id, tag_id) VALUES (?, ?)', [pt.page_id, remoteId]);
  }
  // Versions of page tags (removed ones too) move with them, so an older add or remove of the
  // same page tag still loses to them.
  const vs = await tx.all<{ row_key: string; col: string; hlc: number; device: string }>(
    `SELECT row_key, col, hlc, device FROM sync_versions WHERE tbl = 'page_tags' AND json_extract(row_key, '$[1]') = ?`,
    [existing.id],
  );
  for (const v of vs) {
    const k = JSON.stringify([JSON.parse(v.row_key)[0], remoteId]);
    const cur = await version(tx, 'page_tags', k, v.col);
    const mine = { hlc: Number(v.hlc), device: v.device };
    if (!cur || newer(mine, cur)) await setVersion(tx, 'page_tags', k, v.col, mine);
    await tx.run('DELETE FROM sync_versions WHERE tbl = ? AND row_key = ? AND col = ?', ['page_tags', v.row_key, v.col]);
  }
  await tx.run('DELETE FROM tags WHERE id = ?', [existing.id]);
  await setVersion(tx, 'tags', remoteKey, '*', incoming);
  for (const [c, v] of fieldVersions) await setVersion(tx, 'tags', remoteKey, c, v);
  await tx.run('UPDATE sync_aliases SET local_id = ? WHERE tbl = ? AND local_id = ?', [remoteId, 'tags', existing.id]);
  await tx.run('INSERT OR REPLACE INTO sync_aliases(tbl, remote_id, local_id) VALUES (?, ?, ?)', ['tags', existing.id, remoteId]);
  res.conflicts.push({ kind: 'tag-merged', name: String(row.name), keptId: remoteId, mergedId: existing.id });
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
      return `rejected: ${errText(e)}`;
    }
    await setVersion(tx, t.name, JSON.stringify(op.key), '*', incoming);
  }
  res.conflicts.push({ kind: 'daily-note', workspaceId: String(op.key[0]), day: String(op.key[1]), keptPageId: kept, otherPageId: other });
  return null;
}
