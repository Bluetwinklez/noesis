/**
 * Safety checks shared by every Node process that opens the user's real Noesis database without the
 * desktop app (the MCP sidecar and the local web server). No DOM and no UI code here.
 *
 *  - the schema version must match this build exactly (such a process never migrates a database);
 *  - a consistent, verified backup copy is taken right before writing.
 */
import { existsSync, mkdirSync, readdirSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { LATEST_VERSION } from '../../core/db/migrations';
import { NodeDriver } from '../../core/db/node-driver';

export const BUSY_TIMEOUT_MS = 5000;
export const KEEP_BACKUPS = 5;
export const BACKUP_PREFIX = 'noesis-mcp-before-';

export async function readSchemaVersion(dbPath: string): Promise<number> {
  const probe = new NodeDriver(dbPath, { readOnly: true, busyTimeoutMs: BUSY_TIMEOUT_MS });
  try {
    const r = await probe.exec('SELECT MAX(version) AS v FROM schema_migrations');
    return Number(r.rows[0]?.v ?? 0);
  } catch (e) {
    throw new Error(`"${dbPath}" is not a Noesis database (${e instanceof Error ? e.message : String(e)}).`);
  } finally {
    await probe.close();
  }
}

/** Why a database with this schema version must only be read, or null when it is safe to write. */
export function schemaReadOnlyReason(version: number): string | null {
  if (version === LATEST_VERSION) return null;
  return version > LATEST_VERSION
    ? `database schema v${version} is newer than this build (v${LATEST_VERSION})`
    : `database schema v${version} is older than this build (v${LATEST_VERSION}); open it in Noesis once to migrate`;
}

export async function integrityOk(file: string): Promise<boolean> {
  const d = new NodeDriver(file, { readOnly: true });
  try {
    const r = await d.exec('PRAGMA integrity_check');
    return r.rows.length === 1 && Object.values(r.rows[0])[0] === 'ok';
  } finally {
    await d.close();
  }
}

/** Anything with a `run(sql, params)`, such as the app's `Database` or a raw `NodeDriver` wrapper. */
export interface SqlRunner {
  run(sql: string, params?: (string | number | null | Uint8Array)[]): Promise<unknown>;
}

/** Writes a consistent copy with VACUUM INTO (safe while another process has the database open in WAL mode). */
export async function takeBackup(db: SqlRunner, dir: string): Promise<string> {
  mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const file = path.join(dir, `${BACKUP_PREFIX}${stamp}.db`);
  const discard = () => {
    // A failed VACUUM INTO can leave an empty file and a journal behind; never keep a partial "backup".
    for (const f of [file, `${file}-journal`]) if (existsSync(f)) unlinkSync(f);
  };
  try {
    await db.run('VACUUM INTO ?', [file]);
    if (!(await integrityOk(file))) throw new Error('the backup copy failed its integrity check');
  } catch (e) {
    discard();
    throw e;
  }
  // Only this tool's own backups are rotated; the app's backups are never touched.
  const old = readdirSync(dir)
    .filter((f) => f.startsWith(BACKUP_PREFIX) && f.endsWith('.db'))
    .sort()
    .slice(0, -KEEP_BACKUPS);
  for (const f of old) unlinkSync(path.join(dir, f));
  return file;
}
