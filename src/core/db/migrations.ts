import type { Database } from './driver';

// ---- sync change log (src/core/sync, docs/architecture/sync-design.md) ----
// Kept in this file because migrations must load without other modules (scripts/seed-large-data.mjs).

export interface SyncTable {
  name: string;
  /** Primary key columns, in order. */
  key: string[];
  /** Columns that sync (key columns included). */
  columns: string[];
  /** Columns that stay on this PC (processing state, per-PC reminders). */
  local?: string[];
  /** JSON object columns that sync key by key (`col/key` ops), so concurrent edits of different keys merge. */
  maps?: string[];
}

/**
 * Synced tables as of migration 11, in foreign-key order (parents first; also the order of a
 * first full snapshot). Frozen: a later migration that changes a synced table defines a new list
 * and re-creates the triggers with `syncTriggersSql(newList)`.
 */
export const SYNC_TABLES_V11: SyncTable[] = [
  { name: 'workspaces', key: ['id'], columns: ['id', 'name', 'icon', 'created_at', 'updated_at'] },
  {
    name: 'pages',
    key: ['id'],
    columns: [
      'id', 'workspace_id', 'parent_id', 'kind', 'title', 'icon', 'cover', 'content_json', 'is_favorite',
      'is_pinned', 'is_template', 'archived_at', 'deleted_at', 'sort_order', 'created_at', 'updated_at',
    ],
    // Derived from content_json on each PC, so it always matches the body that won.
    local: ['content_text'],
  },
  { name: 'tags', key: ['id'], columns: ['id', 'workspace_id', 'name', 'color'] },
  { name: 'page_tags', key: ['page_id', 'tag_id'], columns: ['page_id', 'tag_id'] },
  { name: 'attachments', key: ['id'], columns: ['id', 'workspace_id', 'file_name', 'mime', 'size', 'storage_key', 'sha256', 'created_at'] },
  { name: 'db_properties', key: ['id'], columns: ['id', 'database_id', 'name', 'type', 'options_json', 'sort_order'] },
  { name: 'db_rows', key: ['id'], columns: ['id', 'database_id', 'values_json', 'sort_order', 'created_at', 'updated_at'], maps: ['values_json'] },
  { name: 'db_views', key: ['id'], columns: ['id', 'database_id', 'name', 'type', 'config_json', 'sort_order'] },
  {
    name: 'tasks',
    key: ['id'],
    columns: [
      'id', 'workspace_id', 'parent_id', 'project_page_id', 'source_page_id', 'title', 'notes', 'status', 'priority', 'due_at',
      'remind_at', 'recurrence', 'completed_at', 'sort_order', 'created_at', 'updated_at', 'next_task_id',
    ],
    local: ['notified_at'],
  },
  { name: 'notebooks', key: ['id'], columns: ['id', 'workspace_id', 'title', 'description', 'icon', 'created_at', 'updated_at'] },
  {
    name: 'sources',
    key: ['id'],
    columns: [
      'id', 'workspace_id', 'title', 'kind', 'origin', 'mime', 'size', 'attachment_id', 'text_content', 'page_count', 'metadata_json',
      'created_at', 'updated_at',
    ],
    // Chunks and embeddings are rebuilt on each PC, so their processing state is per PC.
    local: ['status', 'stage', 'error', 'embedding_model'],
  },
  { name: 'notebook_sources', key: ['notebook_id', 'source_id'], columns: ['notebook_id', 'source_id', 'selected'] },
  {
    name: 'chat_messages',
    key: ['id'],
    columns: ['id', 'notebook_id', 'role', 'content', 'citations_json', 'status', 'created_at', 'insufficient'],
  },
  {
    name: 'notebook_notes',
    key: ['id'],
    columns: ['id', 'notebook_id', 'kind', 'title', 'content_md', 'data_json', 'citations_json', 'created_at', 'updated_at'],
  },
  {
    name: 'audio_overviews',
    key: ['id'],
    columns: [
      'id', 'notebook_id', 'title', 'language', 'length', 'format', 'script_json', 'attachment_id', 'provider', 'source_ids_json',
      'created_at',
    ],
  },
  { name: 'daily_notes', key: ['workspace_id', 'day'], columns: ['workspace_id', 'day', 'page_id'] },
];

/** v13: pages gain `is_locked` and `aliases`; everything else as in v11. */
export const SYNC_TABLES_V13: SyncTable[] = SYNC_TABLES_V11.map((t) =>
  t.name === 'pages' ? { ...t, columns: [...t.columns, 'is_locked', 'aliases'] } : t,
);

