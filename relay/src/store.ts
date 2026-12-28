/**
 * Storage of one sync chain (and of the list of chains) as plain functions over a small SQLite
 * interface, so the tests run them on node:sqlite and the Worker on a Durable Object.
 *
 * Tables: `meta` holds counters, `files` one row per file with the change number (`rev`) of its last
 * write, `chunks` the bytes in pieces of at most CHUNK_BYTES. A chunk's key is `file * 1024 + n`,
 * which needs no second index: every index entry would cost a row write from the daily allowance.
 */
import {
  CHAIN_TTL_MS,
  CHANGES_PAGE,
  CHUNK_BYTES,
  EMPTY_CHAIN_TTL_MS,
  MAX_CHAIN_BYTES,
  MAX_CHAIN_FILES,
  TOUCH_MS,
  WORKSPACE_PATH,
  type PathKind,
  type RelayErrorCode,
} from './protocol';

export type SqlParam = string | number | Uint8Array;

export interface Sql {
  /** Runs one statement and returns its rows. Blobs come back as Uint8Array. */
  all<T = Record<string, unknown>>(query: string, ...params: SqlParam[]): T[];
  /** Runs `fn` in one transaction: all of its writes are kept, or none when it throws. */
  tx<T>(fn: () => T): T;
}

const CHUNKS_PER_FILE = 1024;

export function chainExists(sql: Sql): boolean {
  return sql.all("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'meta'").length > 0;
}

function num(sql: Sql, key: string): number {
  return Number(sql.all<{ value: number }>('SELECT value FROM meta WHERE key = ?', key)[0]?.value ?? 0);
}
const setNum = (sql: Sql, key: string, value: number) => sql.all('UPDATE meta SET value = ? WHERE key = ?', value, key);

/** Makes the tables of a new chain and stores its workspace.json, all in one transaction. */
export function createChain(sql: Sql, chainId: string, workspace: Uint8Array, now: number): void {
  sql.tx(() => {
    sql.all('CREATE TABLE meta (key TEXT PRIMARY KEY, value) WITHOUT ROWID');
    sql.all('CREATE TABLE files (rev INTEGER PRIMARY KEY, path TEXT NOT NULL UNIQUE, file INTEGER NOT NULL, size INTEGER NOT NULL)');
    sql.all('CREATE TABLE chunks (id INTEGER PRIMARY KEY, bytes BLOB NOT NULL)');
    const start: [string, string | number][] = [
      ['chain', chainId],
      ['rev', 0],
      ['next_file', 1],
      ['bytes', 0],
      ['files', 0],
      ['batches', 0],
      ['last_used', now],
    ];
    for (const [key, value] of start) sql.all('INSERT INTO meta(key, value) VALUES (?, ?)', key, value);
    insertFile(sql, WORKSPACE_PATH, workspace);
  });
}

export function chainIdOf(sql: Sql): string {
  return String(sql.all<{ value: string }>("SELECT value FROM meta WHERE key = 'chain'")[0]?.value ?? '');
}

interface FileRow {
  rev: number;
  path: string;
  file: number;
  size: number;
}

const findFile = (sql: Sql, path: string): FileRow | undefined => sql.all<FileRow>('SELECT rev, path, file, size FROM files WHERE path = ?', path)[0];

function insertFile(sql: Sql, path: string, bytes: Uint8Array): number {
  const file = num(sql, 'next_file');
  const rev = num(sql, 'rev') + 1;
  for (let n = 0, at = 0; at < bytes.length; n++, at += CHUNK_BYTES) {
    sql.all('INSERT INTO chunks(id, bytes) VALUES (?, ?)', file * CHUNKS_PER_FILE + n, bytes.subarray(at, at + CHUNK_BYTES));
  }
  sql.all('INSERT INTO files(rev, path, file, size) VALUES (?, ?, ?, ?)', rev, path, file, bytes.length);
  setNum(sql, 'next_file', file + 1);
  setNum(sql, 'rev', rev);
  setNum(sql, 'bytes', num(sql, 'bytes') + bytes.length);
  setNum(sql, 'files', num(sql, 'files') + 1);
  return rev;
}

const chunkRows = (sql: Sql, f: FileRow) =>
  sql.all<{ bytes: Uint8Array }>('SELECT bytes FROM chunks WHERE id >= ? AND id < ? ORDER BY id', f.file * CHUNKS_PER_FILE, (f.file + 1) * CHUNKS_PER_FILE);

