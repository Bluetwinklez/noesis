# Database schema

Current schema version is **11** (`LATEST_VERSION` in `src/core/db/migrations.ts`). SQLite runs with `PRAGMA foreign_keys = ON`.

## Conventions

- Most entity IDs are UUID strings (`TEXT PRIMARY KEY`); `page_snapshots.id`, `source_chunks.id`, and `sync_ops.seq` use `INTEGER PRIMARY KEY AUTOINCREMENT`. Timestamps are Unix epoch milliseconds (`INTEGER`).
- Each migration runs in its own transaction and is recorded in `schema_migrations(version, name, applied_at)`. A database whose version exceeds `LATEST_VERSION` refuses to open instead of downgrading.
- Large binaries (attachments, imported files, audio overviews) live in the attachment store on disk, not in SQLite; `attachments.storage_key` references them.
- FTS5 tables (`chunks_fts`, `search_index`) use `tokenize = 'unicode61 remove_diacritics 2'` and are rebuilt rather than copied during backup restore.
- Sync tables (`sync_*`) are per-PC operational state: they are excluded from backups (`BACKUP_TABLES` in `src/core/backup.ts`) and workspace exports, and a backup restore resets them.
- Startup runs SQLite quick-check and surfaces storage failures through independent recovery. A corrupt database stays in place until a validated restore preserves it as a recovery copy and installs the replacement. Backup reconstruction uses integrity and foreign-key checks before installation; see [error recovery](../testing/error-recovery.md).

## Migration history

| Version | Name | What changed and why |
|---|---|---|
| v1 | `initial_schema` | Created the core workspace, page, tag, attachment, database, task, notebook, source/chunk, chat, audio overview, semantic link, settings, and FTS5 tables (`chunks_fts` with sync triggers and `search_index`). |
| v2 | `task_next_occurrence_link` | Added `tasks.next_task_id` (`REFERENCES tasks(id) ON DELETE SET NULL`) so completing a recurring task links to the occurrence it spawned and reopening/re-completing does not create duplicates. |
| v3 | `timeline_view_type` | Rebuilt `db_views` to add `'timeline'` to the `type` `CHECK` constraint, since SQLite cannot alter a `CHECK` constraint in place. |
| v4 | `rollup_property_type` | Rebuilt `db_properties` (and `idx_props_db`) to add `'rollup'` to the `type` `CHECK` constraint; two-way relation configuration is stored in `options_json`. |
| v5 | `message_evidence_warning` | Added `chat_messages.insufficient` (`0`/`1`) to persist the RAG insufficient-evidence flag, and backfilled existing completed assistant messages lacking a valid non-empty `citations_json` array (`LEGACY_EVIDENCE_SQL`, also applied when restoring pre-v5 backups). |
| v6 | `agent_activity` | Added `agent_activity` (with `idx_agent_activity_ws` and `idx_agent_activity_page`) to log MCP client writes (`create_page`, `append_to_page`, `clip_web_page`, `create_task`) for the knowledge graph and activity views. |
| v7 | `daily_notes` | Added `daily_notes(workspace_id, day, page_id)` with `UNIQUE` on `page_id` so each calendar day in a workspace maps to one page even if the page is renamed. |
| v8 | `agent_activity_page_management` | Rebuilt `agent_activity` (and its indexes) to allow page-management MCP actions (`update_page`, `move_page`, `rename_page`, `trash_page`, `restore_page`) in the `action` `CHECK` constraint. |
| v9 | `agent_activity_merge_pages` | Rebuilt `agent_activity` (and its indexes) to add `'merge_pages'` to the `action` `CHECK` constraint. |
| v10 | `agent_activity_open_actions` | Rebuilt `agent_activity` (and its indexes) to replace the fixed enum `CHECK` on `action` with `CHECK (length(action) BETWEEN 1 AND 64)` so new MCP actions no longer require a table-rebuilding migration; allowed values are enforced in `AgentActivityRepo.record` (`AGENT_ACTIONS`). |
| v11 | `sync_change_log` | Added per-PC sync tables (`sync_meta`, `sync_clock`, `sync_ops`, `sync_versions`, `sync_aliases`, `sync_peers`) and insert/delete/per-column update triggers for the 16 synced tables (`SYNC_TABLES_V11`). Triggers record while `sync_meta.mode IN ('on', 'paused')` and stay idle while `'off'` or `'applying'`. |
| v12 | `chart_view_type` | Rebuilt `db_views` to add `'chart'` to the `type` `CHECK` constraint and re-created the `db_views` sync triggers dropped with the old table. |
| v13 | `page_lock_and_aliases` | Added `pages.is_locked` (0/1) and `pages.aliases` (JSON array of other names) and re-created the `pages` sync triggers for the new columns (`SYNC_TABLES_V13`). |
| v14 | `database_buttons_and_automations` | Rebuilt `db_properties` (and `idx_props_db`) to add `'button'` to the `type` `CHECK` constraint (label and actions live in `options_json.button`), added `db_automations` (one row per automation, `config_json` = trigger + actions, `enabled` 0/1), and created the sync triggers for both (`SYNC_TABLES_V14`). |
| v15 | `mcp_page_batches` | Added `page_batches` (undo history of MCP batch changes, local to the PC) and `agent_activity.batch_id`. |
| v16 | `page_web_origin` | Added `pages.web_origin` (address of the web page the text came from, `''` when unknown or several, `NULL` otherwise; synced, `SYNC_TABLES_V16`) and `page_snapshots.web_origin` (local), re-created the `pages` sync triggers and marked existing web clips (`LEGACY_WEB_ORIGIN_SQL`, also run when a backup older than v16 is restored). |