/** v14: database automations (one row each, after the views of their database); everything else as in v13. */
export const SYNC_TABLES_V14: SyncTable[] = SYNC_TABLES_V13.flatMap((t) =>
  t.name === 'db_views'
    ? [t, { name: 'db_automations', key: ['id'], columns: ['id', 'database_id', 'config_json', 'enabled', 'sort_order', 'created_at'] }]
    : [t],
);

/** v16: pages gain `web_origin`; everything else as in v14. */
export const SYNC_TABLES_V16: SyncTable[] = SYNC_TABLES_V14.map((t) =>
  t.name === 'pages' ? { ...t, columns: [...t.columns, 'web_origin'] } : t,
);


const q = (s: string) => `'${s.replace(/'/g, "''")}'`;
/** Recording runs while sync is on and while it is paused (paused PCs still keep their changes for later). */
const MODE_ON = `(SELECT value FROM sync_meta WHERE key = 'mode') IN ('on', 'paused')`;
const NOW_MS = `CAST((julianday('now') - 2440587.5) * 86400000.0 AS INTEGER)`;
/** Hybrid logical clock: never goes backwards, follows wall time, and is pushed forward by remote ops. */
const TICK = `UPDATE sync_clock SET hlc = MAX(hlc + 1, ${NOW_MS}) WHERE id = 1;`;
const HLC = `(SELECT hlc FROM sync_clock WHERE id = 1)`;
const DEVICE = `(SELECT value FROM sync_meta WHERE key = 'device')`;
/** Ops at or below this sequence were handed to the transport and must not change any more. */
const SENT = `(SELECT MAX(CAST(value AS INTEGER)) FROM sync_meta WHERE key IN ('exported', 'inflight'))`;

const rowKey = (t: SyncTable, rec: 'NEW' | 'OLD') => `json_array(${t.key.map((k) => `${rec}.${k}`).join(', ')})`;

/**
 * Version writes as DELETE + plain INSERT: inside a trigger, `INSERT OR REPLACE` takes the conflict
 * policy of the outer statement, so an outer `INSERT OR IGNORE` (re-adding a tag) would silently
 * keep a stale version.
 */
const putVersion = (T: string, key: string, col: string) =>
  `DELETE FROM sync_versions WHERE tbl = ${T} AND row_key = ${key} AND col = ${col};
  INSERT INTO sync_versions(tbl, row_key, col, hlc, device) VALUES (${T}, ${key}, ${col}, ${HLC}, ${DEVICE});`;

/**
 * `prev`: the version this PC had seen before the edit. Unsent edits of one field fold into one op
 * that keeps the oldest `prev`, but only while the field's version is still this PC's own: once a
 * remote edit replaced it, the new edit was made on top of that remote version.
 */
const prevOf = (T: string, key: string, col: string, unsent: string) => `COALESCE(
    (SELECT prev FROM sync_ops WHERE ${unsent} AND (SELECT device FROM sync_versions WHERE tbl = ${T} AND row_key = ${key} AND col = ${col}) = ${DEVICE} ORDER BY seq LIMIT 1),
    (SELECT hlc FROM sync_versions WHERE tbl = ${T} AND row_key = ${key} AND col = ${col}),
    (SELECT hlc FROM sync_versions WHERE tbl = ${T} AND row_key = ${key} AND col = '*'), 0)`;

/** JSON text of a json_each() value. */
const eachJson = (e: string) =>
  `CASE ${e}.type WHEN 'true' THEN 'true' WHEN 'false' THEN 'false' WHEN 'null' THEN 'null' WHEN 'object' THEN ${e}.value WHEN 'array' THEN ${e}.value ELSE json_quote(${e}.value) END`;

export function syncTriggerNames(tables: SyncTable[]): string[] {
  return tables.flatMap((t) => [
    `sync_${t.name}_ins`,
    `sync_${t.name}_del`,
    ...t.columns.filter((c) => !t.key.includes(c)).map((c) => `sync_${t.name}_upd_${c}`),
  ]);
}

