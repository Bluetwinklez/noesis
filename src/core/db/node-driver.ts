import type { DatabaseSync as DatabaseSyncT } from 'node:sqlite';
import type { ExecResult, SqlDriver, SqlValue } from './driver';

export interface NodeDriverOptions {
  /** Opens the file read-only; every write statement fails at the SQLite level. */
  readOnly?: boolean;
  /** How long SQLite waits for a lock held by another process (the desktop app) before failing. */
  busyTimeoutMs?: number;
}

/** node:sqlite backend used by the automated test-suite, CLI tooling and the Node MCP sidecar. */
export class NodeDriver implements SqlDriver {
  readonly kind = 'node' as const;
  private db: DatabaseSyncT;

  constructor(path = ':memory:', options: NodeDriverOptions = {}) {
    // Loaded via getBuiltinModule so bundler-based test environments (jsdom) don't try to resolve it.
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite');
    this.db = new DatabaseSync(path, { readOnly: options.readOnly === true });
    if (options.busyTimeoutMs) this.db.exec(`PRAGMA busy_timeout = ${Math.floor(options.busyTimeoutMs)}`);
  }

  async exec(sql: string, params: SqlValue[] = []): Promise<ExecResult> {
    const stmt = this.db.prepare(sql);
    if (stmt.columns().length > 0) {
      const rows = stmt.all(...(params as never[])) as Record<string, unknown>[];
      return { rows: rows.map((r) => ({ ...r })), changes: 0, lastInsertRowid: 0 };
    }
    const r = stmt.run(...(params as never[]));
    return { rows: [], changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) };
  }

  async close() {
    this.db.close();
  }
}