## Tables

### Schema metadata

| Table | Purpose | Key columns |
|---|---|---|
| `schema_migrations` | Tracks applied migration versions (created by `migrate()`). | `version` (PK), `name`, `applied_at` |

### Workspaces, pages and organization

| Table | Purpose | Key columns |
|---|---|---|
| `workspaces` | Top-level containers scoping all user data. | `id` (PK), `name` (1–200 chars), `icon`, `created_at`, `updated_at` |
| `pages` | Pages, notes, and databases (`kind` in `'page'`, `'database'`). Tree via `parent_id`, soft delete via `deleted_at`, TipTap JSON in `content_json`, derived plain text in `content_text`. | `id` (PK), `workspace_id`, `parent_id`, `kind`, `title`, `content_json`, `content_text`, `is_favorite`, `is_pinned`, `is_template`, `archived_at`, `deleted_at`, `sort_order`, `created_at`, `updated_at` |
| `page_snapshots` | Historical content snapshots of a page for version history and recovery. | `id` (PK autoincrement), `page_id`, `title`, `content_json`, `created_at` |
| `page_links` | Explicit internal links and mentions between pages (backlinks, graph edges). Derived from page content on save. | `source_id`, `target_id` (composite PK) |
| `tags` | Workspace-scoped tags with unique names per workspace. | `id` (PK), `workspace_id`, `name`, `color` (`UNIQUE(workspace_id, name)`) |
| `page_tags` | Page ↔ tag join table. | `page_id`, `tag_id` (composite PK) |
| `recents` | Recently visited pages (per-PC). | `page_id` (PK), `visited_at` |
| `attachments` | Metadata for binary files stored outside SQLite. | `id` (PK), `workspace_id`, `file_name`, `mime`, `size`, `storage_key`, `sha256`, `created_at` |
| `daily_notes` | Maps each `(workspace_id, day)` calendar date to its daily-note page. | `workspace_id`, `day` (composite PK), `page_id` (`UNIQUE`, FK → `pages`) |

### Databases

| Table | Purpose | Key columns |
|---|---|---|
| `db_properties` | Database column definitions (`title`, `text`, `number`, `date`, `checkbox`, `select`, `multi_select`, `url`, `relation`, `status`, `formula`, `rollup`, `button`). | `id` (PK), `database_id`, `name`, `type`, `options_json`, `sort_order` |
| `db_rows` | Database records; cell values are stored as JSON keyed by property id in `values_json`. | `id` (PK), `database_id`, `values_json`, `sort_order`, `created_at`, `updated_at` |
| `db_views` | Saved database views (`table`, `board`, `calendar`, `timeline`, `list`, `gallery`, `chart`). | `id` (PK), `database_id`, `name`, `type`, `config_json`, `sort_order` |
| `db_automations` | Database automations: "when a property changes (to a value), then set properties". Run by `DatabaseRepo.updateCell`/`runButton`; their own changes never trigger automations again. | `id` (PK), `database_id`, `config_json`, `enabled`, `sort_order`, `created_at` |

### Tasks