/** DROP + CREATE for every sync trigger; run by each migration that changes a synced table. */
export function syncTriggersSql(tables: SyncTable[]): string {
  const out: string[] = syncTriggerNames(tables).map((n) => `DROP TRIGGER IF EXISTS ${n};`);
  for (const t of tables) {
    const T = q(t.name);
    const nk = rowKey(t, 'NEW');
    const ok = rowKey(t, 'OLD');
    const row = `json_object(${t.columns.map((c) => `${q(c)}, NEW.${c}`).join(', ')})`;
    out.push(`CREATE TRIGGER sync_${t.name}_ins AFTER INSERT ON ${t.name} WHEN ${MODE_ON} BEGIN
  ${TICK}
  INSERT INTO sync_ops(hlc, tbl, row_key, col, value, prev) VALUES (${HLC}, ${T}, ${nk}, '*', ${row}, 0);
  ${putVersion(T, nk, "'*'")}
END;`);
    // Field versions of a deleted row are dropped: a re-created row starts fresh.
    out.push(`CREATE TRIGGER sync_${t.name}_del AFTER DELETE ON ${t.name} WHEN ${MODE_ON} BEGIN
  ${TICK}
  DELETE FROM sync_ops WHERE tbl = ${T} AND row_key = ${ok} AND seq > ${SENT};
  INSERT INTO sync_ops(hlc, tbl, row_key, col, value, prev) VALUES (${HLC}, ${T}, ${ok}, '-', NULL, 0);
  DELETE FROM sync_versions WHERE tbl = ${T} AND row_key = ${ok} AND col NOT IN ('*', '-');
  ${putVersion(T, ok, "'-'")}
END;`);
    for (const c of t.columns.filter((x) => !t.key.includes(x))) {
      const C = q(c);
      const unsent = `tbl = ${T} AND row_key = ${nk} AND col = ${C} AND seq > ${SENT}`;
      if (t.maps?.includes(c)) {
        // A JSON object column (database row cells): one op per changed key, so two PCs editing
        // different cells of one row both keep their edit. A removed key travels as a NULL value.
        const KC = `${q(c + '/')} || k.key`;
        const obj = (rec: string) =>
          `(CASE WHEN json_valid(${rec}.${c}) THEN CASE WHEN json_type(${rec}.${c}) = 'object' THEN ${rec}.${c} ELSE '{}' END ELSE '{}' END)`;
        const unsentK = `tbl = ${T} AND row_key = ${nk} AND col = ${KC} AND seq > ${SENT}`;
        const changed = `SELECT n.key AS key, ${eachJson('n')} AS v FROM json_each(${obj('NEW')}) n
      WHERE NOT EXISTS (SELECT 1 FROM json_each(${obj('OLD')}) o WHERE o.key = n.key AND ${eachJson('o')} = ${eachJson('n')})
    UNION ALL SELECT o.key, NULL FROM json_each(${obj('OLD')}) o WHERE NOT EXISTS (SELECT 1 FROM json_each(${obj('NEW')}) n WHERE n.key = o.key)`;
        out.push(`CREATE TRIGGER sync_${t.name}_upd_${c} AFTER UPDATE OF ${c} ON ${t.name} WHEN ${MODE_ON} AND OLD.${c} IS NOT NEW.${c} BEGIN
  ${TICK}
  INSERT INTO sync_ops(hlc, tbl, row_key, col, value, prev)
    SELECT ${HLC}, ${T}, ${nk}, ${KC}, k.v, ${prevOf(T, nk, KC, unsentK)} FROM (${changed}) k;
  DELETE FROM sync_ops WHERE tbl = ${T} AND row_key = ${nk} AND col LIKE ${q(c + '/%')} AND seq > ${SENT}
    AND seq < (SELECT MAX(s.seq) FROM sync_ops s WHERE s.tbl = sync_ops.tbl AND s.row_key = sync_ops.row_key AND s.col = sync_ops.col);
  DELETE FROM sync_versions WHERE tbl = ${T} AND row_key = ${nk} AND col IN (SELECT ${KC} FROM (${changed}) k);
  INSERT INTO sync_versions(tbl, row_key, col, hlc, device) SELECT ${T}, ${nk}, ${KC}, ${HLC}, ${DEVICE} FROM (${changed}) k;
END;`);
        continue;
      }
      out.push(`CREATE TRIGGER sync_${t.name}_upd_${c} AFTER UPDATE OF ${c} ON ${t.name} WHEN ${MODE_ON} AND OLD.${c} IS NOT NEW.${c} BEGIN
  ${TICK}
  INSERT INTO sync_ops(hlc, tbl, row_key, col, value, prev) VALUES (${HLC}, ${T}, ${nk}, ${C}, json_quote(NEW.${c}), ${prevOf(T, nk, C, unsent)});
  DELETE FROM sync_ops WHERE ${unsent} AND seq < (SELECT MAX(seq) FROM sync_ops);
  ${putVersion(T, nk, C)}
END;`);
    }
  }
  return out.join('\n');
}

