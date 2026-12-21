# Node MCP sidecar

The Noesis MCP server (`src/mcp/server.ts`) is plain TypeScript; only its transport (stdio bridge and
local HTTP endpoint) lives in Rust. The Node sidecar runs the **same tool code** in Node on top of
`node:sqlite`, so AI agents can use Noesis without the desktop shell.

Use it when `noesis.exe` cannot start, for example when Windows Smart App Control blocks the
unsigned installer (see `release.yml`: installers are updater-signed, not Authenticode-signed).
Node itself is signed and `node:sqlite` is built in, so no new executable or native module is needed.

## Build and run

```bash
npm ci
npm run build:mcp                       # writes dist-mcp/noesis-mcp.mjs
node dist-mcp/noesis-mcp.mjs            # stdio MCP server on the desktop app's database
node dist-mcp/noesis-mcp.mjs --db <path> --readonly --backup-dir <dir> --proposals-dir <dir>
```

Requires Node.js 22.13 or newer and the repository's `node_modules` (jsdom cannot be bundled
because it reads its own data files; `dist-mcp` must stay inside the repository). The default database
is `%APPDATA%\app.noesis.desktop\noesis.db`; `NOESIS_DB` overrides it.

Register it with an agent, for example:

```bash
claude mcp add noesis --scope user -- node C:\path\to\noesis\dist-mcp\noesis-mcp.mjs
codex mcp add noesis -- node C:\path\to\noesis\dist-mcp\noesis-mcp.mjs
```

## Safety rules

The sidecar opens the user's real database, so it is conservative:

- **Schema must match exactly.** If the database schema version differs from this build it starts
  read-only. It never migrates a database; only the desktop app does that. After the desktop app
  updates and migrates the database, rebuild the sidecar from the matching release tag
  (`git pull && npm ci && npm run build:mcp`) and restart the agents. Since schema v10 a new MCP tool
  no longer needs a migration, so this happens only on real schema changes.
- **Backup before writing.** In read-write mode a consistent copy is made with `VACUUM INTO`, checked
  with `PRAGMA integrity_check`, and kept in `<db folder>/backups` (the five newest
  `noesis-mcp-before-*.db` files; the app's own backups are never touched). If the backup fails the
  server falls back to read-only.
- **Same approval rules as the app.** Reading, searching and creating new pages/tasks are allowed.
  Changing, moving, renaming, merging or trashing an existing page follows the approval level
  (`prefs.mcpApproval`: `all`, `risky` or `none`; databases that only have the older
  `prefs.mcpAutoApprove` count `true` as `none`, anything else as `all`). A request that needs approval is
  declined and saved to `--proposals-dir`. Rename, move and tag changes are low risk; append, update, merge and trash are
  high risk (`src/mcp/approval.ts`). The create/modify/trash switches in Settings -> AI connections
  (`prefs.mcpPermissions`) apply here too.
- **Write tools are derived from the server.** Every tool whose group is not `read` counts as a write
  (`toolGroup` in `src/mcp/server.ts`), so tools added later are blocked in read-only mode and backed
  up before the first write without a second list to maintain.
- **Secrets are masked** (`src/mcp/node/mask.ts`) in everything agents write, as a safety net.
- **Logs go to stderr only**, so the stdio protocol stream stays clean. Tokens (`mcp-token`) are
  never read.
- The sidecar and the desktop app should not write at the same time. SQLite WAL and a busy timeout
  prevent corruption, but the app caches state in memory.

## Tag tools (shared with the desktop server)

| Tool | Group | Behavior |
| --- | --- | --- |
| `list_tags` | read | Workspace tags as `{ id, name, color, page_count }`; `limit` (1–500, default 200), `offset`, `total`, `has_more`; counts exclude trashed and foreign-workspace pages. |
| `suggest_tags` | read | `page_id`, `limit` (1–50, default 5); existing tags ranked by `PageRepo.suggestTags`, using only public target/reference text. |
| `set_page_tags` | modify | `page_id`, optional `add`/`remove` name arrays (at most 50 each, 1–60 characters per name); previews added, removed and newly created tags. |

Names are trimmed, accept a leading `#`, and match existing tags using NFC normalization and Turkish
case folding. Overlapping additions/removals, control characters and private markers are rejected.
Tags containing private markers are omitted from tag reads and suggestions. Missing tags are created
with the default gray color. Changes and activity are committed atomically; approval is skipped for
no-ops. Permissions, page scope and the planned changes are checked again after approval; a changed
plan requires a fresh request. The existing sidecar approval/proposal, backup and read-only policies
apply without transport changes. `read_page` includes `tags` (names) in all reading modes, and
`list_pages`/`search_notes` accept a `tag` name filter (page results only for search).

## Agent names

`initialize.clientInfo.name` is mapped to the names already used by the activity log: `Claude Code`,
`Codex`, `Cline`, `agy`, `Herdr chat`; anything else is kept as sent.

## Tests

- `tests/unit/mcp-node.test.ts` (plain Node environment, as in production): backup before write,
  client names, masking, read-only mode, schema older/newer, approval and proposals, non-Noesis files.
- `scripts/mcp-node-smoke.mjs`: starts the built bundle as a real process and talks MCP over stdio.
  `node scripts/mcp-node-smoke.mjs --fresh` creates a temporary database at the current schema (this is
  what CI runs); `--db <copy>` runs against a **copy** of a real database.

See also [cli.md](cli.md): a command line tool built from the same sidecar (`dist-mcp/noesis-cli.mjs`).

## Limits

- Not a replacement for the desktop app: no UI, no tray, no web clipper endpoint.
- `clip_web_page` fetches in-process; there is no extra SSRF filter beyond the existing tool code.
- The app's per-action safety snapshot hook is not wired here; the sidecar instead takes one verified
  full backup before the first write of each session.
- If database encryption (see `security/encryption-design.md`) is implemented, `node:sqlite` cannot open
  an encrypted file; the sidecar will need an explicit decision for that mode.
