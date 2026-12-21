# Noesis command line tool

A small CLI on top of the [Node MCP sidecar](mcp-node-sidecar.md). Each command is one MCP tool call
made in-process, so queries, `<private>` filtering, secret masking, permission switches, the
backup-before-write rule and the activity log behave exactly as for AI assistants. No new dependency.

```bash
npm run build:mcp        # writes dist-mcp/noesis-mcp.mjs and dist-mcp/noesis-cli.mjs
node dist-mcp/noesis-cli.mjs --help
```

Needs Node.js 22.13+ and the repository's `node_modules` (like the sidecar).

| Command | What it does |
| --- | --- |
| `search <words> [--tag t] [--limit n]` | `search_notes` (default limit 10) |
| `read <page-id> [--outline] [--heading h]` | `read_page` as Markdown, heading outline or one section |
| `recent [--limit n]` | `list_recent_pages` |
| `tags` | `list_tags` with page counts |
| `daily` | Prints today's daily note if it already exists; exits 1 if not |
| `create <title> [--parent id] [--file path]` | `create_page`; body from `--file` or stdin (UTF-8) |

Global options: `--json` (raw JSON instead of text), `--db <path>` (default `NOESIS_DB`, else
`%APPDATA%\app.noesis.desktop\noesis.db`), `--help`, `--version`.

- Data goes to stdout, messages to stderr. Exit code 0 = success, 1 = error (missing database, schema
  mismatch, tool failure), 2 = wrong usage.
- Read commands open the database read-only and create no file, not even a backup. A schema that differs
  from this build is an error for every command (the CLI never migrates).
- `create` is the only writing command: backup first, secrets masked, the "create" permission switch
  honoured, activity entry with the client name "Noesis CLI". There is no command to change or delete
  existing pages.
- `daily` does not create the note: creating it needs the app's title format, language and template
  settings and goes through UI code (`ensureDailyNote`) that bypasses the sidecar's backup, masking and
  permission path. Open Noesis and press Today instead.

Tests: `tests/unit/cli.test.ts` (temporary databases; also starts `dist-mcp/noesis-cli.mjs` as a process
when it has been built).