/** Tables for the change log; sync stays off until the user turns it on. */
export const SYNC_TABLES_SQL = `
CREATE TABLE sync_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
INSERT INTO sync_meta(key, value) VALUES ('mode', 'off'), ('device', ''), ('device_name', ''), ('exported', '0'), ('inflight', '0');
CREATE TABLE sync_clock (id INTEGER PRIMARY KEY CHECK (id = 1), hlc INTEGER NOT NULL);
INSERT INTO sync_clock(id, hlc) VALUES (1, 0);
CREATE TABLE sync_ops (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  hlc INTEGER NOT NULL,
  tbl TEXT NOT NULL,
  row_key TEXT NOT NULL,
  col TEXT NOT NULL,
  value TEXT,
  prev INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_sync_ops_field ON sync_ops(tbl, row_key, col);
CREATE TABLE sync_versions (
  tbl TEXT NOT NULL,
  row_key TEXT NOT NULL,
  col TEXT NOT NULL,
  hlc INTEGER NOT NULL,
  device TEXT NOT NULL,
  PRIMARY KEY (tbl, row_key, col)
);
CREATE TABLE sync_aliases (
  tbl TEXT NOT NULL,
  remote_id TEXT NOT NULL,
  local_id TEXT NOT NULL,
  PRIMARY KEY (tbl, remote_id)
);
CREATE TABLE sync_peers (device TEXT PRIMARY KEY, seq INTEGER NOT NULL, name TEXT NOT NULL DEFAULT '', applied_at INTEGER NOT NULL);
`;

export interface Migration {
  version: number;
  name: string;
  sql: string;
}

const FTS_TOKENIZER = "tokenize = 'unicode61 remove_diacritics 2'";

export const LEGACY_EVIDENCE_SQL = `UPDATE chat_messages SET insufficient = 1
WHERE role = 'assistant' AND status = 'complete'
AND CASE WHEN json_valid(citations_json) THEN json_array_length(citations_json) = 0 ELSE 1 END;`;

/** Address in the source line ("🔗 address · date" in a quote) that the web clipper puts first; NULL without one. */
const CLIP_URL_SQL = `CASE WHEN json_valid(content_json) THEN
  CASE WHEN json_extract(content_json, '$.content[0].type') = 'blockquote'
    AND json_extract(content_json, '$.content[0].content[0].content[0].text') LIKE '🔗%'
    AND json_extract(content_json, '$.content[0].content[0].content[1].marks[0].attrs.href') LIKE 'http%'
  THEN json_extract(content_json, '$.content[0].content[0].content[1].marks[0].attrs.href') END END`;

/**
 * Marks clips saved before v16 (also run when an older backup is restored). A page counts as a clip when
 * the activity log says it was made by `clip_web_page`, or when it is directly under the "Web clips" page
 * and still starts with the clipper's source line.
 */
export const LEGACY_WEB_ORIGIN_SQL = `UPDATE pages SET web_origin = COALESCE(${CLIP_URL_SQL}, '')
WHERE web_origin IS NULL AND kind = 'page' AND (
  id IN (SELECT page_id FROM agent_activity WHERE action = 'clip_web_page' AND page_id IS NOT NULL)
  OR (${CLIP_URL_SQL} IS NOT NULL AND (
    parent_id IN (SELECT id FROM pages WHERE title = 'Web clips')
    OR EXISTS (SELECT 1 FROM settings s WHERE s.key = 'clipsPage:' || pages.workspace_id AND s.value_json = json_quote(pages.parent_id)))));
UPDATE page_snapshots SET web_origin = (SELECT p.web_origin FROM pages p WHERE p.id = page_snapshots.page_id);`;

