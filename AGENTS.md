# Agent guide (Codex, Claude Code, others)

Noesis is a local-first Windows desktop knowledge workspace (Notion + NotebookLM style):
Tauri 2 (Rust) shell, React 19 + TypeScript UI, TipTap editor, SQLite (native via Rust,
SQLite WASM in the browser preview). Read [README](README.md),
[architecture](docs/architecture/README.md) and
[implementation status](docs/implementation-status.md) before changing anything.

## Commands (run all before every push)

```bash
npm ci
npm run typecheck          # tsc -b
npm test                   # Vitest unit/integration tests
npm run eval:ai            # AI evidence evaluation harness (vitest.eval.config.ts)
npm run build:mcp          # Node MCP sidecar bundle (vite.mcp.config.ts)
npx playwright test        # E2E against the browser preview
                           # Linux sandbox without a matching browser: PW_CHROMIUM_PATH=/path/to/chrome
cd src-tauri && cargo test --locked && cargo clippy -- -D warnings   # Rust tests + clippy
npm run bench              # performance benchmarks (vitest.bench.config.ts)
```

CI (`.github/workflows/ci.yml`) runs typecheck, Vitest, Node MCP sidecar build + smoke test,
`npm run eval:ai` (mock provider), `npm audit`, `cargo audit`, and Playwright on Linux, and
Vitest, frontend build, `cargo test`, `tauri build`, and an install/launch/uninstall smoke test
on Windows. Every push to `main` publishes a signed continuous build `v0.1.N` through
`release.yml` when `TAURI_SIGNING_PRIVATE_KEY` is configured.

## Layout

| Path | What |
| --- | --- |
| `src/core/` | Types, document model, repositories (`repos/`), migrations (`db/migrations.ts`, latest v14), sync (`sync/`), backup |
| `src/app/` | App state (`state.ts`, `Prefs`), theme/services, boot, maintenance (auto backup, trash), updater |
| `src/editor/` | TipTap editor, Markdown/HTML/DOCX/PDF serialization |
| `src/export/`, `src/import/` | Full workspace export (.zip of Markdown/CSV/files + `Noesis data/`) and import |
| `src/ai/` | Providers, RAG, assistant |
| `src/features/` | UI per feature (pages, databases, tasks, notebooks, sources, settings, …) |
| `src/mcp/` + `src-tauri/src/mcp.rs` | Local MCP server and web clipper endpoint |
| `src/lib/platform.ts` | Tauri/browser abstraction, binary IPC (`packBinary`/`unpackBinary`) |
| `src-tauri/src/` | `lib.rs` commands, `db.rs`, `files.rs` (path validation, blocked extensions), `net.rs`, `recovery.rs` |
| `extensions/web-clipper/` | MV3 browser extension |
| `tests/unit`, `tests/e2e`, `tests/eval`, `tests/bench` | Vitest, Playwright, AI eval, and benchmark tests |

## Rules

- One feature per branch and per PR. Keep PRs small enough to review.
- Every feature ships with tests: unit tests for logic, a Playwright test for the user flow.
  A bug fix starts with a test that fails on the old code.
- Schema changes only through a new migration in `src/core/db/migrations.ts`, never edit an old one.
  Export/import (`exporter.ts`, `importer.ts`) and backup must keep round-tripping new data.
- Binary data between JS and Rust goes through the raw binary IPC (`packBinary`), not JSON arrays.
- Every user-chosen file path goes through `validate_user_path` in `files.rs`.
- HTML from outside (web pages, imports, AI output) goes through `sanitizeHtml` (DOMPurify).
- UI strings go into both English and Turkish in `src/i18n/`; check that a key does not exist already.
- New settings go into `Prefs` (`src/app/state.ts`) with a default and a migration in `loadSettings`.
- Never commit secrets: API keys, the updater private key, user documents.
- Do not present tests against the mock AI provider as live-provider verification.
- Write commit messages and docs in English. Update `docs/implementation-status.md` and
  `CHANGELOG.md` with each feature.

