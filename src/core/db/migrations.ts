import type { Database } from './driver';

export interface Migration {
  version: number;
  name: string;
  sql: string;
}

const FTS_TOKENIZER = "tokenize = 'unicode61 remove_diacritics 2'";

export const LEGACY_EVIDENCE_SQL = `UPDATE chat_messages SET insufficient = 1
WHERE role = 'assistant' AND status = 'complete'
AND CASE WHEN json_valid(citations_json) THEN json_array_length(citations_json) = 0 ELSE 1 END;`;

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