export const migrations: Migration[] = [
  {
    version: 1,
    name: 'initial_schema',
    sql: `
CREATE TABLE workspaces (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  icon TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE pages (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  parent_id TEXT REFERENCES pages(id) ON DELETE CASCADE,
  kind TEXT NOT NULL DEFAULT 'page' CHECK (kind IN ('page','database')),
  title TEXT NOT NULL DEFAULT '',
  icon TEXT,
  cover TEXT,
  content_json TEXT,
  content_text TEXT NOT NULL DEFAULT '',
  is_favorite INTEGER NOT NULL DEFAULT 0,
  is_pinned INTEGER NOT NULL DEFAULT 0,
  is_template INTEGER NOT NULL DEFAULT 0,
  archived_at INTEGER,
  deleted_at INTEGER,
  sort_order REAL NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_pages_parent ON pages(workspace_id, parent_id, sort_order);
CREATE INDEX idx_pages_updated ON pages(workspace_id, updated_at DESC);
CREATE INDEX idx_pages_deleted ON pages(deleted_at);

CREATE TABLE page_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  page_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  content_json TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_snapshots_page ON page_snapshots(page_id, created_at DESC);

CREATE TABLE page_links (
  source_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  target_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  PRIMARY KEY (source_id, target_id)
);
CREATE INDEX idx_links_target ON page_links(target_id);

CREATE TABLE tags (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  color TEXT NOT NULL DEFAULT 'gray',
  UNIQUE (workspace_id, name)
);
CREATE TABLE page_tags (
  page_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  tag_id TEXT NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  PRIMARY KEY (page_id, tag_id)
);

CREATE TABLE recents (
  page_id TEXT PRIMARY KEY REFERENCES pages(id) ON DELETE CASCADE,
  visited_at INTEGER NOT NULL
);

CREATE TABLE attachments (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  file_name TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  storage_key TEXT NOT NULL,
  sha256 TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE db_properties (
  id TEXT PRIMARY KEY,
  database_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('title','text','number','date','checkbox','select','multi_select','url','relation','status','formula')),
  options_json TEXT NOT NULL DEFAULT '{}',
  sort_order REAL NOT NULL DEFAULT 0
);
CREATE INDEX idx_props_db ON db_properties(database_id, sort_order);

CREATE TABLE db_rows (
  id TEXT PRIMARY KEY,
  database_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  values_json TEXT NOT NULL DEFAULT '{}',
  sort_order REAL NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_rows_db ON db_rows(database_id, sort_order);

CREATE TABLE db_views (
  id TEXT PRIMARY KEY,
  database_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('table','board','calendar','list','gallery')),
  config_json TEXT NOT NULL DEFAULT '{}',
  sort_order REAL NOT NULL DEFAULT 0
);

CREATE TABLE tasks (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  parent_id TEXT REFERENCES tasks(id) ON DELETE CASCADE,
  project_page_id TEXT REFERENCES pages(id) ON DELETE SET NULL,
  source_page_id TEXT REFERENCES pages(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'todo' CHECK (status IN ('todo','in_progress','done','cancelled')),
  priority INTEGER NOT NULL DEFAULT 2 CHECK (priority BETWEEN 0 AND 3),
  due_at INTEGER,
  remind_at INTEGER,
  notified_at INTEGER,
  recurrence TEXT CHECK (recurrence IN ('daily','weekly','monthly','yearly')),
  completed_at INTEGER,
  sort_order REAL NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_tasks_ws ON tasks(workspace_id, status, due_at);
CREATE INDEX idx_tasks_parent ON tasks(parent_id);

CREATE TABLE notebooks (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  icon TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE sources (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  kind TEXT NOT NULL,
  origin TEXT NOT NULL DEFAULT '',
  mime TEXT NOT NULL DEFAULT '',
  size INTEGER NOT NULL DEFAULT 0,
  attachment_id TEXT REFERENCES attachments(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','processing','ready','error')),
  stage TEXT NOT NULL DEFAULT 'import',
  error TEXT,
  text_content TEXT NOT NULL DEFAULT '',
  page_count INTEGER,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  embedding_model TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_sources_ws ON sources(workspace_id, created_at DESC);

CREATE TABLE source_chunks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL,
  text TEXT NOT NULL,
  page_number INTEGER,
  char_start INTEGER NOT NULL,
  char_end INTEGER NOT NULL,
  embedding TEXT,
  UNIQUE (source_id, ordinal)
);

CREATE VIRTUAL TABLE chunks_fts USING fts5(text, content='source_chunks', content_rowid='id', ${FTS_TOKENIZER});
CREATE TRIGGER chunks_ai AFTER INSERT ON source_chunks BEGIN
  INSERT INTO chunks_fts(rowid, text) VALUES (new.id, new.text);
END;
CREATE TRIGGER chunks_ad AFTER DELETE ON source_chunks BEGIN
  INSERT INTO chunks_fts(chunks_fts, rowid, text) VALUES ('delete', old.id, old.text);
END;
CREATE TRIGGER chunks_au AFTER UPDATE OF text ON source_chunks BEGIN
  INSERT INTO chunks_fts(chunks_fts, rowid, text) VALUES ('delete', old.id, old.text);
  INSERT INTO chunks_fts(rowid, text) VALUES (new.id, new.text);
END;

CREATE TABLE notebook_sources (
  notebook_id TEXT NOT NULL REFERENCES notebooks(id) ON DELETE CASCADE,
  source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  selected INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (notebook_id, source_id)
);

CREATE TABLE chat_messages (
  id TEXT PRIMARY KEY,
  notebook_id TEXT NOT NULL REFERENCES notebooks(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('user','assistant','system')),
  content TEXT NOT NULL,
  citations_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'complete' CHECK (status IN ('complete','error','cancelled')),
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_chat_nb ON chat_messages(notebook_id, created_at);

CREATE TABLE notebook_notes (
  id TEXT PRIMARY KEY,
  notebook_id TEXT NOT NULL REFERENCES notebooks(id) ON DELETE CASCADE,
  kind TEXT NOT NULL DEFAULT 'note',
  title TEXT NOT NULL,
  content_md TEXT NOT NULL DEFAULT '',
  data_json TEXT NOT NULL DEFAULT '{}',
  citations_json TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE audio_overviews (
  id TEXT PRIMARY KEY,
  notebook_id TEXT NOT NULL REFERENCES notebooks(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  language TEXT NOT NULL,
  length TEXT NOT NULL,
  format TEXT NOT NULL,
  script_json TEXT NOT NULL,
  attachment_id TEXT REFERENCES attachments(id) ON DELETE SET NULL,
  provider TEXT NOT NULL,
  source_ids_json TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL
);

CREATE TABLE semantic_links (
  id TEXT PRIMARY KEY,
  from_kind TEXT NOT NULL,
  from_id TEXT NOT NULL,
  to_kind TEXT NOT NULL,
  to_id TEXT NOT NULL,
  score REAL NOT NULL,
  status TEXT NOT NULL DEFAULT 'suggested' CHECK (status IN ('suggested','approved','rejected')),
  created_at INTEGER NOT NULL,
  UNIQUE (from_kind, from_id, to_kind, to_id)
);

CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL
);

CREATE VIRTUAL TABLE search_index USING fts5(
  kind UNINDEXED, ref_id UNINDEXED, workspace_id UNINDEXED, parent_id UNINDEXED,
  title, body, ${FTS_TOKENIZER}
);
`,
  },
  {
    version: 2,
    name: 'task_next_occurrence_link',
    // Links a completed recurring task to the occurrence it spawned, so completing it
    // again after a reopen does not create a duplicate.
    sql: `
ALTER TABLE tasks ADD COLUMN next_task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL;
`,
  },
  {
    version: 3,
    name: 'timeline_view_type',
    // SQLite cannot change a CHECK constraint in place: rebuild db_views with 'timeline' allowed.
    sql: `
CREATE TABLE db_views_v3 (
  id TEXT PRIMARY KEY,
  database_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('table','board','calendar','timeline','list','gallery')),
  config_json TEXT NOT NULL DEFAULT '{}',
  sort_order REAL NOT NULL DEFAULT 0
);
INSERT INTO db_views_v3(id, database_id, name, type, config_json, sort_order) SELECT id, database_id, name, type, config_json, sort_order FROM db_views;
DROP TABLE db_views;
ALTER TABLE db_views_v3 RENAME TO db_views;
`,
  },
  {
    version: 4,
    name: 'rollup_property_type',
    // Same rebuild for db_properties, allowing 'rollup' (two-way relations live in options_json).
    sql: `
CREATE TABLE db_properties_v4 (
  id TEXT PRIMARY KEY,
  database_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('title','text','number','date','checkbox','select','multi_select','url','relation','status','formula','rollup')),
  options_json TEXT NOT NULL DEFAULT '{}',
  sort_order REAL NOT NULL DEFAULT 0
);
INSERT INTO db_properties_v4(id, database_id, name, type, options_json, sort_order) SELECT id, database_id, name, type, options_json, sort_order FROM db_properties;
DROP TABLE db_properties;
ALTER TABLE db_properties_v4 RENAME TO db_properties;
CREATE INDEX idx_props_db ON db_properties(database_id, sort_order);
`,
  },
  {
    version: 5,
    name: 'message_evidence_warning',
    sql: `ALTER TABLE chat_messages ADD COLUMN insufficient INTEGER NOT NULL DEFAULT 0 CHECK (insufficient IN (0,1));
${LEGACY_EVIDENCE_SQL}`,
  },
  {
    version: 6,
    name: 'agent_activity',
    sql: `
CREATE TABLE agent_activity (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  client TEXT NOT NULL CHECK (length(client) BETWEEN 1 AND 200),
  action TEXT NOT NULL CHECK (action IN ('create_page','append_to_page','clip_web_page','create_task')),
  page_id TEXT REFERENCES pages(id) ON DELETE CASCADE,
  task_id TEXT REFERENCES tasks(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_agent_activity_ws ON agent_activity(workspace_id, created_at DESC);
CREATE INDEX idx_agent_activity_page ON agent_activity(page_id);
`,
  },
  {
    version: 7,
    name: 'daily_notes',
    sql: `
CREATE TABLE daily_notes (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  page_id TEXT NOT NULL UNIQUE REFERENCES pages(id) ON DELETE CASCADE,
  PRIMARY KEY (workspace_id, day)
);
`,
  },
  {
    version: 8,
    name: 'agent_activity_page_management',
    sql: `
CREATE TABLE agent_activity_new (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  client TEXT NOT NULL CHECK (length(client) BETWEEN 1 AND 200),
  action TEXT NOT NULL CHECK (action IN ('create_page','append_to_page','clip_web_page','create_task','update_page','move_page','rename_page','trash_page','restore_page')),
  page_id TEXT REFERENCES pages(id) ON DELETE CASCADE,
  task_id TEXT REFERENCES tasks(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL
);
INSERT INTO agent_activity_new(id, workspace_id, client, action, page_id, task_id, created_at) SELECT id, workspace_id, client, action, page_id, task_id, created_at FROM agent_activity;
DROP TABLE agent_activity;
ALTER TABLE agent_activity_new RENAME TO agent_activity;
CREATE INDEX idx_agent_activity_ws ON agent_activity(workspace_id, created_at DESC);
CREATE INDEX idx_agent_activity_page ON agent_activity(page_id);
`,
  },
  {
    version: 9,
    name: 'agent_activity_merge_pages',
    sql: `
CREATE TABLE agent_activity_new (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  client TEXT NOT NULL CHECK (length(client) BETWEEN 1 AND 200),
  action TEXT NOT NULL CHECK (action IN ('create_page','append_to_page','clip_web_page','create_task','update_page','move_page','rename_page','trash_page','restore_page','merge_pages')),
  page_id TEXT REFERENCES pages(id) ON DELETE CASCADE,
  task_id TEXT REFERENCES tasks(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL
);
INSERT INTO agent_activity_new(id, workspace_id, client, action, page_id, task_id, created_at) SELECT id, workspace_id, client, action, page_id, task_id, created_at FROM agent_activity;
DROP TABLE agent_activity;
ALTER TABLE agent_activity_new RENAME TO agent_activity;
CREATE INDEX idx_agent_activity_ws ON agent_activity(workspace_id, created_at DESC);
CREATE INDEX idx_agent_activity_page ON agent_activity(page_id);
`,
  },
  {
    version: 10,
    name: 'agent_activity_open_actions',
    // The list of allowed actions used to be a CHECK constraint, so every new MCP tool needed a
    // migration that rebuilt this table (v8, v9) and made older readers refuse the database. The
    // list now lives in code (`AGENT_ACTIONS`, enforced in `AgentActivityRepo.record`).
    sql: `
CREATE TABLE agent_activity_new (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  client TEXT NOT NULL CHECK (length(client) BETWEEN 1 AND 200),
  action TEXT NOT NULL CHECK (length(action) BETWEEN 1 AND 64),
  page_id TEXT REFERENCES pages(id) ON DELETE CASCADE,
  task_id TEXT REFERENCES tasks(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL
);
INSERT INTO agent_activity_new(id, workspace_id, client, action, page_id, task_id, created_at) SELECT id, workspace_id, client, action, page_id, task_id, created_at FROM agent_activity;
DROP TABLE agent_activity;
ALTER TABLE agent_activity_new RENAME TO agent_activity;
CREATE INDEX idx_agent_activity_ws ON agent_activity(workspace_id, created_at DESC);
CREATE INDEX idx_agent_activity_page ON agent_activity(page_id);
`,
  },
  {
    version: 11,
    name: 'sync_change_log',
    // Change log for sync between PCs (src/core/sync, docs/architecture/sync-design.md). Off until
    // the user turns sync on; while off the triggers record nothing.
    sql: SYNC_TABLES_SQL + syncTriggersSql(SYNC_TABLES_V11),
  },
  {
    version: 12,
    name: 'chart_view_type',
    // Rebuild db_views to allow 'chart'. Dropping the table drops its sync triggers, so they are
    // created again for the new table (the copy itself is not recorded as a change).
    sql: `
CREATE TABLE db_views_v12 (
  id TEXT PRIMARY KEY,
  database_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('table','board','calendar','timeline','list','gallery','chart')),
  config_json TEXT NOT NULL DEFAULT '{}',
  sort_order REAL NOT NULL DEFAULT 0
);
INSERT INTO db_views_v12(id, database_id, name, type, config_json, sort_order) SELECT id, database_id, name, type, config_json, sort_order FROM db_views;
DROP TABLE db_views;
ALTER TABLE db_views_v12 RENAME TO db_views;
` + syncTriggersSql(SYNC_TABLES_V11.filter((t) => t.name === 'db_views')),
  },
  {
    version: 13,
    name: 'page_lock_and_aliases',
    // Locked pages open read-only; aliases (a JSON array of other names) are found by search,
    // @-mentions and link suggestions. Both sync, so the pages triggers are re-created.
    sql: `
ALTER TABLE pages ADD COLUMN is_locked INTEGER NOT NULL DEFAULT 0;
ALTER TABLE pages ADD COLUMN aliases TEXT NOT NULL DEFAULT '[]';
` + syncTriggersSql(SYNC_TABLES_V13.filter((t) => t.name === 'pages')),
  },
  {
    version: 14,
    name: 'database_buttons_and_automations',
    // Rebuild db_properties to allow 'button' (its label and actions live in options_json), and add
    // per-database automations ("when X changes to Y, set Z"). Dropping db_properties drops its sync
    // triggers, so they are created again together with the new table's.
    sql: `
CREATE TABLE db_properties_v14 (
  id TEXT PRIMARY KEY,
  database_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('title','text','number','date','checkbox','select','multi_select','url','relation','status','formula','rollup','button')),
  options_json TEXT NOT NULL DEFAULT '{}',
  sort_order REAL NOT NULL DEFAULT 0
);
INSERT INTO db_properties_v14(id, database_id, name, type, options_json, sort_order) SELECT id, database_id, name, type, options_json, sort_order FROM db_properties;
DROP TABLE db_properties;
ALTER TABLE db_properties_v14 RENAME TO db_properties;
CREATE INDEX idx_props_db ON db_properties(database_id, sort_order);
CREATE TABLE db_automations (
  id TEXT PRIMARY KEY,
  database_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  config_json TEXT NOT NULL DEFAULT '{}',
  enabled INTEGER NOT NULL DEFAULT 1,
  sort_order REAL NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_automations_db ON db_automations(database_id, sort_order);
` + syncTriggersSql(SYNC_TABLES_V14.filter((t) => t.name === 'db_properties' || t.name === 'db_automations')),
  },
  {
    version: 15,
    name: 'mcp_page_batches',
    // Undo history is local to the originating PC, like agent_activity. Page/tag triggers are unchanged.
    sql: `
CREATE TABLE page_batches (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  client TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  undone_at INTEGER,
  changes_json TEXT NOT NULL
);
CREATE INDEX idx_page_batches_ws ON page_batches(workspace_id, created_at DESC);
ALTER TABLE agent_activity ADD COLUMN batch_id TEXT;
CREATE INDEX idx_agent_activity_batch ON agent_activity(batch_id);
`,
  },
  {
    version: 16,
    name: 'page_web_origin',
    // Where text came from (src/core/web-origin.ts), so connected assistants are told to treat it as data.
    // Versions keep the mark too: restoring one brings its text back. Existing clips are marked after the
    // triggers are re-created, so the marks also reach PCs that received the pages without them.
    sql: `
ALTER TABLE pages ADD COLUMN web_origin TEXT;
ALTER TABLE page_snapshots ADD COLUMN web_origin TEXT;
` + syncTriggersSql(SYNC_TABLES_V16.filter((t) => t.name === 'pages')) + '\n' + LEGACY_WEB_ORIGIN_SQL,
  },
];

