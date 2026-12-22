import JSZip from 'jszip';
import type { Database, Executor, Row, SqlValue } from './db/driver';
import { LATEST_VERSION, LEGACY_EVIDENCE_SQL, LEGACY_WEB_ORIGIN_SQL, splitSql } from './db/migrations';
import { resetSync } from './sync/engine';
import { rebuildSearchIndexInTx, type SearchIndexCounts } from './search-rebuild';
import { parseJson, sha256Hex } from '../lib/util';

/** Tables in foreign-key order. FTS tables are rebuilt, not copied. */
export const BACKUP_TABLES = [
  'workspaces',
  'pages',
  'page_snapshots',
  'page_links',
  'tags',
  'page_tags',
  'recents',
  'attachments',
  'db_properties',
  'db_rows',
  'db_views',
  'db_automations',
  'tasks',
  'notebooks',
  'sources',
  'source_chunks',
  'notebook_sources',
  'chat_messages',
  'notebook_notes',
  'audio_overviews',
  'semantic_links',
  'settings',
  'page_batches',
  'agent_activity',
  'daily_notes',
] as const;

/** Tables added after the first backup format, with the schema version that introduced them. */
const TABLE_SINCE: Partial<Record<(typeof BACKUP_TABLES)[number], number>> = { agent_activity: 6, daily_notes: 7, db_automations: 14, page_batches: 15 };

/** Label written into backup manifests created automatically before destructive AI changes. */
export const BEFORE_AI_BACKUP_LABEL = 'before AI changes';

export interface BackupManifest {
  format: 'noesis-backup';
  formatVersion: 1;
  schemaVersion: number;
  createdAt: string;
  appVersion: string;
  /** Optional human-readable label (for example "before AI changes"). */
  label?: string;
  tables: Record<string, number>;
  attachments: { key: string; sha256: string; size: number }[];
  dataSha256: string;
}

export interface CreateBackupOptions {
  label?: string;
}

export interface BlobAccess {
  get(key: string): Promise<Uint8Array>;
  put(fileName: string, bytes: Uint8Array): Promise<string>;
}

export async function createBackup(
  db: Database,
  blobs: BlobAccess | null,
  appVersion = '0.1.0',
  options?: CreateBackupOptions,
): Promise<Uint8Array> {
  const data: Record<string, Row[]> = {};
  // The schema the data really has: a backup taken before migrations (after an update) is older
  // than this build, and restore relies on the manifest to know which tables and columns exist.
  let schemaVersion = LATEST_VERSION;
  // Read every table under the same lock and SQLite snapshot. An autosave or
  // source import cannot leave the archive with mismatched parent/child rows.
  await db.transaction(async (tx) => {
    const existing = new Set((await tx.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")).map((r) => r.name));
    // A database that has not been migrated yet has no rows in newer tables.
    for (const t of BACKUP_TABLES) data[t] = existing.has(t) ? await tx.all(`SELECT * FROM ${t}`) : [];
    if (existing.has('schema_migrations')) {
      const v = (await tx.get<{ v: number | null }>('SELECT MAX(version) AS v FROM schema_migrations'))?.v;
      if (v) schemaVersion = Number(v);
    }
  });
  const dataJson = JSON.stringify(data);
  const zip = new JSZip();
  const attachments: BackupManifest['attachments'] = [];
  if (data.attachments.length && !blobs) throw new BackupError('Attachment storage is required for a complete backup.');
  if (blobs) {
    for (const a of data.attachments as { storage_key: string }[]) {
      try {
        const bytes = await blobs.get(a.storage_key);
        zip.file(`attachments/${encodeURIComponent(a.storage_key)}`, bytes);
        attachments.push({ key: a.storage_key, sha256: await sha256Hex(bytes), size: bytes.byteLength });
      } catch {
        throw new BackupError('An attachment could not be read. Backup cancelled to avoid creating an incomplete archive.');
      }
    }
  }
  const dataBytes = new TextEncoder().encode(dataJson);
  const manifest: BackupManifest = {
    format: 'noesis-backup',
    formatVersion: 1,
    schemaVersion,
    createdAt: new Date().toISOString(),
    appVersion,
    ...(options?.label ? { label: options.label } : {}),
    tables: Object.fromEntries(BACKUP_TABLES.map((t) => [t, data[t].length])),
    attachments,
    dataSha256: await sha256Hex(dataBytes),
  };
  zip.file('manifest.json', JSON.stringify(manifest, null, 2));
  zip.file('data.json', dataBytes);
  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });
}

export class BackupError extends Error {}

