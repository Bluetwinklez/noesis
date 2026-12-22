# Implementation status

Last updated: 2026-12-11 · Version 0.1.x (continuous builds) · Machine-readable block at the end.

Status values: `done` (implemented and covered by an automated test or recorded evidence) · `in-progress` · `partial` · `not-started` · `blocked`.

## Sync server (unreleased, 2026-12-22)

Status: `in-progress`; not deployed and not tried on real devices. Design, limits and owner setup: [sync-relay.md](sync-relay.md).

- `relay/`: Cloudflare Worker with a SQLite-backed Durable Object per chain. Sign-in secret from the sync code (HKDF, own label), chain id = its SHA-256, strict paths, batches and `workspace.json` written once, chunked blobs, limits, expiry after 365 unused days, chain deletion, switch for new chains. Deployed by hand with `.github/workflows/sync-relay.yml`.
- `src/core/sync/relay.ts`, `src/app/relay.ts`: third transport beside the folder and OneDrive. Settings → Sync offers **Start sync** and **Join with QR or words** first, then **Other ways to sync**.
- `src/core/sync/folder.ts`: a batch refused as already written is compared by content; a key label other than Noesis's own in `workspace.json` is refused; optional `readMany` and `batchChars`, which the folder and OneDrive do not use.
- Tests: `tests/unit/relay-server.test.ts`, `relay-client.test.ts`, `relay-app.test.ts`, e2e `sync-relay.spec.ts` (a PC and a phone-sized browser). Attachments still do not sync, and there is no compaction.

## iOS and Android, first step (unreleased, 2026-12-11)

Status: `in-progress`. Phone layout (`MobileShell`: notes and databases, full-text search, favorites, tasks, databases, trash, a sync status chip and offline-aware sync), mobile Tauri config, desktop-only code compiled out, and a CI workflow that builds an unsigned iOS IPA and an Android debug APK. Covered by `tests/e2e/mobile.spec.ts` (iPhone-sized touch screen). Not verified locally: the workflow and `tsc`/Playwright ran only in CI, and the apps have not been run on a real phone. Phone sync through OneDrive (Microsoft Graph, device code sign-in, sync code typed or scanned from a QR code on a PC) and Android secret storage in the Android Keystore are in; they need the owner's Microsoft app registration and have not run on a real phone. A TestFlight workflow (cloud signing, `testflight.yml`) is written but has not run with a real key; Google Play signing is open. See [mobile.md](mobile.md).

## Repository hardening (2026-11-03)

Security scanning, immutable action references and an English audit were added. The calendar regression uses a fixed date and scoped navigation. Local typecheck, 138 unit tests, all 30 browser E2E scenarios, four mock AI evaluation cases, two benchmarks and production build passed. Native Rust checks could not complete because this Linux environment lacks GLib/GTK development metadata; no new Windows-native result is claimed. See [the audit](../SECURITY_AUDIT.md) for browser-run evidence and remaining limits.

## Verification runs (this revision)

### Web origin of page text (unreleased, 2026-12-21)

- Schema v16 (`page_web_origin`): `pages.web_origin` (synced, `SYNC_TABLES_V16`) and `page_snapshots.web_origin` (local). `clip_web_page` sets it; merges, copies, templates, conflict copies and restored versions carry it (`src/core/web-origin.ts`). Existing clips are marked by `LEGACY_WEB_ORIGIN_SQL`, also when an older backup is restored.
- `read_page`, `search_notes` and `list_recent_pages` add `origin: "web"` and one `notice` per response. In-app AI features already fence page text; unchanged.
- The page shows "From the web" with the source link; only the user can remove it. What stays unmarked is listed in `docs/security/privacy-security.md`.
- `confirmDialog` no longer shows the button label of the previous confirmation.
- Tests: `tests/unit/web-origin.test.ts`, e2e `a page from the web shows its source, and only the user removes the label`. Local run (Windows): typecheck passed, 699 unit tests in 93 files passed, and the new and MCP-related e2e scenarios passed in Chrome. The full e2e suite and the native app were not run.

### Note maintenance report (unreleased, 2026-12-22)

- `src/core/note-maintenance.ts` builds one read-only report of broken links, orphan pages, duplicate pages, untagged pages and stale pages (definitions and exclusions in [note-maintenance.md](note-maintenance.md)); it is shown in the **Note maintenance** view (sidebar, command palette) and returned by the MCP tool `get_maintenance_report`. Tagging untagged pages reuses the batch-with-undo path as the person's own action without an AI activity entry (`addTagToPages`, `apply(..., { activity: false })`). Verified with unit tests, a Playwright scenario and a 5,000-page timing (about 200 ms); not verified on the desktop shell.

### MCP page batches and user undo (unreleased, 2026-12-21)

`batch_update_pages` shares title, move and tag validation with the individual MCP tools.
It validates the combined final tree (including parent/child swaps), drops no-ops, supports
read-only dry-run plans and applies all page/tag/activity/history changes in one write transaction.
One low-risk approval previews every item; affected pages, tag membership and relevant tag
identity/name/color are checked again after approval. Pending editor/title saves are flushed,
and the single notification refreshes metadata without replacing open editor documents.

Schema v15 adds `page_batches` (per-page before/after metadata and full tag identities stored
in JSON) and `agent_activity.batch_id`. The newest 50 batches are retained on this PC. History
is deliberately local like agent activity, so another PC cannot undo changes using incomplete
local history. Backups include it and restore older backups without requiring the new table;
portable workspace exports omit undo history. Page/tag edits and undo use existing sync triggers.
The Activity panel groups before pagination and offers confirmed user-only undo, comparing each
field against its recorded after value, skipping later edits, unavailable parents and cycles,
and reporting restored pages and skipped fields. A second undo is refused. Node sidecar batches
use the same records and can be undone after reopening through the app repositories.

Coverage: `tests/unit/mcp-batch.test.ts`, `tests/unit/mcp-node.test.ts` and the batch approval,
open-editor preservation and grouped undo scenario in `tests/e2e/app.spec.ts`. No Rust changes.

Local verification (Windows): `npm run typecheck` and `npm run build:mcp` passed. The initial
full Vitest runs exhausted worker memory. Using `--maxWorkers=2 --pool=threads --no-file-parallelism`,
the suite passed 681 tests in 92 files with the existing 301 MiB archive-allocation test excluded;
that test passed separately (1 passed, 8 filtered out), covering all 682 tests across the two runs.
The final batch/tag/Node sidecar rerun passed all 82 tests in 3 files. The new Playwright scenario
passed in Chrome with one worker, using an isolated worktree preview on port 1485 and constrained
build threads after earlier preview attempts failed for lack of memory. The full E2E suite and
native desktop behavior were not verified in this task.
### Agent skill for Noesis MCP (unreleased, 2026-12-21)

Added documentation-only agent skill for Claude Code and Codex (`extensions/agent-skill/noesis/SKILL.md`, `extensions/agent-skill/README.md`), plus one-line mentions in `README.md` and `CHANGELOG.md`. Covers tool selection, layered `read_page` usage, duplicate and tag workflows, approval levels (`all` / `risky` / `none`), refusal handling, untrusted-data and `<private>` rules, and offline fallback based on `src/mcp/server.ts`, `src/mcp/approval.ts`, and `docs/mcp-node-sidecar.md`. No app code or tests changed; no commands or checks were run (no shell in this session).

### MCP tag tools (unreleased, 2026-12-21)

Added `list_tags`, `suggest_tags` and `set_page_tags` to the shared server (25 tools total).
Tag edits use one transaction for links, new tags, page timestamp and activity, with a localized
approval preview and permission/page/plan checks after approval. Matching uses NFC and Turkish casing;
no-ops skip approval. Suggestions redact whole target/reference documents before ranking, and tag
names with private markers are rejected or omitted. All `read_page` modes include tag names;
`list_pages` and `search_notes` support a tag-name filter. Node sidecar policies apply unchanged.
Coverage: `tests/unit/mcp-tags.test.ts`, `tests/unit/mcp-node.test.ts`, and the MCP tag approval,
open-page refresh and activity scenario in `tests/e2e/app.spec.ts`.

Local verification (Windows, Node 26.15.0): `npm run typecheck` passed;
`npm test -- --maxWorkers=1` passed all 637 tests in 90 files; `npm run build:mcp` passed;
`node scripts/mcp-node-smoke.mjs --fresh` passed 10/10 checks on a synthetic database.
The tag Playwright scenario passed (1/1, 11.2 seconds) using a temporary config with the same
browser settings and an independently started preview, without the unused AI mock server.
Default and two-worker Vitest runs encountered worker crashes; the serial run completed cleanly.
The standard Playwright setup encountered a Node memory error and later a server teardown/port
conflict; the isolated scenario exited cleanly. The full browser suite and native desktop transport
were not run. No Rust, dependency or schema changes.
### External database write detection (unreleased)

- Desktop only: `src/app/externalWrites.ts` (started in `src/app/boot.ts`) reads `PRAGMA data_version` through the app's one SQLite connection every 3 seconds while the window is visible, and at once on focus. SQLite changes that number only for commits of another connection, so the app's own writes, its MCP host included, are ignored. The guard in `src-tauri/src/db.rs` already allows the pragma; no Rust change.
- A change calls `bump()`. `PageView` compares the stored body with the one it last loaded or saved on every refresh: a different body replaces the editor's only when nothing is unsaved. Otherwise the autosave passes the body it expects to `PageRepo.saveContent`, which keeps an unexpected one in `page_snapshots` in the same transaction.
- Body saves of a page run one at a time, and a page opened again waits for them. History keeps 20 entries per page; each preserved version takes one place.
- Not covered: a title changed on both sides (the typed one wins), and a note that is not open in the app, where the other process follows the usual one snapshot per five minutes.

### Database buttons and automations (unreleased)