export const LATEST_VERSION = migrations[migrations.length - 1].version;

/** Applies pending migrations, each inside its own transaction. */
export async function migrate(db: Database, list: Migration[] = migrations): Promise<number> {
  await db.run('PRAGMA foreign_keys = ON');
  await db.run(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL)`);
  const row = await db.get<{ v: number | null }>('SELECT MAX(version) AS v FROM schema_migrations');
  const current = row?.v ?? 0;
  const latest = list.length ? list[list.length - 1].version : 0;
  if (current > latest) {
    throw new Error(
      `Database schema version ${current} is newer than this app supports (${latest}). Update the application.`,
    );
  }
  let applied = 0;
  for (const m of list) {
    if (m.version <= current) continue;
    await db.transaction(async (tx) => {
      for (const stmt of splitSql(m.sql)) await tx.run(stmt);
      await tx.run('INSERT INTO schema_migrations(version, name, applied_at) VALUES (?,?,?)', [
        m.version,
        m.name,
        Date.now(),
      ]);
    });
    applied++;
  }
  return applied;
}

/** Splits a script on top-level semicolons, keeping trigger bodies intact. */
export function splitSql(script: string): string[] {
  const out: string[] = [];
  let buf = '';
  let depth = 0;
  for (const line of script.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('--')) continue;
    buf += line + '\n';
    if (/\bBEGIN\s*$/i.test(trimmed)) depth++;
    if (/^END;$/i.test(trimmed)) {
      depth--;
      if (depth === 0) {
        out.push(buf.trim().replace(/;$/, ''));
        buf = '';
      }
      continue;
    }
    if (depth === 0 && trimmed.endsWith(';')) {
      out.push(buf.trim().replace(/;$/, ''));
      buf = '';
    }
  }
  if (buf.trim()) out.push(buf.trim());
  return out;
}

export async function integrityCheck(db: Database): Promise<{ ok: boolean; messages: string[] }> {
  const rows = await db.all<{ integrity_check: string }>('PRAGMA integrity_check');
  const fk = await db.all<Record<string, unknown>>('PRAGMA foreign_key_check');
  const messages = rows.map((r) => String(Object.values(r)[0]));
  const ok = messages.length === 1 && messages[0] === 'ok' && fk.length === 0;
  if (fk.length) messages.push(`${fk.length} foreign key violation(s)`);
  return { ok, messages };
}