## State at handoff (2026-10-28)

Done: pages/editor, databases (views, formulas, two-way relations, rollups), tasks, notebooks
with sources and RAG, OCR, graph, search, web clipper, MCP server, DOCX/PDF/Markdown export,
full workspace export + import, automatic rotating backups (daily/weekly, keep N, Settings →
Storage), settings (General/Editor/Storage/AI/…), signed auto-updates, and one
"finish every write, then quit" path (`src/app/pendingWrites.ts`: delayed editor/title saves
register a flusher; closing the window, tray Quit and installing an update wait for them;
`Database.flushNow()` drains the statement queue).

## Plan (in priority order)

Reliability of what exists comes before new features. Each item is one PR; the acceptance
criteria define "done". Items 1–8 below are implemented (see `docs/implementation-status.md`
for verification details); item 9 has its design note awaiting owner approval; item 10 is in
progress.

### 1. Long sources: Studio must not drop the end of a document (done)

Implemented via fair character budgeting and map-reduce condensation in `src/ai/studio-context.ts`
and `src/ai/assistant.ts`, with coverage reporting in the Studio UI.

### 2. Answers without sources must say so (done)

Implemented via `chat_messages.insufficient` (schema v5), unsupported-answer warnings, uncited-sentence
marking, and the `tests/eval/` harness (`npm run eval:ai`).

### 3. Recover interrupted source processing at startup (done)

Implemented via `recoverInterruptedSources` in `src/app/recover-sources.ts` (called from `src/app/boot.ts`)
and per-repository pipeline concurrency guards.

### 4. Error recovery UI (done)

Implemented via app/view error boundaries, an independent boot recovery screen, and `src-tauri/src/recovery.rs`.

### 5. Large-data performance (done)

Implemented via `scripts/seed-large-data.mjs` (`npm run seed:large`), progressive sidebar/table rendering,
batched CSV import, and regression benchmarks (`npm run bench`).

### 6. Daily notes + calendar (done)

Implemented via `daily_notes` (schema v7), Today command/shortcut, configurable title formats/templates,
and the sidebar calendar.

### 7. Ask across all notebooks (done)

Implemented as a workspace-wide question box across pages and ready sources with citation navigation
and insufficient-evidence warnings.

### 8. Table of contents + tabs/split view (done)

Implemented with heading outline panel, `/toc` block, persistent page tabs, and split view with
pending-write flusher registration.

### 9. Database encryption at rest (design note written; awaiting owner approval)

Design note written in `docs/security/encryption-design.md` (optional native SQLCipher, off by default,
password-wrapped keys, encrypted backups, staged migration, "forgotten password = data lost" warning).
Not implemented yet; waiting for owner review before coding.

### 10. Sync between PCs (in progress)

Design note written: `docs/architecture/sync-design.md` (shared folder vs server, merge rules,
tombstones, attachments, encryption; recommends a shared folder first). The owner chose
Option A (shared cloud folder) on 2026-12-07; defaults for the other decisions are listed at
the end of that note. Implement phase 1 as described there.

Done: sync core (`src/core/sync/engine.ts`), the encrypted shared-folder transport with its settings
panel (`src/core/sync/folder.ts`, `src/app/sync.ts`), the sync code, and OneDrive for phones
(`src/core/sync/onedrive.ts`), and the sync server (`relay/`, `src/core/sync/relay.ts`,
`docs/sync-relay.md`; not deployed yet). Open: attachments by sha256, settings sync, compaction, and a real
two-PC OneDrive test.

Later: YouTube sources, local embedding model. (Mind map, canvas, column layout and text comments are shipped; see `docs/feature-comparison.md`.)

## Needs the owner, not an agent

- Live verification of OpenAI / Gemini / Claude / Ollama with real keys (the eval harness
  from item 2 makes this one command once a key is set).
- Confirming that auto-update and save-before-quit work on the owner's Windows PC: type,
  close within a second, reopen, the text must be there; same with the tray Quit and an update.
- A code-signing certificate (Windows "unknown publisher" warning).