| Table | Purpose | Key columns |
|---|---|---|
| `tasks` | Workspace tasks with subtasks (`parent_id`), priority 0–3, status (`todo`, `in_progress`, `done`, `cancelled`), due/remind/notification timestamps, recurrence (`daily`, `weekly`, `monthly`, `yearly`), project/source page links, and spawned next occurrence (`next_task_id`). | `id` (PK), `workspace_id`, `parent_id`, `project_page_id`, `source_page_id`, `title`, `status`, `priority`, `due_at`, `remind_at`, `notified_at`, `recurrence`, `completed_at`, `next_task_id`, `sort_order`, `created_at`, `updated_at` |

### Notebooks, sources and AI

| Table | Purpose | Key columns |
|---|---|---|
| `notebooks` | AI research notebooks. | `id` (PK), `workspace_id`, `title`, `description`, `icon`, `created_at`, `updated_at` |
| `sources` | Imported documents/URLs/notes with extraction text and per-PC ingestion state (`status`: `pending`/`processing`/`ready`/`error`, `stage`, `error`, `embedding_model`). | `id` (PK), `workspace_id`, `title`, `kind`, `origin`, `mime`, `size`, `attachment_id`, `status`, `stage`, `error`, `text_content`, `page_count`, `metadata_json`, `embedding_model`, `created_at`, `updated_at` |
| `source_chunks` | Chunked source text with provenance (`page_number`, `char_start`, `char_end`) and optional vector `embedding`. | `id` (PK autoincrement), `source_id`, `ordinal` (`UNIQUE(source_id, ordinal)`), `text`, `page_number`, `char_start`, `char_end`, `embedding` |
| `chunks_fts` | External-content FTS5 index over `source_chunks.text`, kept in sync by `chunks_ai`, `chunks_ad`, and `chunks_au` triggers. | `text` (indexed), `rowid` → `source_chunks.id` |
| `notebook_sources` | Notebook ↔ source join table with inclusion toggle (`selected`). | `notebook_id`, `source_id` (composite PK), `selected` |
| `chat_messages` | Notebook chat history (`role`: `user`/`assistant`/`system`), citations JSON, completion status, and `insufficient` evidence flag (`0`/`1`). | `id` (PK), `notebook_id`, `role`, `content`, `citations_json`, `status`, `insufficient`, `created_at` |
| `notebook_notes` | Saved Studio outputs and user notes inside a notebook. | `id` (PK), `notebook_id`, `kind`, `title`, `content_md`, `data_json`, `citations_json`, `created_at`, `updated_at` |
| `audio_overviews` | Generated audio overviews: script JSON, format/language/length metadata, provider, source IDs JSON, and `attachment_id` referencing the audio file in `attachments`. | `id` (PK), `notebook_id`, `title`, `language`, `length`, `format`, `script_json`, `attachment_id`, `provider`, `source_ids_json`, `created_at` |
| `semantic_links` | AI-suggested relationships between entities; only `approved` links become graph edges (`status`: `suggested`/`approved`/`rejected`). | `id` (PK), `from_kind`, `from_id`, `to_kind`, `to_id`, `score`, `status`, `created_at` |

### Search, settings and MCP activity

| Table | Purpose | Key columns |
|---|---|---|
| `settings` | Non-secret key/value application preferences stored as JSON. | `key` (PK), `value_json` |
| `search_index` | Unified FTS5 index over pages, database rows, tasks, notebooks, notebook notes, and sources for global search. | `kind`, `ref_id`, `workspace_id`, `parent_id` (all `UNINDEXED`), `title`, `body` |
| `agent_activity` | Log of writes performed by external AI clients via MCP, shown in the knowledge graph and activity panel. | `id` (PK), `workspace_id`, `client` (1–200 chars), `action` (1–64 chars), `page_id`, `task_id`, `created_at` |

### Sync change log (v11, per-PC)