- Schema v14 (`database_buttons_and_automations`): `db_properties.type` allows `'button'` (label and actions in `options_json.button`); new table `db_automations` (`config_json` = trigger + actions, `enabled`). Both sync (`SYNC_TABLES_V14`; `db_properties` triggers re-created after the rebuild, `db_automations` triggers new) and are in backups (`BACKUP_TABLES`, since v14). Buttons are left out of CSV export (they hold no data).
- **Button** property (Add property → Button, or the column menu → **Button…**): a label and a list of steps run in order on the clicked row: set a property to a value (select/status option, checkbox, text, number, date), set a date to today, open the URL in a URL property. `DatabaseRepo.runButton` returns the URLs; the UI opens them with `openExternal`.
- **Automations…** in the view options menu: "When <property> changes / changes to <value>, then <set … / set date to today>", each can be turned off. They run inside `DatabaseRepo.updateCell` (every UI edit, board drag, calendar move, and button click goes through it; also any MCP write that uses the repository) in the same transaction. Loop guard (`src/core/automations.ts`): only the edit that was made is checked against triggers; what automations change is written but never checked again, so each automation fires at most once per edit and none can start another. Remote changes applied by sync do not run automations (the PC where the edit was made already did).
- Tests: `tests/unit/db-automations.test.ts` (value coercion, ordered steps and URLs, trigger matching, loop guard, button + automation in the repository, enable/disable, backup restore, sync of buttons and automations to a second PC), e2e `a database button sets a status, and an automation stamps the date`.

### Page lock and aliases (unreleased)

- Schema v13 (`page_lock_and_aliases`): `pages.is_locked` and `pages.aliases` (JSON array), both synced (`SYNC_TABLES_V13`, pages triggers re-created).
- Page menu → **Lock page** / **Unlock**: a locked page opens read-only (title and body), shows a notice with an Unlock button, and `PageRepo.saveContent` refuses changes (also for MCP writes) until it is unlocked. Pending autosaves are flushed before locking.
- Page menu → **Aliases…**: other names for the page (`src/core/aliases.ts`). They are part of the page's search-index title, `@` and `[[` suggestions match them, and link suggestions find unlinked mentions of any alias (one suggestion per page).
- Tests: `tests/unit/page-lock-aliases.test.ts` (helpers, lock refusal, search and link suggestions by alias, sync to a second PC), e2e `a locked page opens read-only, and aliases find the page from @ mentions`.
### Comments (unreleased)

- Select text → **Comment** in the formatting bubble. `src/editor/comments.tsx`: a `comment` mark with id, note, resolved flag and time, stored in the page (so it syncs and is backed up). Commented text is highlighted, the note shows on hover, and a **Comments** list under the page jumps to the text, edits, resolves/reopens and deletes (deleting keeps the text).
- The note text is searchable. Word export writes open comments as native Word comments around the commented text (one range per comment, also across paragraphs; resolved comments are left out, `wordComments` in `src/editor/docx.ts`, tests in `tests/unit/docx-comments.test.ts`). Markdown, HTML and PDF exports keep the text without the comments.
- Tests: `tests/unit/comments.test.ts`, e2e `comments attach to selected text, are listed under the page, resolve and survive a restart`.
### Custom keyboard shortcuts (unreleased)

- `src/core/hotkeys.ts`: app-wide actions (palette, new page, today, search, sidebar, settings, theme, back, forward, plus graph, tasks and notes without a default) with default combos, layout-independent letter/digit matching, normalisation, conflict detection and `Prefs.hotkeys` overrides (`''` turns a shortcut off).
- Settings → Keyboard shortcuts records new keys (Ctrl or Alt required, or an F-key), turns shortcuts off, resets them and flags clashes. Quick capture (also system-wide) and editor shortcuts stay fixed and are listed below.
- Tests: `tests/unit/hotkeys.test.ts`, e2e `keyboard shortcuts can be changed, turned off and reset in Settings`.

### Local graph (unreleased)

- Each page has a collapsible **Local graph** under its backlinks (`src/features/graph/LocalGraph.tsx`): the page in the middle, pages it links to or is linked from on a ring around it, optionally a second ring two steps away, parent/sub-page lines dashed and optional. Click a page to open it. Data is loaded only when opened.
- `src/core/local-graph.ts` (`buildLocalGraph`): breadth-first neighbourhood with a 40-page limit (best-connected first) and a deterministic ring layout.
- Tests: `tests/unit/local-graph.test.ts`, e2e `the local graph shows linked pages around the current page and opens them`.
### Database entry form (unreleased)

- **Form** button next to **New** in every database view opens `src/features/databases/RowForm.tsx`: one labelled field per editable property (title first; formulas, rollups and relations are left out), validation of the title, numbers, dates and web addresses (`src/core/row-form.ts`), and "Add another after this one" for quick data entry.
- Tests: `tests/unit/row-form.test.ts`, e2e `a database form adds rows, checks required fields and can add several in a row`.
### Block references (unreleased)

- Block menu (drag handle) → **Copy link to block** / **Copy block embed**. The block gets a stable id only when first referenced (`src/editor/block-id.ts`: global `blockId` attribute, not copied on split, duplicates cleared when a block is copied).
- Links use `noesis://page/<id>#<blockId>` (`parsePageHref`, `pageHref` in `src/core/doc.ts`); opening one scrolls to the block and highlights it briefly (decoration, so editing is not affected). Page embeds take an optional `block` and then show only that block, live; a removed block shows a notice.
- Block links and embeds count as links to the page, follow page merges with the block kept, and export to Markdown as `![[Title#^id]](noesis://page/<id>#<id>)`; Export all resolves them to the page's file.
- Tests: `tests/unit/block-refs.test.ts`, e2e `a block can be embedded in another page and its link scrolls to it`.
### Columns (unreleased)

