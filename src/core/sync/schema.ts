import { SYNC_TABLES_V16, syncTriggerNames as triggerNames, type SyncTable } from '../db/migrations';

export type { SyncTable };

/**
 * Which tables and columns sync between PCs, and the SQLite triggers that record every local
 * change into `sync_ops` (see docs/architecture/sync-design.md).
 *
 * Triggers fire only while `sync_meta.mode = 'on'`: nothing is logged for people who never turn
 * sync on, and nothing is logged while remote changes are being applied (`mode = 'applying'`).
 * Recording happens in the database itself, so writes from the MCP sidecar are captured too.
 *
 * The table list and trigger SQL live in `db/migrations.ts` (`SYNC_TABLES_V11`, then `SYNC_TABLES_V13`, `SYNC_TABLES_V14`, `SYNC_TABLES_V16`). A migration that
 * adds a column to a synced table defines a new list there, re-creates the triggers with
 * `syncTriggersSql(newList)`, and points `SYNC_TABLES` below at it; the schema test fails until
 * the list matches the real tables.
 */

/** The current synced tables (the list of the latest migration that changed them). */
export const SYNC_TABLES: SyncTable[] = SYNC_TABLES_V16;

/**
 * Tables that deliberately never sync: derived data rebuilt on each PC (search, chunks, links
 * between pages read from their bodies, links suggested by embeddings), per-PC state (recents,
 * settings, agent activity, history snapshots) and bookkeeping.
 */
export const LOCAL_TABLES = [
  'page_links', 'page_snapshots', 'settings', 'semantic_links', 'recents', 'agent_activity', 'page_batches', 'source_chunks', 'schema_migrations',
  'sync_meta', 'sync_clock', 'sync_ops', 'sync_versions', 'sync_aliases', 'sync_peers',
];

export const syncTable = (name: string) => SYNC_TABLES.find((t) => t.name === name);
export const syncTriggerNames = () => triggerNames(SYNC_TABLES);