| Table | Purpose | Key columns |
|---|---|---|
| `sync_meta` | Key/value sync state for this PC (`mode`: `off`/`on`/`paused`/`applying`, `device`, `device_name`, `exported`, `inflight`, plus runtime `inflight_seen` and `snapshot`). | `key` (PK), `value` |
| `sync_clock` | Single-row hybrid logical clock (`id = 1`) that never goes backwards and advances on local writes and remote merges. | `id` (PK, `CHECK (id = 1)`), `hlc` |
| `sync_ops` | Outbound change log of local inserts (`col = '*'`), deletes (`col = '-'`), per-column updates (`col = '<column>'`), and JSON-map entry updates (`col = 'values_json/<property_id>'`). | `seq` (PK autoincrement), `hlc`, `tbl`, `row_key`, `col`, `value`, `prev` |
| `sync_versions` | Last-known `(hlc, device)` version per synced field/row for LWW merge and conflict detection. | `tbl`, `row_key`, `col` (composite PK), `hlc`, `device` |
| `sync_aliases` | Maps merged remote IDs (e.g. deduplicated tags) to their local canonical IDs. | `tbl`, `remote_id` (composite PK), `local_id` |
| `sync_peers` | Highest applied sequence number and metadata for each peer device. | `device` (PK), `seq`, `name`, `applied_at` |

#### Sync triggers and scope (`SYNC_TABLES_V11`)

Migration v11 installs `sync_<table>_ins`, `sync_<table>_del`, and per-column `sync_<table>_upd_<col>` triggers on 16 synced tables: `workspaces`, `pages`, `tags`, `page_tags`, `attachments`, `db_properties`, `db_rows`, `db_views`, `tasks`, `notebooks`, `sources`, `notebook_sources`, `chat_messages`, `notebook_notes`, `audio_overviews`, and `daily_notes`.

- Columns kept local (not synced by triggers): `pages.content_text` (rebuilt from `content_json`), `tasks.notified_at`, and `sources.{status, stage, error, embedding_model}` (rebuilt per PC).
- Map column: `db_rows.values_json` logs one op per changed JSON key (`values_json/<key>`) so concurrent edits to different cells in the same row merge cleanly.
- Tables not synced: `schema_migrations`, `page_snapshots`, `page_links`, `recents`, `source_chunks`, `chunks_fts`, `semantic_links`, `settings`, `search_index`, `agent_activity`, and the six `sync_*` tables.

## Current DDL (v14)

The statements below reflect the effective schema after applying migrations v1 through v14 in `src/core/db/migrations.ts` (excluding the generated `sync_*` triggers, which are produced by `syncTriggersSql(SYNC_TABLES_V11)`).

```sql
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  applied_at INTEGER NOT NULL
);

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
  -- v13 (added with ALTER TABLE, so they follow the other columns in the real table)
  is_locked INTEGER NOT NULL DEFAULT 0,
  aliases TEXT NOT NULL DEFAULT '[]',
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
  type TEXT NOT NULL CHECK (type IN ('title','text','number','date','checkbox','select','multi_select','url','relation','status','formula','rollup','button')),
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
  type TEXT NOT NULL CHECK (type IN ('table','board','calendar','timeline','list','gallery','chart')),
  config_json TEXT NOT NULL DEFAULT '{}',
  sort_order REAL NOT NULL DEFAULT 0
);

CREATE TABLE db_automations (
  id TEXT PRIMARY KEY,
  database_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  config_json TEXT NOT NULL DEFAULT '{}',
  enabled INTEGER NOT NULL DEFAULT 1,
  sort_order REAL NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_automations_db ON db_automations(database_id, sort_order);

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
  updated_at INTEGER NOT NULL,
  next_task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL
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

CREATE VIRTUAL TABLE chunks_fts USING fts5(text, content='source_chunks', content_rowid='id', tokenize = 'unicode61 remove_diacritics 2');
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
  created_at INTEGER NOT NULL,
  insufficient INTEGER NOT NULL DEFAULT 0 CHECK (insufficient IN (0,1))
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
  title, body, tokenize = 'unicode61 remove_diacritics 2'
);

CREATE TABLE agent_activity (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  client TEXT NOT NULL CHECK (length(client) BETWEEN 1 AND 200),
  action TEXT NOT NULL CHECK (length(action) BETWEEN 1 AND 64),
  page_id TEXT REFERENCES pages(id) ON DELETE CASCADE,
  task_id TEXT REFERENCES tasks(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_agent_activity_ws ON agent_activity(workspace_id, created_at DESC);
CREATE INDEX idx_agent_activity_page ON agent_activity(page_id);

CREATE TABLE daily_notes (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  page_id TEXT NOT NULL UNIQUE REFERENCES pages(id) ON DELETE CASCADE,
  PRIMARY KEY (workspace_id, day)
);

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

CREATE TABLE sync_peers (
  device TEXT PRIMARY KEY,
  seq INTEGER NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  applied_at INTEGER NOT NULL
);
```