/** Validates an archive without touching the database. */
export async function inspectBackup(bytes: Uint8Array): Promise<{ manifest: BackupManifest; data: Record<string, Row[]>; zip: JSZip }> {
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(bytes);
  } catch {
    throw new BackupError('The file is not a valid Noesis backup archive.');
  }
  const mf = zip.file('manifest.json');
  const df = zip.file('data.json');
  if (!mf || !df) throw new BackupError('Backup archive is missing manifest.json or data.json.');
  const manifest = parseJson<BackupManifest | null>(await mf.async('string'), null);
  if (!manifest || manifest.format !== 'noesis-backup') throw new BackupError('Unrecognised backup format.');
  if (manifest.formatVersion !== 1 || !Number.isInteger(manifest.schemaVersion) || manifest.schemaVersion < 1)
    throw new BackupError('Unsupported backup format or schema version.');
  if (manifest.schemaVersion > LATEST_VERSION)
    throw new BackupError('This backup was created by a newer version of Noesis. Update the app to restore it.');
  const dataBytes = await df.async('uint8array');
  if ((await sha256Hex(dataBytes)) !== manifest.dataSha256)
    throw new BackupError('Backup integrity check failed: data checksum does not match (file is corrupted).');
  const data = parseJson<Record<string, Row[]> | null>(new TextDecoder().decode(dataBytes), null);
  if (!data || Array.isArray(data) || typeof data !== 'object') throw new BackupError('Backup data is unreadable.');
  if (!manifest.tables || typeof manifest.tables !== 'object' || Array.isArray(manifest.tables) || !Array.isArray(manifest.attachments))
    throw new BackupError('Backup manifest is malformed.');
  for (const t of BACKUP_TABLES) {
    // Backups made before a table existed simply have no rows for it.
    if ((TABLE_SINCE[t] ?? 0) > manifest.schemaVersion && !(t in manifest.tables)) {
      data[t] = [];
      continue;
    }
    const n = manifest.tables[t];
    if (!Number.isInteger(n) || n < 0 || !Array.isArray(data[t]) || data[t].length !== n || data[t].some((r) => !r || typeof r !== 'object' || Array.isArray(r)))
      throw new BackupError(`Backup integrity check failed for table ${t}.`);
  }
  const keys = new Set<string>();
  for (const a of manifest.attachments) {
    if (!a || typeof a.key !== 'string' || !a.key || keys.has(a.key) || !Number.isSafeInteger(a.size) || a.size < 0 || typeof a.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(a.sha256))
      throw new BackupError('Backup attachment manifest is malformed.');
    keys.add(a.key);
    const file = zip.file(`attachments/${encodeURIComponent(a.key)}`);
    if (!file) throw new BackupError('A required attachment is missing from the archive.');
    const content = await file.async('uint8array');
    if (content.byteLength !== a.size || (await sha256Hex(content)) !== a.sha256)
      throw new BackupError('An attachment failed its size or checksum verification.');
  }
  if (data.attachments.some((a) => !keys.has(String(a.storage_key)))) throw new BackupError('Backup does not contain all referenced attachments.');
  return { manifest, data, zip };
}

/**
 * Replaces all local data with the backup content inside one transaction, so
 * a failure leaves the existing data untouched.
 */
export async function restoreBackup(db: Database, bytes: Uint8Array, blobs: BlobAccess | null): Promise<BackupManifest> {
  const { manifest, data, zip } = await inspectBackup(bytes);
  if (manifest.attachments.length && !blobs) throw new BackupError('Attachment storage is required to restore this backup.');
  // Write attachment files first; rows reference the new storage keys.
  const keyMap = new Map<string, string>();
  if (blobs) {
    for (const a of manifest.attachments) {
      const f = zip.file(`attachments/${encodeURIComponent(a.key)}`);
      if (!f) throw new BackupError('A required attachment is missing from the archive.');
      const content = await f.async('uint8array');
      if ((await sha256Hex(content)) !== a.sha256) throw new BackupError(`Attachment ${a.key} is corrupted.`);
      const name = a.key.replace(/^[0-9a-f-]{36}-/, '');
      keyMap.set(a.key, await blobs.put(name, content));
    }
  }
  await db.transaction(async (tx) => {
      // Defer constraints only inside this transaction. Other queued operations
      // must never observe foreign key enforcement disabled during a restore.
      await tx.run('PRAGMA defer_foreign_keys = ON');
      // A restore replaces everything: never record it as edits, and rejoin sync as a new device.
      const syncing = !!(await tx.get("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'sync_meta'"));
      if (syncing) await tx.run("UPDATE sync_meta SET value = 'off' WHERE key = 'mode'");
      for (const t of [...BACKUP_TABLES].reverse()) await tx.run(`DELETE FROM ${t}`);
      await tx.run('DELETE FROM search_index');
      for (const t of BACKUP_TABLES) {
        const rows = data[t] ?? [];
        if (!rows.length) continue;
        const cols = await tableColumns(tx, t);
        for (const r of rows) {
          if (t === 'attachments' && keyMap.has(String(r.storage_key))) r.storage_key = keyMap.get(String(r.storage_key));
          const present = cols.filter((c) => c in r);
          await tx.run(
            `INSERT INTO ${t}(${present.join(',')}) VALUES (${present.map(() => '?').join(',')})`,
            present.map((c) => r[c] as SqlValue),
          );
        }
      }
      if (manifest.schemaVersion < 5) await tx.run(LEGACY_EVIDENCE_SQL);
      if (manifest.schemaVersion < 16) for (const stmt of splitSql(LEGACY_WEB_ORIGIN_SQL)) await tx.run(stmt);
      const fk = await tx.all('PRAGMA foreign_key_check');
      if (fk.length) throw new BackupError(`Backup contains ${fk.length} broken references; restore aborted.`);
      await rebuildSearchIndex(tx);
      if (syncing) await resetSync(tx);
  });
  return manifest;
}

async function tableColumns(ex: Executor, table: string): Promise<string[]> {
  const rows = await ex.all<{ name: string }>(`PRAGMA table_info(${table})`);
  return rows.map((r) => r.name);
}

/** Recomputes all FTS indexes from the source tables inside an existing transaction. */
export async function rebuildSearchIndex(ex: Executor): Promise<SearchIndexCounts> {
  return rebuildSearchIndexInTx(ex);
}