function sameBytes(sql: Sql, f: FileRow, bytes: Uint8Array): boolean {
  if (f.size !== bytes.length) return false;
  let at = 0;
  for (const { bytes: part } of chunkRows(sql, f)) {
    for (let i = 0; i < part.length; i++) if (part[i] !== bytes[at + i]) return false;
    at += part.length;
  }
  return at === bytes.length;
}

export type PutResult = { rev: number; created: boolean } | { error: RelayErrorCode };

/**
 * Stores a file of an existing chain. Batches and workspace.json are written once: the same bytes
 * again are fine (an upload whose answer got lost), other bytes are refused. Only ack.bin changes.
 */
export function putFile(sql: Sql, kind: PathKind, path: string, bytes: Uint8Array): PutResult {
  return sql.tx((): PutResult => {
    const old = findFile(sql, path);
    if (old) {
      if (sameBytes(sql, old, bytes)) return { rev: old.rev, created: false };
      if (kind !== 'ack') return { error: 'exists' };
    }
    const size = num(sql, 'bytes') - (old?.size ?? 0) + bytes.length;
    if (size > MAX_CHAIN_BYTES || (!old && num(sql, 'files') >= MAX_CHAIN_FILES)) return { error: 'chain_full' };
    if (old) {
      sql.all('DELETE FROM chunks WHERE id >= ? AND id < ?', old.file * CHUNKS_PER_FILE, (old.file + 1) * CHUNKS_PER_FILE);
      sql.all('DELETE FROM files WHERE rev = ?', old.rev);
      setNum(sql, 'bytes', num(sql, 'bytes') - old.size);
      setNum(sql, 'files', num(sql, 'files') - 1);
    }
    const rev = insertFile(sql, path, bytes);
    if (kind === 'batch') setNum(sql, 'batches', num(sql, 'batches') + 1);
    return { rev, created: true };
  });
}

export interface ChangeList {
  /** The chain's change number: it grows with every stored file. */
  rev: number;
  files: { path: string; rev: number; size: number }[];
  /** True when more entries follow; ask again with the last entry's rev. */
  more: boolean;
}

/** Files written after change `since`, oldest first. With nothing new this reads a single row. */
export function changesSince(sql: Sql, since: number): ChangeList {
  const rev = num(sql, 'rev');
  if (since >= rev) return { rev, files: [], more: false };
  const files = sql.all<{ path: string; rev: number; size: number }>('SELECT path, rev, size FROM files WHERE rev > ? ORDER BY rev LIMIT ?', since, CHANGES_PAGE + 1);
  return { rev, files: files.slice(0, CHANGES_PAGE), more: files.length > CHANGES_PAGE };
}

export function fileSize(sql: Sql, path: string): number | null {
  return findFile(sql, path)?.size ?? null;
}

export function readFile(sql: Sql, path: string): Uint8Array | null {
  const f = findFile(sql, path);
  if (!f) return null;
  const out = new Uint8Array(f.size);
  let at = 0;
  for (const { bytes } of chunkRows(sql, f)) {
    out.set(bytes, at);
    at += bytes.length;
  }
  return out;
}

/** Notes that the chain is in use, at most once a day. */
export function touchChain(sql: Sql, now: number): void {
  if (now - num(sql, 'last_used') >= TOUCH_MS) setNum(sql, 'last_used', now);
}

/** When the chain may be removed if nobody uses it until then. */
export function chainExpiry(sql: Sql): number {
  return num(sql, 'last_used') + (num(sql, 'batches') ? CHAIN_TTL_MS : EMPTY_CHAIN_TTL_MS);
}

// ---------------- the list of chains ----------------

/**
 * Takes one of the relay's places for a chain. Asking again for the same chain changes nothing, so a
 * creation that broke off half way is finished by its retry.
 */
export function reserveChain(sql: Sql, chainId: string, max: number, now: number): boolean {
  return sql.tx(() => {
    sql.all('CREATE TABLE IF NOT EXISTS chains (id TEXT PRIMARY KEY, created INTEGER NOT NULL) WITHOUT ROWID');
    if (sql.all('SELECT 1 AS x FROM chains WHERE id = ?', chainId).length) return true;
    if (Number(sql.all<{ n: number }>('SELECT COUNT(*) AS n FROM chains')[0].n) >= max) return false;
    sql.all('INSERT INTO chains(id, created) VALUES (?, ?)', chainId, now);
    return true;
  });
}

export function releaseChain(sql: Sql, chainId: string): void {
  sql.tx(() => {
    sql.all('CREATE TABLE IF NOT EXISTS chains (id TEXT PRIMARY KEY, created INTEGER NOT NULL) WITHOUT ROWID');
    sql.all('DELETE FROM chains WHERE id = ?', chainId);
  });
}
