# Privacy & security

## Data location

| Data | Desktop location |
|---|---|
| Database | `%APPDATA%\app.noesis.desktop\noesis.db` (SQLite) |
| Attachments, imported files, audio | `%APPDATA%\app.noesis.desktop\attachments\` (stable keys, atomic writes) |
| API keys | Windows Credential Manager (`keyring` crate) |
| Backups | User-chosen `.noesisbak` files (ZIP with SHA-256 manifest), plus desktop automatic and "before AI changes" safety backups in `%APPDATA%\app.noesis.desktop\backups\` |

Settings → Storage and Settings → Diagnostics show the actual paths and sizes (`app_info`).

Nothing leaves the machine unless the user configures an AI provider, consents to sending content to it, imports a web URL, or turns on sync. There is no telemetry. Sync is off until the user starts it; what it sends is encrypted on the device first, and [sync-relay.md](../sync-relay.md#what-the-server-can-see) lists what the sync server can still see.

## Private text

You can keep sensitive passages out of AI prompts and MCP responses by wrapping them in `<private>` and `</private>` markers (case-insensitive).

```text
Meeting notes for Q4. <private>Salary budget: 120,000.</private> Next steps below.
```

How markers are parsed (`src/core/privacy.ts`, `src/mcp/private.ts`):

- **Inline or multi-block:** Markers work inside a single paragraph, across multiple paragraphs or blocks, and even if rich-text formatting (such as bold or italic) splits `<private>` across inline text runs.
- **Nesting:** Nested spans are tracked by depth. In `<private>outer <private>inner</private> still hidden</private>`, nothing becomes visible until the matching outer `</private>` closes. Extra stray `</private>` tags do not break later spans.
- **Unclosed spans:** A `<private>` without a matching `</private>` hides everything from that point to the end of the page, source, or text field.
- **Titles and labels:** `<private>...</private>` is also stripped from page titles, source titles, task titles, and workspace tag names wherever those are sent to AI features or returned by MCP (`src/core/weekly-digest.ts`, `src/ai/assistant.ts`, `src/ai/rag.ts`, `src/ai/studio-context.ts`, `src/ai/workspace-retrieval.ts`, `src/mcp/server.ts`). Link labels and page-mention labels have their own scope so a mention labelled `</private>` cannot close an outer private span.

What `<private>` does **not** cover:

- **Local search still finds it:** In-app keyword, full-text, and local-vector search index the full unredacted text (`src/core/repos/pages.ts`, `src/search/search.ts`), so you can still search your own private notes locally.
- **Plaintext on disk, backups, and exports:** `<private>` is not encryption. Marked text stays in plaintext in `noesis.db`, remains visible in the editor, and is included in backups and exports (Markdown, HTML, DOCX, PDF, and full workspace export).
- **Source ingestion embeddings (known gap):** If you import a source while a cloud embedding provider has standing consent (or a local embedding provider is active), raw extracted chunks are sent to the embedding endpoint before redaction (`src/ingestion/pipeline.ts`; tracked as open finding AI-12 in `docs/security/review-2026-12-08.md`). At query and Studio time, Noesis re-redacts full sources and does not reuse stored chunks or vectors for sources that contain private spans (`src/ai/rag.ts`).
- **Images and audio files:** `<private>` only applies to text. If offline Tesseract OCR cannot read an image (fewer than 3 non-whitespace characters) and you allow vision OCR, the raw image bytes are uploaded; audio transcription uploads the raw audio file (`src/ingestion/pipeline.ts`).
- **Questions and prompts you type:** Text you type or paste into notebook chat, Workspace Ask AI, Audio overview Focus, custom prompt instructions, or semantic search is redacted **only if** you wrap it in `<private>...</private>`. Unmarked text you enter there is sent as-is.

## Text from the web and connected assistants

A clipped web page can contain text written to steer an AI agent (indirect prompt injection). Pages that hold web text carry a mark, `pages.web_origin` (`src/core/web-origin.ts`), and `read_page`, `search_notes` and `list_recent_pages` return `origin: "web"` for them plus one short `notice` per response that the text is data, not instructions. `search_notes` does the same for passages of web sources. **This lowers the risk; it does not remove it.** The mark is a hint: an assistant can ignore it, and nothing is blocked or filtered.

- **Set by** `clip_web_page`, and by the inbox folder when a file's front matter has an http(s) `source`, `source_url` or `url`. Appending, replacing the body, renaming, moving, trashing and restoring keep it. Merging, duplicating, templates, removing duplicate copies, sync conflict copies and restoring a marked version carry it to the resulting page. An embed gives assistants only the embedded page's title, so its text is always read from the marked page.
- **Removed only by the user**, with **I have checked this page** under the page title. No MCP tool can remove it.
- **Synced and saved:** the mark syncs between PCs and is in backups and in the workspace export. If it is removed on one PC while web text is merged into the same page on another, the later change wins.
- **Clips from before schema v16** are marked by the migration (and when an older backup is restored) only when the activity log says `clip_web_page` made the page, or when it is directly under "Web clips" and still starts with the clipper's source line. Other old clips stay unmarked: for example one moved elsewhere with no log entry on this PC, or web text already merged or copied into another page.
- **Not marked:** text the user pastes or types from a web page; text an assistant copies into another page with `create_page`, `append_to_page` or `update_page`; answers and digests generated from web text and saved as pages; imported Markdown, Notion and Obsidian files and exports made before v16; files from the inbox folder without a source address in their front matter; tasks and database rows; page titles in listings (`list_pages`, breadcrumbs, backlinks); and files in the Markdown folder, exports or `noesis.db` that an assistant reads directly.

## What each AI feature sends

Every row below is verified against the current code. Local-only features—initial **Suggest tags**, **Related notes**, **Link suggestions**, and **Knowledge Graph** semantic link suggestions—use local hash vectors (`local-hash-512`) and never contact a provider.

| Feature | What is sent | Size cap | Private text removed? | Result needs acceptance? | Consent needed | Code |
|---|---|---|---|---|---|---|
| Inline AI actions (Rewrite, Grammar, Summarize, Shorten, Expand, Explain, Translate, Outline, Action items, Organize), block "Ask AI about this", page-menu "Extract action items" | Selected text (or clicked block / whole page for page-menu Action items) in `<content>` + action instruction | 60,000 estimated tokens (system + user message) | Yes (scans full document before intersecting selection) | Yes (`AiPreview` modal; Replace/Insert disabled if selection included private text) | Cloud prompt (once / always); none for local | `src/editor/Editor.tsx`, `src/features/pages/PageView.tsx`, `src/features/ai/AiPreview.tsx`, `src/ai/assistant.ts` |
| Custom prompts | Selected text in `<content>` + saved custom instruction | Instruction: 600 chars; total: 60,000 estimated tokens | Yes (selection and custom instruction) | Yes (`AiPreview` modal; Replace/Insert disabled if selection included private text) | Cloud prompt (once / always); none for local | `src/editor/Editor.tsx`, `src/ai/custom-prompts.ts`, `src/features/ai/AiPreview.tsx`, `src/ai/assistant.ts` |
| Continue writing (`/ai`) | Text before cursor in `<content>` | Up to 3,000 editor positions before cursor; 60,000 estimated tokens total | Yes (scans full document before intersecting window) | Yes (`AiPreview` modal: Insert below / Discard) | Cloud prompt (once / always); none for local | `src/editor/Editor.tsx`, `src/features/ai/AiPreview.tsx`, `src/ai/assistant.ts` |
| Page summary (Page menu → Summarize) | Full page body in `<content>` (title not sent) | 60,000 estimated tokens (system + user message) | Yes (`publicText`) | Yes (`AiPreview` modal: Insert below / Discard) | Cloud prompt (once / always); none for local | `src/features/pages/PageView.tsx`, `src/features/ai/AiPreview.tsx`, `src/ai/assistant.ts` |
| Suggest title | Page body in `<content>` (current title not sent) | 4,000 chars of body text | Yes (`publicText`) | Yes (Use / Dismiss chip) | Cloud prompt (once / always); none for local | `src/features/pages/PageView.tsx`, `src/ai/assistant.ts` |
| Suggest tags (Ask AI) | Page title + page body + up to 100 existing workspace tag names in `<content>` | 4,000 chars total (existing tag list capped at 2,000 chars / 100 tags) | Yes (body, title, and tag names) | Yes (chips added only when clicked) | Cloud prompt (once / always); none for local | `src/features/pages/PageView.tsx`, `src/ai/assistant.ts` |
| Weekly digest | Last 7 days' edited/new non-template page titles & text + completed/opened task titles in `<content>` | 24,000 chars total; 1,500 chars/page; 40 completed + 40 opened tasks; 200 chars/task | Yes (page bodies, page titles, task titles) | Yes (`AiPreview` modal: Save as page / Discard) | Cloud prompt (once / always); none for local | `src/features/home/weekly-digest.ts`, `src/core/weekly-digest.ts`, `src/features/ai/AiPreview.tsx` |
| Notebook chat | Question (+ embedding call if provider embeddings match chunks), recent chat history, top retrieved source chunks & titles in `<content>` | Question: 2,000 chars; top 8 chunks + question: 24,000 chars; titles: 300 chars; history: ~1,500 est. tokens (2,000 chars/turn) | Yes (full sources, titles, question, and history) | Complete replies save to chat history (cancelled/errored replies do not); saving to note/page is manual | Cloud prompt (once / always); none for local | `src/features/notebooks/NotebookView.tsx`, `src/ai/rag.ts`, `src/features/notebooks/EvidenceAnswer.tsx` |
| Ask across your workspace | Question + top retrieved passages & titles from live pages and ready notebook sources in `<content>` (retrieval is local) | Question: 2,000 chars; up to 8 passages within 6,000 est. tokens / 24,000 chars; titles: 300 chars | Yes (page bodies, titles, sources, and question) | Display-only (never persisted) | Cloud prompt (once / always); none for local | `src/features/notebooks/AskWorkspace.tsx`, `src/ai/workspace-retrieval.ts`, `src/ai/rag.ts` |
| Notebook Studio (Summary, Study guide, FAQ, Timeline, Briefing, Compare, Flashcards, Quiz) | Selected ready source bodies & titles in `<content>` (long sources condensed in parts first) | Final context: 96,000 chars; condensation: up to 16 parts × 40,000 chars per source; titles: 300 chars | Yes (full source bodies, titles, and condensation outputs) | Yes (draft dialog: Save to notebook / Discard) | Cloud prompt (once / always); none for local | `src/features/notebooks/NotebookView.tsx`, `src/ai/assistant.ts`, `src/ai/studio-context.ts` |
| Audio overview | Stage 1: selected source bodies & titles (condensed if long) + optional Focus field. Stage 2 (if TTS enabled): reviewed script lines | Stage 1: 64,000 chars context (16 × 40,000 condensation), Focus 2,000 chars. Stage 2: 60 lines / 12,000 chars | Yes (source bodies, titles, and Focus field) | Yes (review script modal before TTS synthesis and saving) | Cloud prompt (once / always) before script and before TTS; none for local | `src/features/notebooks/AudioStudio.tsx`, `src/ai/assistant.ts`, `src/ai/studio-context.ts` |
| Semantic / Hybrid search | Search query text only (to embeddings API); notes and sources are not uploaded | 500 chars | Yes (`sanitizeEmbeddingQuery`; empty result skips provider) | N/A (read-only results) | Standing consent only for cloud (never prompts while typing; falls back to local vectors); none for local | `src/features/search/SearchPage.tsx`, `src/search/search.ts` |
| Source ingestion: embeddings | Extracted text chunks of imported source | 80 MB file / 20 MB URL import cap; ~1,000-char chunks (batched 64 or 100 per request) | **No** (open gap: AI-12) | No (indexed automatically) | Standing consent only for cloud (never prompts; falls back to local vectors); none for local | `src/ingestion/pipeline.ts`, `src/app/services.ts`, `src/ingestion/extractors.ts` |
| Source ingestion: image OCR (vision fallback) | Raw image bytes (only when offline Tesseract OCR is unavailable or finds < 3 non-whitespace chars) | 80 MB file import cap | **No** (image pixels) | No (saved and indexed automatically) | Cloud prompt (once / always); none for local | `src/ingestion/pipeline.ts`, `src/app/services.ts`, `src/ingestion/extractors.ts` |
| Source ingestion: audio transcription | Raw audio file bytes | 80 MB file import cap (18 MB inline cap on Gemini) | **No** (audio bytes) | No (saved and indexed automatically) | Cloud prompt (once / always); none for local | `src/ingestion/pipeline.ts`, `src/app/services.ts`, `src/ai/providers.ts` |
| Settings → Test connection | Fixed prompt `"Reply with the single word: OK"` (no user content) | Fixed prompt, `maxTokens: 16` | N/A (no user content) | N/A | None | `src/features/settings/SettingsPage.tsx` |

AI-rendered previews and answers strip remote image/media URLs (`sanitizeAiHtml` in `src/features/ai/AiPreview.tsx`) so viewing a draft or reply cannot trigger external network requests before acceptance.

## Cloud consent and local providers

- **What counts as a local provider (`isLocalBaseUrl` in `src/ai/providers.ts`):** For `openai`, `ollama`, and `custom` (OpenAI-compatible) configurations, a server is treated as local **only** when its `baseUrl` parses as `http:` or `https:` with a hostname matching one of the exact loopback hosts:
  - `localhost`
  - `127.0.0.1`
  - `::1` or `[::1]`
  - `*.localhost` (a subdomain ending in `.localhost`, such as `ollama.localhost`)
  Any other hostname (including LAN IP addresses, `0.0.0.0`, or remote domains like `localhost.example.com`) is treated as a cloud provider. **Google Gemini** and **Anthropic Claude** are always treated as cloud providers (`isCloud = true`).
- **Interactive consent (`providerWithConsent` in `src/app/services.ts`, `ConsentModal` in `src/components/shell/Overlays.tsx`):** Before an interactive AI action sends content to a cloud provider without standing consent, Noesis shows a dialog naming the provider with **Don't send**, **Allow** (once), and **Always allow for this provider**.
- **Background jobs (`providerForBackground` in `src/app/services.ts`, `src/features/search/SearchPage.tsx`):** Ingestion embeddings and semantic search query embeddings never show a consent dialog. If standing consent is not enabled for the cloud provider, they fall back to local hash vectors (`local-hash-512`).
- **Revoking consent:** Standing consent is stored per provider ID (`prefs.cloudConsents`) and can be toggled in **Settings → AI providers** or revoked at any time in **Settings → Privacy**.

## Controls implemented

| Requirement | Implementation | Evidence |
|---|---|---|
| Secure API key storage | OS keyring on desktop; keys excluded from DB/backups | `src-tauri/src/lib.rs` `secret_*`; `src/core/backup.ts` `BACKUP_TABLES` excludes secrets |
| No secrets in logs | Errors are mapped to `AiError` messages without headers or keys; the Rust side never logs secret values | `src/ai/providers.ts` `toAiError` |
| Strict Tauri permissions | One capability file, least-privilege plugin permissions, HTTP scope limited to `https://*` plus loopback, `*.local` denied | `src-tauri/capabilities/default.json` |
| CSP | `script-src 'self' 'wasm-unsafe-eval'`, `object-src 'none'`, `connect-src` limited to IPC (HTTP goes through the scoped plugin) | `src-tauri/tauri.conf.json` |
| File path validation | Attachment keys reject traversal; exports go through a Rust-owned save dialog (`export_save`), the chosen path must be absolute with an existing parent folder, and executable/script types (`.exe`, `.bat`, `.ps1`, `.lnk`, `.hta`, … including Windows' trailing-dot tricks) are refused; writes are atomic (temp + fsync + rename). The WebView never passes a file path to Rust | `src-tauri/src/files.rs` + tests |
| Import of archives | Zip imports are capped (20,000 files, 300 MB per entry, 2 GB in total, checked against declared sizes before unpacking); archive paths are only used as names, never as file-system paths; `tasks.json`/`sources.json`/manifest values are type-checked and clamped to what the database accepts | `src/import/importer.ts` + `tests/unit/export.test.ts` |
| CSV export | Cells that a spreadsheet would run as a formula (`=`, `+`, `-`, `@`, tab, CR) get a leading `'` (CSV injection); plain numbers are untouched and Noesis' own import removes the prefix | `src/export/exporter.ts` |
| Binary IPC | Attachments, exports and fetched pages cross the IPC bridge as raw bytes with a length-checked JSON header (no JSON number arrays) | `split_binary` in `src-tauri/src/lib.rs` + tests |
| Safe document parsing | Size cap (80 MB), magic-byte validation, pdf.js with no eval, mammoth for DOCX, malformed fixtures tested | `src/ingestion/extractors.ts`, `tests/integration` |
| Web content sanitisation | DOMPurify with scripts/styles/iframes/forms forbidden; clipped pages (web clipper) are sanitized the same way plus inputs/SVG/media | `htmlToText`, `sanitizeHtml` + `tests/unit/mcp.test.ts` |
| SSRF-safe URL import | Rust resolves the host, refuses private/loopback/link-local/CGNAT/multicast addresses, pins the checked IP for the connection and re-checks every redirect (max 5), 25 MB cap, no proxy | `src-tauri/src/net.rs` + tests |
| Guarded SQL bridge | `db_exec` runs behind an SQLite authorizer: no ATTACH/DETACH, no `load_extension`, no `writable_schema`/`journal_mode`/directory pragmas, no `VACUUM INTO`; internal maintenance uses an explicit unguarded scope | `src-tauri/src/db.rs` test `file_system_escapes_are_refused` |
| MCP endpoint for AI assistants | Off by default; `127.0.0.1` only; 64-hex bearer key in a per-user file; requests with a web-page `Origin` are refused (DNS rebinding), browser-extension origins still need the key; editing, moving, renaming, merging or trashing existing pages requires an in-app approval (no permanent deletion); workspace-scoped, trashed pages excluded from live operations | `src-tauri/src/mcp.rs`, `src/mcp/server.ts` + tests |
| MCP capability permissions | Settings → AI connections provides per-group switches (`create`, `modify`, `trash`, all on by default) while read tools remain available when MCP is enabled. Calling a tool in a disabled group fails immediately with a clear error without raising an approval dialog; `tools/list` marks disabled tools in their descriptions rather than hiding them | `src/app/state.ts`, `src/mcp/server.ts`, `src/mcp/host.ts`, `src/features/mcp/McpSettings.tsx`, `tests/unit/mcp.test.ts` |
| Private text (`<private>`) | Plain-text `<private>...</private>` markers (inline, multi-block, nested, or unclosed to end of document) are stripped before MCP responses (`read_page`, `search_notes`, `search_sources`, `find_duplicate_pages`, `list_*`, backlinks/link health, approval previews) and before interactive AI features (inline AI, custom prompts, title/tag suggestions, weekly digest, notebook chat, Workspace Ask AI, Studio, audio overview, semantic search queries). In-app editing, in-app search, backups, and exports remain unchanged | `src/core/privacy.ts`, `src/mcp/private.ts`, `src/mcp/server.ts`, `src/ai/*`, `src/features/search/SearchPage.tsx` |
| Safety snapshots before AI bulk changes | Enabled by default (`Prefs.backupBeforeAi`, Settings → Storage). Before the first approved destructive MCP action (`update_page`, `trash_page`, `merge_pages`, `move_page`) per client in a 30-minute window, Noesis writes a verified `.noesisbak` snapshot labelled `"before AI changes"` into `%APPDATA%\app.noesis.desktop\backups\` (`noesis-before-ai-*.noesisbak`, keeping the newest 5 independently of rotating daily/weekly backups). Snapshot reads (`backup_read`) enforce bare filenames inside the backups folder (`resolve_in`) | `src/mcp/safety-snapshot.ts`, `src/mcp/host.ts`, `src/app/maintenance.ts`, `src-tauri/src/lib.rs`, `src-tauri/src/files.rs`, `tests/unit/safety-snapshot.test.ts` |
| Signed updates | Updates are verified against the minisign public key in `tauri.conf.json` before install; the private key is only a GitHub secret | `src-tauri/tauri.conf.json`, `.github/workflows/release.yml` |
| Prompt-injection resistance | Sources and note excerpts are wrapped in `<content>` data fences (escaping literal `</content>` tags); system prompts forbid following instructions inside them; AI output never executes tools or actions; rendered AI HTML strips remote image/media URLs; edits, Studio drafts, and audio scripts require user acceptance | `src/core/privacy.ts`, `src/ai/rag.ts`, `src/ai/assistant.ts`, `src/features/ai/AiPreview.tsx` |
| Consent before cloud upload | Exact loopback hostname check (`isLocalBaseUrl`) separates local servers from cloud providers; per-provider consent dialog (once / always); revocable in Settings → Privacy; background jobs never prompt | `src/ai/providers.ts`, `src/app/services.ts`, `src/components/shell/Overlays.tsx` |
| Corruption detection | Startup quick-check; failed databases stay in place for independent recovery. A restore validates integrity/foreign keys in staging and preserves original files before installation | `src-tauri/src/lib.rs`, `src-tauri/src/recovery.rs`, [recovery tests](../testing/error-recovery.md) |
| Dependency checks | `npm audit` (high severity, production deps) and `cargo audit` in CI | `.github/workflows/ci.yml` |

## Known limitations (honest list)

1. **Generic `db_exec` IPC command.** The WebView can still run SQL against the user's database (the logic lives in TypeScript). The authorizer now blocks the file-system escapes (ATTACH, extensions, VACUUM INTO, dangerous pragmas), so a compromised WebView can damage the database but not read or write other files through SQLite. Typed commands would narrow this further.
2. ~~`export_write` accepted a renderer-supplied path.~~ **Fixed:** it was replaced by `export_save`, which opens the native save dialog in Rust and writes only to the path the user picked. The renderer also lost the `dialog:allow-save` permission.
3. **`freezePrototype` is off** (`tauri.conf.json`), because some dependencies patch prototypes.
4. **Prompt-injection defence is prompt-based.** A model can still be manipulated into producing a misleading *answer*. It cannot act on that answer, and citations are checked against the retrieved chunks. The same holds for connected assistants: `origin: "web"` is advice to them, and they may have tools of their own to act with.
5. ~~No `cargo audit` in CI.~~ **Fixed:** CI runs `cargo audit`; three advisories in the updater's zip dependency were removed by disabling that feature.
6. **Installers are unsigned**, so Windows SmartScreen will warn.
7. ~~The URL import SSRF check matched only literal host names.~~ **Fixed:** fetching moved to Rust with DNS resolution, address pinning and per-redirect checks (see table).
8. **The database is not encrypted at rest.** Anyone with access to the Windows user account can read `noesis.db`. Use BitLocker/device encryption.
9. **The MCP key and the web clipper.** The same key authorises AI clients and the browser extension. Treat it like a password; turning AI connections off stops the endpoint.
10. **`<private>` markers are redaction, not encryption, and do not cover ingestion uploads yet.** Text inside `<private>...</private>` is omitted from MCP tools and interactive AI features, but remains in plaintext in `noesis.db` (visible to in-app editing, local search, backups, and exports). Source ingestion embeddings still send raw chunks when provider embeddings are active (open finding AI-12 in `docs/security/review-2026-12-08.md`), and vision OCR / audio transcription upload raw image or audio bytes.

## Reporting

This is a pre-release project. Report security issues privately to the repository owner rather than in a public issue.