- `src/editor/columns.ts`: `columns` block with 2–4 `column` blocks (slash commands **2/3/4 columns**, **Add column**, **Remove column**; removing one of two columns keeps both columns' blocks in order). Columns stack on narrow windows and when printing.
- Exports: PDF uses real side-by-side columns; Word, Markdown and search read the columns in order.
- Tests: `tests/unit/columns.test.ts`, e2e `columns put blocks side by side and survive a restart`.

### Present a page as slides (unreleased)

- Page menu → **Present as slides** opens a full-window slide show (`src/features/pages/Presentation.tsx`). `src/core/slides.ts` (`splitSlides`) splits on `---` when the page has any, otherwise at each level 1 or 2 heading. Slides render with the read-only editor, so images, math, embeds and other blocks look as on the page.
- Arrow keys, Page Up/Down, Space, Home/End, clicks on either half of the screen, full screen, Esc to end.
- Tests: `tests/unit/slides.test.ts`, e2e `a page is presented as slides split by headings, with keyboard navigation`.

### Canvas (unreleased)

- `canvas` block (slash command **Canvas**): a board of note cards and page cards joined by arrows, stored in the page document (so backups, sync and history need no schema change). Pan by dragging, `Ctrl`+wheel or buttons to zoom, Show everything, double-click to add a note, drag a card's handle onto another card to connect, colours, multi-select with Shift, Delete to remove, resizable cards and board height.
- `src/core/canvas.ts`: model helpers, data cleaning, arrow geometry, fit-to-view, plain text, and JSON Canvas (`.canvas`) import/export for other apps. Page cards count as links (backlinks, graph), follow page merges, and the board's text is searchable; Markdown/PDF/Word exports list the cards and arrows.
- Tests: `tests/unit/canvas.test.ts`, e2e `a canvas holds note and page cards joined by arrows and survives a restart`.

### Footnotes (unreleased)

- `src/editor/footnote.tsx`: inline `footnote` node holding its text (slash command **Footnote** or `Ctrl+Alt+F`), numbered in document order, edited in a popover; the notes are listed under the page (`FootnoteList`).
- Exports: Markdown `[^n]` references with definitions at the end, standalone HTML/print with numbered links and a note list (`withFootnotes`), PDF superscripts with a note list, and native Word footnotes. Footnote text is searchable.
- Tests: `tests/unit/footnote.test.ts`, e2e `footnotes are numbered, listed under the page and survive a restart`.
### Template variables (unreleased)

- `src/core/template-vars.ts` (`fillTemplate`, `fillTemplateText`, `formatDate`, `isoWeek`, `titleFromTemplate`): `{{date}}`, `{{date:FORMAT}}` (YYYY, MM, DD, MMMM, dddd, ww…), `{{time}}`, `{{weekday}}`, `{{title}}`, `{{year}}`, `{{month}}`, `{{day}}`, `{{week}}`; English and Turkish names; unknown names stay as written.
- Applied when creating a page from a template (Notes page) and to daily-note templates, using the note's own day. Template pages show the list of variables under their title.
- Tests: `tests/unit/template-vars.test.ts`.
### Database chart view (unreleased)

- Schema v12 (`chart_view_type`) allows `chart` views and re-creates the `db_views` sync triggers. `src/core/chart.ts` (`chartSeries`, `niceScale`, `donutSlice`) groups filtered rows by a select/status/multi-select/checkbox/date (day, month, year)/text/formula property and counts them or sums/averages/takes min/max of a number, formula or rollup property.
- `src/features/databases/ChartView.tsx`: bar, horizontal bar, line and donut charts as SVG with a settings popover (type, group by, date bucket, value, order, hide "No value"); settings live in the view's `config.chart`.
- Tests: `tests/unit/chart.test.ts` (series, geometry, migration triggers and syncing a chart view to a second PC), e2e `database chart view groups rows, switches to a donut and persists`.
### Text diagrams (unreleased)

- `src/editor/diagram.tsx`: `diagram` block (slash command **Diagram**) holding Mermaid text, rendered to SVG with `securityLevel: 'strict'`; Mermaid is loaded on first use as a separate chunk. Inline editor with live preview and parser errors; follows dark mode.
- Stored as `<pre data-type="diagram"><code class="language-mermaid">`, so Markdown export writes a ```mermaid fence and Markdown/Obsidian imports with such fences become diagrams. Diagram text is searchable; PDF and Word exports show the source as code.
- Tests: `tests/unit/diagram.test.ts`, e2e `a diagram block renders Mermaid text, shows errors and survives a restart`.
### Notebook mind maps (unreleased)

- Studio → **Mind map** asks the provider for a nested Markdown outline (`mind_map` in `src/ai/assistant.ts`), parsed and laid out by `src/core/mind-map.ts` (`parseOutline`, `layoutMindMap`, `outlineToMarkdown`) and drawn as SVG by `src/features/notebooks/MindMap.tsx`.
- Branches fold and unfold (click, Enter or Space), Expand all / Collapse all, citation badges open the cited passage, Save as SVG. Saved notes keep the outline as Markdown and can be edited as text.
- Tests: `tests/unit/mind-map.test.ts`, e2e `Studio draws a mind map of the sources that folds, cites and is kept in the notebook` (mock provider).
### Page embeds (unreleased)

- `src/editor/page-embed.tsx`: `pageEmbed` block (slash command **Embed page**). An empty embed shows a page picker; a filled one renders the source page read-only with Open / Change / Delete. Embeds inside an embedded page show as links, so cycles cannot recurse; a page embedding itself shows a notice.
- Embeds count as links (backlinks, graph, link health) via `extractDoc`, are re-pointed by merges (`rewriteDocPageLinks`), export to Markdown as `![[Title]](noesis://page/<id>)`, and to PDF/Word as a reference line. Sync link refresh also looks at pages containing embeds.
- Tests: `tests/unit/page-embed.test.ts`, e2e `a page embed shows another page live, survives a restart and opens the source`.

### Structured privacy redaction (unreleased)

- MCP document reads and editor AI features share a non-mutating privacy scanner. It recognises nested markers across formatting runs and keeps link and mention labels from changing the document's privacy state.
- Weekly digests read structured page content and apply a shared budget to page and task sections. Editor AI prompts escape literal content fence delimiters before sending data.

### Local unlinked-mention link suggestions (unreleased)

- Pure module `src/core/link-suggestions.ts` (`suggestLinks`, `findMentionRanges`): whole-word Unicode letter/digit matching, case-insensitive with Turkish `toLocaleLowerCase('tr')` alongside default lowercasing, ignores titles shorter than 3 chars and `"Untitled"`/`"Adsız"`, excludes self/linked IDs, and sorts by longer title first, then occurrence count and title.
- `PageRepo.suggestLinks` (`src/core/repos/pages.ts`): workspace-scoped, excludes trashed/archived/template pages and already-linked targets in `page_links`.
- `LinkSuggestions` UI in `src/features/pages/PageView.tsx` with English and Turkish strings (`src/i18n/en.ts`, `src/i18n/tr.ts`): lists unlinked mentions in the backlinks/related area and replaces the first unlinked occurrence in the TipTap editor with a `pageMention` node (falling back to inserting at cursor if split across marks).
- Unit tests in `tests/unit/link-suggestions.test.ts` and Playwright E2E scenario in `tests/e2e/app.spec.ts`. Automated verification run pending by coordinator.

### Sync core, phase 1 part 1 (unreleased)

- Schema v11 (`sync_change_log`): change-log tables and per-field triggers generated from the frozen `SYNC_TABLES_V11` list in `src/core/db/migrations.ts`; triggers record while `sync_meta.mode` is `'on'` or `'paused'` (not while `'off'`). `pages.content_text` and `page_links` are derived per PC and do not sync.
- `src/core/sync/engine.ts`: `enableSync` (first-time snapshot of existing rows), `disableSync`, `resetSync`, `exportBatch` / `markExported`, `applyBatches` (causal delivery via `after`/`seen`, duplicate batches ignored, per-field LWW by HLC, logged conflict copies for page bodies, tombstones, orphan rescue, move-loop repair, tag merge into the older tag, daily-note merge, schema gate, derived text/links/search rebuilt for what changed via `refreshSearchIndexFor`). `restoreBackup` resets sync state.
- Review fixes: per-entry `values_json` ops, `paused` mode, in-flight export, snapshot at clock 0, SET NULL rescue, trashed-parent pass, monotonic tombstones, tag tombstone re-keying, re-add guard, deterministic conflict copies, select-option union, narrower `touchedSources`, input validation (`docs/architecture/sync-review-2026-12-07.md`).
- `tests/unit/sync.test.ts` (25 tests): schema coverage of every table, convergence, offline edit conflicts, deletes, orphan rescue, move loops, tags, daily notes, derived data and search, out-of-order delivery, duplicates, schema gate, restore, and a randomized three-PC test with batches delivered in random order (300 seeds passed locally, including database cell and select-option edits).
- Not yet: attachments, settings sync, compaction (a batch's `seen` must stay satisfiable when old batches are removed).

### Sync, phase 1 part 2: shared folder (unreleased)

- `src/core/sync/folder.ts`: folder layout (`workspace.json`, `devices/<id>/ops-<after>-<seqTo>.bin`, `ack.bin`), AES-GCM encryption with a PBKDF2-SHA256 key from the sync passphrase and the path as additional data, push/pull rounds, skip-and-retry for unreadable files, identity-clash check.
- `src-tauri/src/syncfolder.rs` + `sync_folder_*` commands: folder chosen only in the native dialog, strict relative paths, atomic writes, 64 MB file cap.
- `src/app/sync.ts` and Settings → Sync between PCs: setup with a backup first, passphrase in the credential store, rounds every two minutes and on focus, pause/resume/leave, status, conflicts; sources changed elsewhere are re-chunked with local vectors.
- Tests: `tests/unit/sync-folder.test.ts` (6), Rust `syncfolder` tests (3), e2e `sync between PCs`.
- Not yet tested: a real OneDrive folder on two PCs (Files On-Demand placeholders, slow uploads).

### Sync code instead of a passphrase (unreleased)

- Modelled on Brave Sync v2 (brave-core `components/brave_sync`): the secret is 32 random bytes that the app makes, shown as 24 BIP39 words, never a password the user picks. `src/core/sync/syncCode.ts` encodes and checks codes (BIP39 checksum; capitals, numbering, punctuation and four-letter abbreviations accepted).
- Folder format 2 (`src/core/sync/folder.ts`): `workspace.json` holds an HKDF-SHA256 salt and the folder's random data key sealed with the code key (`keys.data`), plus the old passphrase key (`keys.legacy`) when the folder was switched from format 1. New files are `NSY2` (data key), older files `NSY1` (passphrase key); each file is opened with the key its header names.
- `switchToSyncCode` converts a format-1 folder in place without rewriting batches. PCs still running a session with the passphrase keep writing `NSY1` files that the others can read; after a restart they ask for the code (`SyncCodeNeededError`), or to update Noesis if they are older than this change.
- Settings → Sync between PCs: new folders show the code (copy button, "I have written down the sync code" checkbox), existing folders ask for it (live word count and validity), **Show sync code** for adding a PC, **Switch to a sync code** for format-1 folders. The code is kept in the credential store (`sync-code`); the passphrase entry is removed after a switch.
- Not taken from Brave: the time-limited 25th word and the 30-minute QR code (the code itself is the key here, so an expiry could only be enforced by the app's own UI, and Noesis runs on PCs without cameras), the sync server and its Ed25519 sign-in (Noesis has no server), and server-side device removal.
- Tests: `tests/unit/sync-code.test.ts` (5), `tests/unit/sync-folder.test.ts` (10, including a fixture written by the previous release), e2e `sync between PCs: set up an encrypted folder with a sync code, sync, pause and leave`.
- Not yet tested: the switch on two real Windows PCs with OneDrive.

### Markdown folder: live one-way copy (unreleased)

- `src/core/markdown-folder.ts`: pure planning (Windows-safe names, sibling de-duplication, Obsidian folder-note layout capped at 16 levels, incremental plan from a manifest of path + version + content hash, removal limited to manifest paths, front matter with `noesis-id`).
- `src/app/markdown-folder.ts`: runs every minute and on window blur; bodies come from the Markdown export (`pageBodyMarkdown`, `databaseTable` in `src/export/exporter.ts`); the manifest lives in the `markdown-folder` setting and resets when another folder is chosen.
- `src-tauri/src/mdfolder.rs` + `md_folder_choose/get/forget/write/remove`: folder only from the native dialog (`<app data>/markdown-folder.json`), `Noesis Markdown` subfolder, strict relative `.md` paths, atomic writes, 16 MB cap, removal of `.md` files only with pruning of empty folders.
- Settings → Markdown folder: folder, last update, file count, Update now, Stop (files stay).
- Tests: `tests/unit/markdown-folder.test.ts` (13), Rust `mdfolder` tests (3), e2e `markdown folder`.
- Limits: one-way (edits in the folder are not read back); attachments and images are not copied (their links stay `attachment:` links); the copy follows the current workspace.

### Inbox folder: dropped files become notes (unreleased)

- `src-tauri/src/inboxfolder.rs` + `inbox_folder_choose/get/forget/list/read/move`: folder only from the native dialog (`<app data>/inbox-folder.json`); bare `.md` names at the top level, regular files only (no symbolic links or junctions), 2 MB per file, 2,000 files per listing. The move goes to `Noesis processed` with `MoveFileExW` without the replace flag, so it cannot overwrite, and only when size and time are still the ones that were read.
- The inbox must not be, contain or be inside the Markdown folder, the sync folder or the app data folder. This is checked when the inbox is chosen, when one of the other two is chosen, and on every scan. Folders managed by OneDrive or iCloud are allowed; reading an online-only file downloads it. Not tried with a real cloud folder yet.
- `src/import/inbox.ts`: one scan. A file is read when its size and time did not change for 2 seconds. Title: front matter `title`, else the first top-level `#` heading, else the file name. Front matter `tags` as in the Markdown import; an http(s) `source`, `source_url` or `url` sets `web_origin`. Other front matter stays only in the processed file. At most 50 notes per scan.
- Crash safety: the note, its tags and a marker (`inbox-folder:pending`: content hash, size and time, planned target name) are saved in one transaction, the database is flushed (WAL checkpoint), then the file is moved. While the marker exists, the same content under the same name is only moved. If the planned name is already taken in `Noesis processed`, the earlier move had finished, so the file was dropped again and is imported again.
- Empty files, files that are not UTF-8, too large files, links and invalid names stay where they are and are listed with a reason in Settings.
- `src/app/inbox-folder.ts`: every 10 seconds while the app runs, also with the window in the tray (the WebView may slow the timer down to about once a minute there); scans never overlap. Notes go to the workspace that is open, under its "Inbox" page, which is found by id and made again when it is in the trash or archived. Files already in the folder are imported only after a question.
- Limits: a file edited while its move is stuck becomes a second note with the new text; two PCs watching one shared folder can both import a file; images next to the file are not copied.
- Tests: `tests/unit/inbox-folder.test.ts` (crash points, half-written files, name collisions, failed moves), Rust `inboxfolder` tests (names, overlap, no overwriting, junctions), e2e `inbox folder`. Not yet tested by hand in the installed Windows app.

### Pre-update backup (unreleased)

- Added `backupBeforeUpdate` and `beforeUpdateBackupNeeded` in `src/app/maintenance.ts`, wired through `openStore`'s `beforeMigrate` hook (`src/core/store.ts`, `src/app/boot.ts`, desktop only).
- Whenever startup sees a new app version (`lastRunVersion` in `settings`) or pending schema migrations (skipped on an empty schema 0 database), a full backup of the pre-migration data is written as `noesis-before-update-*.noesisbak` with label `"before update"` and separate retention of the newest 5 (`BEFORE_UPDATE_BACKUP_KEEP`). It appears in Settings → Storage → Saved backups (`src/features/settings/SettingsPage.tsx`) and restores through the normal flow; backup failure is reported via toast without blocking startup.
- Fixed `createBackup` (`src/core/backup.ts`) to record the database's actual `schema_migrations` version rather than always writing `LATEST_VERSION`.

### Weekly AI digest (unreleased)

- Added `buildDigestInput` and `isDigestEmpty` in `src/core/weekly-digest.ts` (7-day window, 24,000-character budget, 1,500 chars/page, up to 40 tasks, `<private>...</private>` blocks stripped before sending).
- Wired `openWeeklyDigest` (`src/features/home/weekly-digest.ts`) to a "Weekly digest" button on Home (`src/features/home/HomePage.tsx`); results open in the AI review dialog and are saved as a new page only on request. Unit tests in `tests/unit/weekly-digest.test.ts`.

### Flashcard spaced repetition (unreleased)

- Added an SM-2 style scheduler (`reviewCard`, `dueCards`, `nextDueAt`, `normalizeReviews`, `daysUntil`) in `src/core/spaced-repetition.ts` with `again` / `hard` / `good` / `easy` grades, overdue cards ordered first, and next review date reporting.
- Integrated into the notebook flashcard dialog (`src/features/notebooks/NotebookView.tsx`), storing schedules inside the flashcard note's `data_json` with no schema change so schedules travel with backups. Unit tests in `tests/unit/spaced-repetition.test.ts`.

### Custom AI prompts (unreleased)

- Added `cleanCustomPrompt` and `normalizeCustomPrompts` in `src/ai/custom-prompts.ts` (up to 20 user-defined actions, 40-character name, 600-character instruction) persisted in `Prefs.aiCustomPrompts` (`src/app/state.ts`).
- Configured under Settings → AI providers (`src/features/settings/SettingsPage.tsx`) and listed in the editor's AI menu (`src/editor/Editor.tsx`), going through the standard review dialog with selected text fenced as data. Unit tests in `tests/unit/custom-prompts.test.ts`.

### Local tag suggestions (unreleased)

- Added offline tag ranking in `src/core/tag-suggestions.ts` (`suggestTags`) and `PageRepo.suggestTags` (`src/core/repos/pages.ts`), scoring existing workspace tags by similarity to already-tagged pages (local hashing embeddings) plus a bonus when the tag name is mentioned in the page.
- Surfaced next to "Add tag" in `src/features/pages/PageView.tsx`; tags are added only when selected. Unit tests in `tests/unit/tag-suggestions.test.ts`.

### Node MCP sidecar and schema v10 (unreleased)

- Added a standalone stdio MCP sidecar (`src/mcp/node/main.ts`, `src/mcp/node/sidecar.ts`, `src/mcp/node/mask.ts`, bundled with `npm run build:mcp` via `vite.mcp.config.ts` to `dist-mcp/noesis-mcp.mjs`, documented in `docs/mcp-node-sidecar.md`) running `src/mcp/server.ts` on Node's built-in `node:sqlite` (Node.js ≥ 22.13) for machines where unsigned `noesis.exe` cannot start.
- Requires an exact schema version match (falls back to read-only, never migrates), creates a verified `VACUUM INTO` backup before the first write (`noesis-mcp-before-*.db`, newest 5), masks secrets on write (`src/mcp/node/mask.ts`), and enforces the approval level `prefs.mcpApproval` (declined edits saved to `--proposals-dir`) and `prefs.mcpPermissions`. Built and smoke-tested (`scripts/mcp-node-smoke.mjs --fresh`) in `.github/workflows/ci.yml`; unit tests in `tests/unit/mcp-node.test.ts`.
- Schema v10 (`agent_activity_open_actions` in `src/core/db/migrations.ts`) replaces the fixed `agent_activity.action` SQLite `CHECK` list with `length(action) BETWEEN 1 AND 64` and enforces `AGENT_ACTIONS` in `AgentActivityRepo.record` (`src/core/repos/agent-activity.ts`), so adding an MCP tool no longer requires a table-rebuilding migration.

### Runtime and Tauri 2.13

- Updated JS Tauri packages (`@tauri-apps/api` and `@tauri-apps/cli`) to `^2.13.0` (`package.json`), paired with `tauri = "2"` (`src-tauri/Cargo.toml`).

### Percent-sign import fix

- Literal percent signs in file names and links are preserved instead of aborting import with `URI malformed`. Valid encoded links continue resolving correctly. Regression coverage is in `tests/unit/import.test.ts`.

### Safety snapshot before AI bulk changes (unreleased)

- Added optional `label` support (`BEFORE_AI_BACKUP_LABEL = 'before AI changes'`) to `BackupManifest` / `createBackup` (`src/core/backup.ts`), keeping older manifests backwards compatible.
- Added `runBeforeAiBackup`, `listSavedBackups`, `readSavedBackup`, `pruneBackupList`, and `createMemoryBackupStore` in `src/app/maintenance.ts`, paired with prefix-isolated pruning (`prune_backups` with `noesis-before-ai-*.noesisbak`, keeping the newest 5 separately from `noesis-auto-*.noesisbak`) and `backup_list` / `backup_read` commands in `src-tauri/src/files.rs` and `src-tauri/src/lib.rs`.
- Added `SafetySnapshotThrottle` (`src/mcp/safety-snapshot.ts`, injectable clock, 30-minute per-client window, live preference check) wired in `src/mcp/host.ts` through the optional `McpContext.beforeDestructive` hook in `src/mcp/server.ts`, firing after user approval and before mutation on `update_page`, `trash_page`, `merge_pages`, and `move_page` (never on reads, creates, appends, renames, or denied/disabled calls).
- Added `Prefs.backupBeforeAi` (default `true`) and `Prefs.lastBeforeAiBackupAt` (`src/app/state.ts`, `loadSettings` migration in `src/app/services.ts`), a Settings → Storage switch "Take a backup before AI changes", and a saved backups list labelled "Before AI changes" that restores through the normal confirmation + safety-copy restore flow (`src/features/settings/SettingsPage.tsx`, English and Turkish strings).
- Unit tests in `tests/unit/safety-snapshot.test.ts`, `tests/unit/mcp.test.ts`, `src-tauri/src/files.rs`, and `src-tauri/src/lib.rs`; Playwright E2E flow in `tests/e2e/app.spec.ts`. Automated verification run pending by maintainer.

### Search ranking (unreleased)

- `searchPublic` (`search_notes`, `search_sources`) scores public text with BM25 (`scorePublicHits` in `src/search/search.ts`): term rarity, saturating counts, length normalisation, title weight 5, exact words above prefix matches, `ı` folded to `i`. Text in `<private>` still affects neither matches nor scores.
- `fullTextSearch` asks for every word first and, only when nothing has them all, for any of them.
- On-device embeddings were measured against this (40 questions fixed beforehand, one workspace, Turkish and English) and not added. The bar was +10 points of recall@5 for search fused with embeddings. multilingual-e5-small gave about +5. EmbeddingGemma 300M was better on paraphrased and cross-language questions, but its fused gain was +6 to +11 depending on how it was fused, at about 0.5 s per query; worth a second test with new questions before any work on it.
- Unit tests: `tests/unit/search-ranking.test.ts`.

### MCP search filters, recent pages and outline tree (unreleased)

- Pushed `SearchOptions.kinds` down into `keywordSearch`, `fullTextSearch`, and `semanticSearch` (`src/search/search.ts`) so kind-filtered queries do not get starved by higher-ranked hits of other kinds.
- Extended MCP `search_notes` (`src/mcp/server.ts`) with optional `parent_id` (workspace-scoped recursive subtree CTE for pages), `kind` (`'page' | 'row' | 'task' | 'notebook' | 'chunk'`), `updated_since` (ISO 8601 date/time compared against `updated_at`), and `sort` (`'relevance'` default | `'recent'`), preserving existing defaults and `<private>...</private>` redaction.
- Added two read-only (`readOnlyHint: true`) MCP tools in `src/mcp/server.ts`: `list_recent_pages` (`limit` 1–50 default 10, optional `parent_id` subtree and `since`, returning `id`, `title`, breadcrumb `path` of parent titles, `updated_at`, and a 120-character private-stripped snippet) and `get_page_outline_tree` (optional `parent_id`, `depth` 1–4 default 2, returning breadth-first nested `{ id, title, children, child_count }` capped at 300 nodes with `node_count` and `truncated`). Updated `initialize` instructions and the README MCP tool list.
- Unit tests in `tests/unit/mcp-search.test.ts` and `tests/unit/mcp.test.ts`. Automated verification run pending by maintainer.

### MCP permissions in Settings (unreleased)

- Added `McpPermissions` (`{ create, modify, trash }`), `DEFAULT_MCP_PERMISSIONS` (all `true`), and `normalizeMcpPermissions` in `src/app/state.ts`, wired into `Prefs`, `DEFAULT_PREFS`, `loadSettings` (`src/app/services.ts`), and the Settings reset preservation list (`src/features/settings/SettingsPage.tsx`).
- Every MCP tool in `src/mcp/server.ts` declares its capability group (`read`, `create`, `modify`, or `trash`), and `McpContext` accepts an optional `permissions` getter (wired to live `Prefs` in `src/mcp/host.ts`, defaulting to all allowed). Disabled groups return a `ToolError` (`This capability is turned off in Noesis settings (Settings -> AI connections)`) before requesting user approval, while `tools/list` keeps disabled tools visible with a disabled prefix in their descriptions.
- Added three persisted permission switches (and live tool-list status) with English and Turkish strings in Settings → AI connections (`src/features/mcp/McpSettings.tsx`, `src/i18n/en.ts`, `src/i18n/tr.ts`).
- Unit tests in `tests/unit/mcp.test.ts` (enforcement per group, zero approval prompts when disabled, `tools/list` descriptions, `Prefs` defaults and `loadSettings` migration); Playwright E2E flow in `tests/e2e/app.spec.ts`. Automated verification run pending by maintainer.

### Merge pages (unreleased)

- Added pure TipTap merge helpers in `src/core/merge.ts` (`demoteHeadingLevel`, `demoteHeadings`, `prepareSourceBlocks`, `buildMergedDoc`) and transactional `PageRepo.mergePages(workspaceId, targetId, sourceIds, options)` in `src/core/repos/pages.ts`. Appends sources in order under level-2 headings, skips leading H1s matching the source title, demotes headings by 1 (capped at 4), re-points `page_links` rows and internal link marks / `pageMention` nodes to the target, moves live sub-pages under the target, moves sources to trash (restorable), preserves a pre-merge target snapshot, and refreshes `search_index` while rejecting cycles, cross-workspace ids, trashed pages, databases and target-in-sources.
- Added schema migration v9 (`agent_activity_merge_pages`) in `src/core/db/migrations.ts`, extended `AgentAction` / `AGENT_ACTIONS` (`src/core/repos/agent-activity.ts`) and workspace import (`src/import/importer.ts`) with `'merge_pages'`, and added the approval-gated MCP tool `merge_pages` (`target_id`, `source_ids[1..20]`, action `'merge'` with source-title and character-count preview) in `src/mcp/server.ts` and `src/features/mcp/McpApprovalDialog.tsx`.
- Added "Merge into…" to the sidebar page context menu (`src/components/shell/Sidebar.tsx`, `src/features/pages/MergePageDialog.tsx`) with searchable target picker (excluding self, descendants and databases), confirmation dialog, live editor refresh in `src/features/pages/PageView.tsx` for external body updates, and English/Turkish strings.
- Unit tests in `tests/unit/merge.test.ts`, `tests/unit/mcp.test.ts`, `tests/unit/db.test.ts` and `tests/unit/export.test.ts`; Playwright E2E flow in `tests/e2e/app.spec.ts`. Automated verification run pending by maintainer.

### Agent activity visibility (unreleased)

- Extended `AgentActivityRepo` (`src/core/repos/agent-activity.ts`) with `AGENT_ACTIONS`, `listFiltered(workspaceId, { client, action, limit, offset })` (newest-first with deterministic `rowid` tie-breaking, workspace-scoped page/task title joins keeping trashed page titles visible, and `{ items, total, hasMore }`) and `listClients(workspaceId)`.
- Added throttled active-agent tracker (`src/app/agentActivity.ts`) wired into `useApp` (`lastAgentActivity`, `activeAgents`, `recordAgentActivity`, `clearAgentActivity` in `src/app/state.ts`) and driven from `notifyAgentWrite` in `src/mcp/host.ts`. State updates coalesce bursts to at most once per 2.5 s and automatically clear clients after 5 minutes of inactivity.
- Added a top-bar "Working: …" indicator (`src/components/shell/TopBar.tsx`) listing MCP client(s) active in the last 5 minutes; clicking it navigates to `{ name: 'graph', tab: 'activity' }` to open the Knowledge Graph's combined Activity panel (`src/features/graph/AgentActivityPanel.tsx`, `src/features/graph/GraphPage.tsx`) with live updates, agent/action filters across all nine actions, "Load more" offset paging, and click-to-open navigation. Added English and Turkish strings.
- Unit tests in `tests/unit/agent-activity.test.ts`; Playwright E2E flow in `tests/e2e/app.spec.ts`. Automated verification run pending by maintainer.

### Link health and MCP read tools (unreleased)

- Added workspace-scoped SQL method `PageRepo.linkHealth(workspaceId)` (`src/core/repos/pages.ts`) reporting broken internal links (`page_links` rows from live pages whose target is missing, in another workspace, or in the trash) and orphan pages (live pages whose parent is missing, in another workspace, or trashed).
- Added three read-only (`readOnlyHint: true`) MCP tools in `src/mcp/server.ts` with workspace isolation and `<private>...</private>` title stripping: `check_links` (broken links and orphans capped at 200 entries with total counts), `list_trash` (trashed pages with `id`, `title`, `deleted_at`, paginated via `limit`/`offset`), and `get_backlinks` (live pages linking to `page_id` with titles). Updated `initialize` instructions and README MCP tool list.
- Added `LinkHealthPanel` (`src/features/settings/LinkHealthPanel.tsx`) under Settings → Storage with a "Check" button listing broken links and orphans (clicking an entry opens the source page) and English/Turkish strings.
- Unit tests in `tests/unit/link-health.test.ts` and `tests/unit/mcp.test.ts`; Playwright E2E flow in `tests/e2e/app.spec.ts`. Automated verification run pending by maintainer.

### Duplicate handling: import skip and duplicate finder UI (unreleased)

- Extracted duplicate-page grouping from MCP `find_duplicate_pages` into `src/core/duplicates.ts` (`normalizeDuplicateText`, `findDuplicateGroups`, `findWorkspaceDuplicates`, `rewriteDocPageLinks`, `findAffectedBacklinks`, `trashDuplicateCopies`); MCP `find_duplicate_pages` now calls the shared helper while keeping `<private>` stripping intact.
- `importWorkspace` (`src/import/importer.ts`) adds `skipDuplicates` (default `true`) and reports `skippedDuplicates` in `ImportResult` and the import toast (`src/features/import/runImport.ts`). Matching live pages under the same parent (same normalised title and normalised plain text) are skipped and internal links remap to the existing pages. Settings → Storage exposes a default-on English/Turkish checkbox for skipping duplicates.
- Settings → Storage adds `DuplicatePagesPanel` (`src/features/settings/DuplicatePagesPanel.tsx`) with a "Scan" button listing duplicate groups (titles, copy count, character size, parent paths, oldest marker) and a confirmed per-group "Move extra copies to trash" action that keeps the oldest page, lists and redirects affected internal links (`noesis://page/` marks and `pageMention` nodes) to the kept page, and recursively trashes extra copies so they remain restorable.
- Unit tests in `tests/unit/duplicates.test.ts`, `tests/unit/export.test.ts` and `tests/unit/import.test.ts`; Playwright E2E flow in `tests/e2e/app.spec.ts`. Automated verification run pending by maintainer.

### MCP layered reading and private blocks (unreleased)

- Pure private-block stripper `src/mcp/private.ts` (`stripPrivate`, `stripPrivateText`, `hasPrivateMarkers`) removes inline, multi-block, and unterminated `<private>...</private>` spans from TipTap documents and plain text without mutating inputs or changing in-app editing/search.
- `src/mcp/server.ts` applies private stripping in `read_page`, `search_notes` (rebuilding snippets from clean text and dropping hits when no query words remain), `find_duplicate_pages`, and `append_to_page`/`update_page` previews (`docPreview`).
- `read_page` supports `outline_only`, `heading` (first case-insensitive match up to the next heading of the same or higher level), and `max_chars` (capped at 100,000) / `offset` paging returning `truncated`, `next_offset` and `total_characters`. `search_notes` adds `detail` (`"index"` | `"full"`) and `snippet_chars` (40–1000). `initialize` instructions recommend the layered reading flow.
- Unit tests in `tests/unit/mcp-private.test.ts` and `tests/unit/mcp.test.ts`. Automated verification run pending by maintainer.

### Search index rebuild and self-healing (unreleased)

- Workspace-scoped `rebuildSearchIndex(db, workspaceId)` in `src/core/search-rebuild.ts` clears and rebuilds `search_index` and `chunks_fts` in batched transactions for live (non-trashed, non-archived) pages, database rows (using `displayValue`), tasks, notebooks, notebook notes, ready sources and source chunks, returning per-kind counts. Backup restore shares the same indexing helper. Archiving a page removes it from `search_index`.
- Background maintenance runs a once-per-launch count check (`searchIndexMismatch` / `healSearchIndexIfNeeded`) after boot and repairs the active workspace's search index with a toast when live and indexed page counts diverge.
- Settings → Storage exposes a "Rebuild search index" button with busy state and a localized English/Turkish summary toast. Unit tests in `tests/unit/search-rebuild.test.ts` and a Playwright scenario in `tests/e2e/app.spec.ts` cover rebuild, exclusions, batching, startup mismatch detection and the Settings UI flow. Automated verification run pending by maintainer.

### Encryption design (2026-11-04)

- [Encryption design](security/encryption-design.md) proposes native SQLCipher, password-wrapped keys, authenticated attachments/backups, staged migration and independent recovery. It is **not implemented** and awaits owner approval before coding.

### Page tabs, split view and contents (2026-11-04)

- Page navigation opens workspace-scoped tabs; tab state and split selection persist in settings. Existing delayed page writes and queued tab preference writes register with the pending-write flusher. Each split pane has its own view boundary and editor.
- A live heading outline is available in a page panel or as a `/toc` block. The block survives HTML and Markdown serialization. Browser coverage exercises split saves, restart restoration, heading navigation and block insertion; unit coverage checks tab normalization and serialization.
- Windows local verification passed: npm ci, typecheck, **148 Vitest tests / 28 files**, **32 Playwright scenarios**, **4 mock evaluation cases**, production build, **22 Rust tests**, strict Clippy and **2 benchmark tests**. Browser preview startup with 5,000 pages was **1,845.5 ms**, warm table open **224.6 ms**, and full-text search p95 **24.902 ms**.

### Ask across notebooks and pages (2026-11-03)

- The notebook list offers a workspace-wide question box. It retrieves non-archived pages and ready sources connected to any notebook in the active workspace, ranks matching passages with lexical and local hash-vector fusion, and packs a bounded context.
- Answers use the existing untrusted-source prompt, sanitized evidence rendering, invalid-reference removal, unsupported-answer warning and uncited-sentence marking. Citations open the original page or source passage. Answers are session-only and are not stored in notebook history.
- Unit coverage tests ranking, workspace isolation, mock answers and refusal without evidence. Browser coverage exercises page/source citation navigation and unsupported-answer warning. No live provider or semantic entailment verification is claimed.
- Windows local gates passed: npm ci, typecheck, **142 Vitest tests / 26 files**, **31 Playwright scenarios**, **4 mock evaluation cases**, **22 Rust tests**, strict Clippy, build and **2 benchmark tests**. The large fixture measured **1,755.3 ms** browser startup, **246.8 ms** warm table open and **33.242 ms** search p95; these are not cross-notebook retrieval latency measurements.

### Daily notes and calendar (2026-11-02)

- `Ctrl+Alt+D` and the command palette's Today action open or create one page for the local calendar day under a localized Daily notes parent. Repeated use reopens the same page.
- Settings → General controls ISO, short localized or long localized titles and can copy any saved page template into newly created daily notes. Existing daily pages are not renamed when the preference changes.
- The sidebar month calendar follows the existing Monday/Sunday week-start preference. Accent dots mark daily notes and warning dots mark outstanding tasks due on each local day; selecting any date opens or creates its note.
- Unit coverage verifies local-day/title logic, week alignment, idempotent creation and template content. Playwright covers the shortcut, command, duplicate prevention, month navigation and date selection. See [daily notes testing](testing/daily-notes.md).
- Full Windows verification passed: npm ci, typecheck, **138 Vitest tests / 25 files**, **30 Playwright scenarios**, **4 mock evaluation cases**, **22 Rust tests**, strict Clippy, production build and **2 benchmark tests**. The final browser run measured **1,766.2 ms startup** and **394.2 ms warm table open**; benchmark search p95 was **36.042 ms**. A previous run failed the performance gates before reducing render windows.

### Large-data performance (2026-11-02)

- `npm run seed:large` creates a deterministic current-schema fixture with 5,000 pages, 50 databases × 2,000 rows and 1,000 sources. The benchmark verifies exact counts, export/import round trips and thresholds; no user data or network service is used.
- Sidebar trees render progressive 50-item windows at roots and nested parents. Tables render 100-row pages after applying full-result filters and sorts. Direct navigation expands the window containing the active page.
- CSV import batches 500 parsed rows and writes/indexes 100 values per statement in one transaction. Full-fixture import fell from **2,657.5 s** to **11.32 s** (about **235× faster**); full export measured **6.65 s** in the final verification run.
- Windows measurements: browser startup **1.692 s** (earlier repeat range **1.497–1.826 s**), full-text search **22.953 ms median / 28.372 ms p95**, repository table preparation **19.537 ms**, warm browser table open **481.6 ms** (earlier focused runs **384.5–387.3 ms**). All required <2 s / <200 ms / <500 ms gates passed. See [large-data performance](testing/large-data-performance.md).
- Full local verification passed: npm ci, typecheck, production build, **132 Vitest tests / 24 files**, **29 Playwright scenarios**, **4 mock evaluation cases**, **22 Rust tests**, strict Clippy and **2 benchmark tests**. Production build took **4.82 s**.
- Existing indexes cover the measured access paths, so no speculative migration was added after v6. Packaged Windows WebView2 cold start remains unverified.

### Selectable visual themes (2026-10-28)

- Settings → Appearance now offers Classic Noesis, Pastel Library, Kawaii Retro and Sherwood as complete interface styles. They change typography, shapes, shadows, surfaces and offline CSS scenery across the app.
- A style applies a recommended palette and accent when selected; light/dark mode, all eight palettes and accent colours remain independently editable afterward. The setting persists through the existing preferences store, and missing or unknown older values migrate safely to Classic Noesis.
- Unit coverage verifies the complete registry and safe fallback. Browser E2E selects all four, captures visual evidence, changes an accent independently and verifies the style and accent after reload. See [visual theme verification](testing/visual-themes.md).
- Full local verification passed: npm ci, typecheck, production build, **123 Vitest tests / 22 files**, **25 Playwright scenarios**, **4 mock evaluation cases**, **22 Rust tests**, strict Clippy and **1 benchmark test**. Production build took **4.25 s**. Existing 2,000-page full-text search median/p95 was **7.049/7.338 ms**; hybrid was **32.874/48.286 ms**. Packaged Windows WebView2 rendering and the reference images' exact typefaces/artwork are not automated or redistributed.

### Independent error recovery (2026-10-28)

- App-wide and route-level error boundaries show render errors, reload the failed subtree and copy details. A route failure keeps the sidebar active; page/database/notebook/settings routes share this boundary and reset it on navigation.
- Boot failure opens a standalone bilingual recovery screen without repositories or Settings. It restores a validated backup, exports stored raw database bytes (plus native WAL/SHM), copies diagnostics, and opens the fixed automatic-backups folder on desktop.
- Restore reconstructs and integrity-checks a separate in-memory SQLite database before installing it. Browser replacement preserves the prior snapshot in the same IndexedDB transaction; Rust validates a staging file, preserves original DB/WAL/SHM files and attempts rollback if installation fails. Attachments are restored to new keys before database installation; failed attempts may leave unreferenced attachment files.
- Native startup retains a corrupt database in place and keeps the UI available even without a database connection. It no longer silently creates an empty workspace after corruption. Browser storage read failures also surface instead of falling back to an empty database.
- The initial render regression test failed without a boundary. Focused boundary/reconstruction tests, corrupt-browser-database restore/export E2E and 22 Rust tests passed; strict Clippy passed after correcting two warnings. Full local verification passed: npm ci, typecheck, production build, **121 Vitest tests / 21 files**, **24 Playwright scenarios**, **4 mock evaluation cases**, **22 Rust tests**, strict Clippy and **1 benchmark test**. Production build took **3.88 s**. Existing 2,000-page full-text search median/p95: **6.978/7.239 ms**; hybrid: **34.739/47.823 ms**. Native recovery UI/IPC end to end and power failure during file replacement are not verified.

### Interrupted source recovery (2026-10-28)

- Boot marks sources left in `processing` as retryable errors across every workspace before exposing repositories or starting background services. It preserves extraction stage, original attachments, extracted text and chunks; it does not automatically send data to an AI provider. Recovery is idempotent and persisted before boot continues. No schema change is needed.
- A shared per-repository reservation prevents separate pipeline instances from processing the same source concurrently. React StrictMode now shares one boot promise, avoiding duplicate storage initialization/recovery and event loops. The existing reprocess action clears the error and rebuilds the source from its retained input.
- Regression-first tests failed for unrecovered processing state and duplicate pipeline execution before the fix. Full local verification passed: npm ci, typecheck, production build, **117 Vitest tests / 19 files**, **22 Playwright scenarios**, **4 mock evaluation cases**, **20 Rust tests**, strict Clippy and **1 benchmark test**. Existing 2,000-page full-text search median/p95: **8.737/13.240 ms**; hybrid: **41.339/55.273 ms**. Native termination during OCR and live AI services were not tested.

### Persisted answer evidence (2026-10-28)

- New migration v5 adds a persisted insufficient-evidence flag. Existing uncited completed assistant messages and restored v4 backups are normalized; user messages are unchanged. ZIP transfer now carries chat messages and their flag, remapping source identities.
- Unsupported answers have a visible English/Turkish warning. Cited answers mark uncited sentences with a dotted underline and tooltip. Citation presence is not factual verification. Rendering sanitizes model HTML before adding trusted citation buttons, preserving Markdown and literal code references.
- `npm run eval:ai` is separate from the default test suite. Four synthetic English/Turkish cases exercise real retrieval and answer assembly with a deterministic mock in CI/release validation; owner-supplied environment variables opt into a live chat provider. Scoring checks reference presence, retrieved-chunk keyword support and refusals, not semantic entailment. See [evidence evaluation](testing/evidence-eval.md).
- Two initial regression tests failed on the old implementation (flag persistence and v4 backfill); a ZIP transfer assertion also failed before chat export/import was added. Full local verification passed: npm ci, typecheck, production build, **115 Vitest tests / 18 files**, **21 Playwright scenarios**, **4 mock evaluation cases**, **20 Rust tests**, strict Clippy and **1 benchmark test**. No live provider has been tested. Existing 2,000-page benchmarks measured full-text search median **12.224 ms** (p95 **16.726 ms**) and hybrid search median **38.362 ms** (p95 **53.049 ms**); these are not the item 5 acceptance workload.

### Long-source Studio context (2026-10-28)

- Long sources are split into parts of at most 40,000 characters (approximately 10,000 tokens using the application's estimate). Up to 16 evenly spaced parts, including the final part, are condensed by the configured provider. Omitted sections and overlong provider summaries are reported explicitly.
- Integer fair sharing redistributes unused short-source space. Serialized source context, including escaped titles and wrappers, stays within its character budget; there is no per-source minimum that can overflow it. Actual provider token counts can differ from this estimate.
- The shared preparation path covers all Studio documents, flashcards, quizzes and audio scripts. It checks cancellation between provider calls and reports progress and per-source coverage. Summaries are paraphrases; condensed citations link to the original source without fabricated quote offsets.
- Studio note coverage persists in existing note JSON, backups and workspace ZIP round trips. ZIP imports recreate notebooks/notes and remap source identities. Audio generation displays coverage for the current session; existing saved audio records do not gain a coverage field.
- Regression-first evidence: the original code failed all three tests for a final-document fact reaching the generation request, 50-source context budgeting (42,279 characters for an 8,000-character budget), and cancellation between map calls. The corrected path passed them. Additional tests cover fair sharing, capped partial coverage, all generation paths, source numbers, oversized summaries, untrusted wrapper-shaped text and metadata transfer.
- Windows, Node 24.20.0, Rust 1.99.1: `npm ci` and typecheck passed; **105 Vitest tests / 15 files**, **20 Playwright scenarios**, **20 Rust tests**, strict `cargo clippy -- -D warnings` and the existing benchmark suite (**1 test**) passed. The final Playwright run used frozen sources; an earlier run affected by editing during Vite HMR was discarded. Production build passed. C++ Build Tools were installed by the owner; native test compilation now works locally.
- Measured on this Windows machine while native checks were running: 2,000-page full-text search median **15.850 ms**, hybrid search median **91.262 ms** (p95 **229.045 ms**). These are existing baseline benchmarks, not the large-data acceptance workload from plan item 5. These are mock-provider results, not live-service verification.

### Feature round 2 (PR #2)

| Check | Environment | Result |
|---|---|---|
| `npm run typecheck`, `npm run build` | Linux, Node 24 | clean; startup chunk ≈ 455 kB, exporters/OCR/MCP load lazily |
| `npm test` (Vitest) | Linux | **78 passed / 11 files** |
| `cargo test` | Linux, Rust stable | **17 passed** (SQL authorizer, SSRF fetch, MCP endpoint/bridge/client config, extension origins) |
| `npx playwright test` | Linux, Chromium | **16 passed** (+ Notion import, quick capture, offline OCR, timeline, relations/rollups, PDF export) |
| `cargo audit` | Linux | 0 vulnerabilities after dropping the updater plugin's zip feature |
| Desktop app under Xvfb | Linux, WebKitGTK | Updater settings, MCP toggle + one-click client connect, stdio bridge (tools/list, search, create_page), approval dialog, bridge auto-launching the closed app, global quick-capture shortcut |

### Release preparation update

- Windows, Node 24: **57/57 unit/integration tests**, **7 files**; TypeScript and production frontend build passed. Production dependency audit reported zero vulnerabilities.
- Windows, Edge: **10/10 browser end-to-end workflows passed** after the backup changes, including export/restore, offline editing and source-grounded notebook flows against the mock provider.
- README screenshot capture passed: four real English sample-workspace screens in `docs/images/`. Browser preview is explicitly identified in the captions.
- Backup creation now reads one consistent database snapshot and fails if a referenced attachment is unavailable. Restore validates formats, table counts and attachment presence/size/checksums before replacing data. Foreign keys stay enabled with transaction-local deferral. Cancelling the safety backup cancels restore.
- Local native compilation remains blocked by Application Control error 4551. The version-tag pipeline runs native tests and the installer smoke test on a Windows runner before publishing assets.
- Existing evidence below belongs to earlier development-branch revisions. It is retained with its original environment attribution.

| Check | Environment | Result |
|---|---|---|
| `npm run typecheck` | Linux, Node 22.22 | clean |
| `npm test` (Vitest) | Linux | **52 passed / 6 files** (+ `npm run bench`: 1 benchmark file) |
| `cargo test` | Linux, Rust 1.97 | **10 passed** |
| `npx playwright test` | Linux, Chromium 153 | **10 passed** |
| `npm run build` | Linux | OK; startup chunk 429 kB (was 1.43 MB) |
| `npx tauri build --bundles deb` | Linux | OK, `Noesis_0.1.0_amd64.deb` 6.4 MiB (release profile, LTO) |
| Desktop smoke test (release binary under Xvfb, WebKitGTK) | Linux | onboarding → sample content → formatted page → **SIGKILL** → relaunch → content intact, `PRAGMA integrity_check = ok`. Screenshots: `docs/testing/evidence/linux-desktop-*.jpg` |
| `npx tauri build` (NSIS/MSI) | Windows (GitHub Actions `windows-latest`, run 40470153557) | **OK.** `Noesis_0.1.0_x64-setup.exe` 5.11 MiB (`4b150f0c…49d5`), `Noesis_0.1.0_x64_en-US.msi` 6.00 MiB (`c078c95d…311f`), `Noesis_0.1.0_x64_tr-TR.msi` 6.00 MiB (`3f0b3fa0…1401`). Unsigned. Rust tests passed on Windows in the same job |
| Silent install → launch → DB created → uninstall | Windows CI (run 40472693052, `windows-latest`) | **PASS.** `Running (pid 8972); database: 4096 bytes` → `Install / launch / uninstall OK`. Installer `Noesis_0.1.0_x64-setup.exe` SHA-256 `7af8304b…cd926` |

## Acceptance scenarios (spec §27)

| # | Scenario | Result | Evidence |
|---|---|---|---|
| 1 | Install and launch the Windows application | **PASS (automated)** | Windows CI silently installs the app, it runs for 20 s, the Rust core creates `%APPDATA%\app.noesis.desktop\noesis.db`, and uninstall removes the program. Runner is Windows Server; no interactive check on a desktop Windows 10/11 PC yet |
| 2 | Create a workspace and nested page | PASS | E2E `create nested formatted pages…`; desktop smoke test (workspace "Desktop Smoke") |
| 3 | Write formatted content | PASS | Same E2E (H1, bold, bullets, checklist); desktop smoke test (H1 + bold) |
| 4–5 | Close and reopen; content preserved | PASS (browser preview, Node, Linux desktop) / BLOCKED on Windows | E2E reload; unit test `keeps pages and content after closing and reopening the database file`; desktop SIGKILL + restart screenshots |
| 6 | Import a PDF and inspect extracted text | PASS | E2E `import a PDF…` (text, page count; malformed PDF rejected visibly) |
| 7 | Create an AI notebook using that PDF | PASS (mock AI) | E2E `source-grounded notebook answer…` |
| 8 | Source-grounded answer with navigable citations | PASS (mock AI) | Same E2E: citation opens the source with a highlighted excerpt; fabricated `[9]` removed |
| 9 | Edit an AI-generated note | PASS (mock AI) | Same E2E (Studio → Summary → Edit → Save) |
| 10 | Search across pages and imported documents | PASS | E2E: one query returns both the page and a "Document passage" |
| 11 | Export and restore a backup | PASS | E2E `backup export and restore`; unit tests for round-trip and tamper detection |
| 12 | Edit offline | PASS | E2E `local editing keeps working offline` |
| 13 | Invalid API key → recoverable error | PASS (mock AI) | E2E + unit `maps an invalid API key…`; the key is not echoed |
| 14 | Audio overview with a supported provider | PASS (mock TTS) / unverified with a real provider | E2E `audio overview with a TTS-capable provider` |
| 15 | Build the Windows installer and validate the installation | **PASS (automated)** | Build, install, launch and uninstall on Windows CI. A manual check on a real Windows 10/11 PC (SmartScreen, Start menu, UI) is still recommended |

## Features

| Area | Status | Notes |
|---|---|---|
| App shell, 12 navigation areas, Ctrl+K palette, breadcrumbs, recents, pinned, back/forward | done | |
| Themes (4 interface styles, light/dark/system), 8 colour palettes, accent colours, resizable and collapsible sidebar | done | Complete styles use offline CSS scenery; native Windows title bar keeps system decorations |
| Editor blocks and marks (spec §9 list) | done | |
| Slash menu, markdown shortcuts, drag handle, block menu, undo/redo | done | |
| Markdown paste → blocks | done | Added in this revision (unit + E2E) |
| Autosave + snapshots, crash-safe persistence | done | Linux desktop SIGKILL test |
| Markdown import/export, HTML export, Word (.docx) export | done | DOCX via the `docx` package, native headings/lists/tables/images |
| Notion export / Obsidian vault import | done | Nested pages, internal links, CSV → databases, images, duplicate-page skip on re-import with link remapping (unit + E2E) |
| Duplicate pages finder & cleanup | done | Shared grouping module (`src/core/duplicates.ts`) used by MCP `find_duplicate_pages` and Settings → Storage scanner; keeps oldest copy, redirects internal links and recursively trashes extra copies (unit + E2E) |
| Link health checker | done | Workspace-scoped SQL check (`PageRepo.linkHealth`) for broken internal links and orphan pages, exposed in Settings → Storage (`LinkHealthPanel`, click to open source page) and MCP `check_links` (unit + E2E) |
| PDF → note | done | Notes imports selectable text from up to 100 chosen pages, using the existing local PDF worker; scanned pages use Sources OCR instead. |
| PDF export | done | Direct `.pdf` writer (pdfmake, embedded Roboto, selectable text). Emoji/CJK need the Print path |
| Page templates, icons, covers | done | |
| Workspaces, nested pages, tags, favorites, archive/trash/restore | done | Includes offline local tag suggestions (`src/core/tag-suggestions.ts`, `PageRepo.suggestTags`, `src/features/pages/PageView.tsx`) |
| Databases: 12 property types, 6 views (incl. timeline), sort/filter/group, saved views, formulas | done | Formula engine is a safe parser, not `eval` |
| Two-way relations and rollups | done | Paired properties kept in sync in one transaction; rollups computed, not stored (unit + E2E) |
| Tasks: subtasks, due, priority, status, project, recurring, reminders, block → task | done | Reminders use OS notifications while the app is running |
| Daily notes + sidebar calendar | done | Today command/shortcut, configurable titles and template; note/task day markers; date identity survives rename and transfer |
| Ingestion: PDF, DOCX, TXT, MD, HTML, CSV, URL | done | |
| Ingestion: images and scanned PDFs (OCR) | done | Offline Tesseract (eng + tur) shipped with the app; AI vision optional fallback. Not yet checked under the release CSP on Windows |
| Ingestion: audio | partial | Needs a transcription-capable provider |
| Ingestion: YouTube | not-started | Rejected with an explicit "not supported" error. No authorised transcript API is integrated |
| RAG: FTS5 + vectors + RRF + rerank, budgeting, history, provenance, citation verification, streaming, cancel | done | |
| AI providers: OpenAI-compat, Gemini, Anthropic, Ollama | partial | Tested against a mock server only, never against the live APIs |
| AI assistant actions incl. study guide, flashcards, quiz, compare, translate | done (mock) | Preview-before-apply enforced; includes up to 20 custom AI prompts (`src/ai/custom-prompts.ts`, `src/editor/Editor.tsx`, `src/features/settings/SettingsPage.tsx`), SM-2 flashcard spaced repetition (`src/core/spaced-repetition.ts`, `src/features/notebooks/NotebookView.tsx`), and weekly AI digest on Home (`src/core/weekly-digest.ts`, `src/features/home/weekly-digest.ts`) |
| Audio overviews | done (mock) | Multi-speaker only where the provider supports it; no interactive mode |
| Knowledge graph | done | Force layout; agent nodes (MCP clients) with per-agent activity list and combined filterable/paged Activity panel, live top-bar active-agent indicator, GitHub repository nodes, optional 3D view; performance with very large graphs not benchmarked |
| Unified search (keyword/full-text/semantic/hybrid) | done | Includes batched workspace index rebuild (Settings → Storage) and once-per-launch startup self-healing |
| Settings (all §21 sections) | done | |
| Onboarding (7 steps, AI skippable) | done | Two cosmetic issues fixed in this revision |
| i18n English + Turkish | done | |
| Backup/restore, integrity check, independent corrupt-DB recovery | done | Includes separate "before AI changes" safety snapshots (newest 5, 30-minute per-client cooldown before destructive MCP writes) and "before update" backups taken before migrations whenever the app version or schema changes (newest 5, `src/app/maintenance.ts`, `src/core/store.ts`, `src/core/backup.ts`), restorable from Settings → Storage |
| Keyring secret storage | done | Linux/Windows backends compiled; Windows Credential Manager not verified on a real Windows host in this session |
| Cloud sync | in-progress | Sync core phase 1 part 1 (schema v11 change log in `src/core/db/migrations.ts`, merge engine in `src/core/sync/engine.ts`, 25 unit tests in `tests/unit/sync.test.ts`) done; shared-folder transport, encryption and settings panel done (`src/core/sync/folder.ts`, `src/app/sync.ts`); attachments, settings sync, compaction and a two-PC OneDrive test pending; owner chose a shared cloud folder (Option A, `docs/architecture/sync-design.md`) |
| Markdown folder (live one-way copy) | done | Settings → Markdown folder; `src/core/markdown-folder.ts`, `src/app/markdown-folder.ts`, `src-tauri/src/mdfolder.rs`; Rust path checks verified only by CI on Windows |
| Inbox folder (dropped `.md` files become notes) | done | Settings → Inbox folder; `src/import/inbox.ts`, `src/app/inbox-folder.ts`, `src-tauri/src/inboxfolder.rs`; Rust file access verified only by CI on Windows |
| Quick capture (global shortcut, tray) | done | `Ctrl+Shift+Space` system-wide; notes go to an Inbox page |
| Close to tray (desktop) | done in code, not verified interactively | Closing the window hides it (Settings → General, default on); tray left click, tray "Open" and a second launch show it again; "Quit" exits for real. Hide/show must be checked on a Windows desktop (CI cannot) |
| Web clipper (browser extension) | done | `extensions/web-clipper`, MV3; developer-mode install; not in stores |
| MCP server for AI assistants | done | 25 tools (`src/mcp/server.ts`: `list_tags`, `suggest_tags`, approval-gated `set_page_tags`, paginated/filtered `list_pages`, `list_recent_pages`, `get_page_outline_tree`, layered `read_page` with `outline_only`/`heading`/`max_chars`/`offset`, `search_notes` with `detail`/`snippet_chars`/`parent_id`/`kind`/`updated_since`/`sort`, `<private>...</private>` filtering across MCP outputs, `check_links`, `list_trash`, `get_backlinks`, `update_page`, `move_page`, `rename_page`, `merge_pages`, `trash_page`, `restore_page`, `find_duplicate_pages`, plus create/append/clip/tasks/sources), per-group capability permissions (`create`/`modify`/`trash`) in Settings → AI connections, approval for mutating existing pages, no permanent deletion, schema v10 open `agent_activity.action` (`src/core/repos/agent-activity.ts`), one-click config for Claude Desktop/Cursor/Windsurf/LM Studio, plus standalone Node MCP sidecar on `node:sqlite` (`src/mcp/node/main.ts`, `npm run build:mcp`, `docs/mcp-node-sidecar.md`) |
| Desktop shell (Tauri 2.13) | done | `@tauri-apps/api` and `@tauri-apps/cli` `^2.13.0` (`package.json`), Rust `tauri = "2"` (`src-tauri/Cargo.toml`) |
| Auto-update | done (config) | Tauri updater, minisign-signed, every push to `main` publishes a build. Needs the `TAURI_SIGNING_PRIVATE_KEY` secret; end-to-end update not yet observed |
| Code signing | blocked | No certificate |
| Performance benchmarks | done | Reproducible 5,000-page / 100,000-row / 1,000-source seed, data and browser startup, search, paginated table and full export/import measurements. Packaged WebView2 cold start remains manual |
| Command line tool (`search`, `read`, `recent`, `tags`, `daily`, `create`) | done | `src/mcp/node/cli.ts` on the Node sidecar, bundled to `dist-mcp/noesis-cli.mjs` by `npm run build:mcp`; read commands are read-only, `create` uses the normal write path as "Noesis CLI"; `daily` only prints an existing note; `docs/cli.md`, `tests/unit/cli.test.ts` |
| CI (GitHub Actions): Linux tests + E2E, Windows tests + installer + checksums; tag release | done | `.github/workflows/ci.yml` runs typecheck, Vitest, Node MCP sidecar build + smoke test, mock `eval:ai`, `npm audit`, `cargo audit`, Playwright on Linux, plus Rust tests, NSIS/MSI build, checksums and install/launch/uninstall smoke test on Windows |
| REA research | partial | REA installed and verified, and used for self-analysis of the bundle. Competitor targets were blocked by the network policy. See `docs/research/` |

## Fixed in the audit round (2026-10-27, second pass)

- Knowledge graph: ResizeObserver callback after unmount threw `Cannot read properties of null (reading 'getBoundingClientRect')`
- Recurring tasks: a yearly task due on Feb 29 skipped to Mar 1; completing a done task again created a duplicate occurrence (both covered by tests)
- Security: exports now go through a Rust-owned save dialog (`export_save`). The renderer can no longer choose an arbitrary file to overwrite. Verified in the desktop app
- UI: the sidebar search placeholder wrapped and was clipped; "1 · Sources" now reads "1 source" (plural support in i18n); source type labels are localised (e.g. "NOTE" → "Not")

## Fixed in feature round 2

- Quick capture: Ctrl+Enter was ignored when the modal moved focus to its header (flaky CI); now handled window-wide with a double-save guard
- Release workflow: continuous builds had no release-notes file and would have failed to publish; notes are generated from commits
- URL fetching now resolves DNS in Rust, pins the checked address and re-checks every redirect (DNS-rebinding safe)
- `db_exec` runs behind an SQLite authorizer (no ATTACH, extensions, or schema/journal pragmas; no VACUUM INTO)

## Known defects / risks

1. `db_exec` still accepts SQL strings from the WebView (now authorizer-guarded). Typed commands would be stronger. See `docs/security/privacy-security.md`.
2. No real-provider AI test has been run.
3. The Windows installer has only been verified in CI, not interactively on a Windows 10/11 desktop. Tray icon and OCR under the release CSP are unverified on Windows.
4. Auto-update needs the signing secret; the first real update has not been observed yet.

```json
{
  "version": "0.1.0",
  "updated": "2026-12-08",
  "schema": 11,
  "tauri_js": "^2.13.0",
  "daily_notes": { "status": "done", "unit_cases": 6, "playwright_scenarios": 1, "local_date_logic": true, "template_copy": true, "schema": 7, "vitest": 138, "playwright": 30, "cargo": 22, "benchmark_tests": 2 },
  "large_data": { "pages": 5000, "databases": 50, "rows": 100000, "sources": 1000, "vitest": 132, "vitest_files": 24, "playwright": 29, "mock_eval": 4, "cargo": 22, "clippy": "PASS -D warnings", "benchmark_tests": 2, "startup_browser_ms": 1692.4, "search_p95_ms": 28.372, "table_repository_ms": 19.537, "table_browser_ms": 481.6, "export_ms": 6648.59, "import_ms": 11321.642, "packaged_webview_cold_start_verified": false },
  "error_recovery": { "vitest": 121, "vitest_files": 21, "playwright": 24, "mock_eval": 4, "cargo": 22, "clippy": "PASS -D warnings", "benchmark_tests": 1, "native_recovery_ui_verified": false },
  "source_recovery": { "vitest": 117, "vitest_files": 19, "playwright": 22, "mock_eval": 4, "cargo": 20, "clippy": "PASS -D warnings", "benchmark_tests": 1, "native_ocr_termination_verified": false },
  "answer_evidence": { "schema": 5, "vitest": 115, "vitest_files": 18, "playwright": 21, "mock_eval": 4, "cargo": 20, "clippy": "PASS -D warnings", "benchmark_tests": 1, "live_provider_verified": false },
  "studio_long_sources": { "vitest": 105, "vitest_files": 15, "playwright": 20, "cargo": 20, "clippy": "PASS -D warnings", "benchmark_tests": 1, "environment": "Windows Node 24.20.0 Rust 1.99.1", "live_provider_verified": false },
  "tests": { "vitest": { "passed": 57, "failed": 0, "environment": "Windows Node 24" }, "cargo": { "passed": 10, "failed": 0, "scope": "previous development revision CI" }, "playwright": { "passed": 10, "failed": 0, "environment": "Windows Edge browser preview" } },
  "local_native_build": "Rust tests and strict Clippy passed locally; packaged installer not rebuilt in this run",
  "readme_screenshots": { "result": "PASS", "count": 4, "mode": "browser_preview_sample_data" },
  "acceptance": {
    "1": "PASS_AUTOMATED", "2": "PASS", "3": "PASS", "4": "PASS", "5": "PASS", "6": "PASS", "7": "PASS",
    "8": "PASS", "9": "PASS", "10": "PASS", "11": "PASS", "12": "PASS", "13": "PASS", "14": "PASS_MOCK", "15": "PASS_AUTOMATED"
  },
  "round2": { "vitest": 78, "cargo": 17, "playwright": 16, "environment": "Linux CI container" },
  "in_progress": ["cloud_sync"],
  "not_started": ["youtube_ingestion", "local_embedding_model", "db_encryption"],
  "partial": ["live_ai_provider_verification", "benchmarks_desktop", "rea_competitor_research", "auto_update_end_to_end"],
  "blocked": ["code_signing"],
  "manual_pending": ["interactive_install_on_windows_10_11"]
}
```
