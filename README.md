<div align="center">
  <img src="public/icon.svg" width="76" height="76" alt="Noesis logo" />
  <h1>Noesis</h1>
  <p><strong>Your notes. Your sources. A clearer picture.</strong></p>
  <p>A local-first desktop workspace for writing, research and connected thinking.</p>
  <p>
    <a href="https://github.com/Bluetwinklez/noesis/releases/latest"><img src="https://img.shields.io/github/v/release/Bluetwinklez/noesis?label=latest&color=5B5BD6" alt="Latest release" /></a>
    <a href="https://github.com/Bluetwinklez/noesis/actions/workflows/ci.yml"><img src="https://github.com/Bluetwinklez/noesis/actions/workflows/ci.yml/badge.svg" alt="CI status" /></a>
    <img src="https://img.shields.io/badge/platform-Windows%2010%20%2F%2011-0078D4" alt="Windows 10 and 11" />
    <img src="https://img.shields.io/badge/status-early%20preview-D99B32" alt="Early preview" />
    <img src="https://img.shields.io/badge/built%20with-Tauri%202-24C8D8" alt="Built with Tauri 2" />
  </p>
  <p><a href="https://github.com/Bluetwinklez/noesis/releases/latest"><strong>Download for Windows</strong></a> · <a href="#get-started">Get started</a> · <a href="#connect-your-ai-assistants-mcp">Connect AI assistants</a> · <a href="#türkçe">Türkçe</a> · <a href="docs/implementation-status.md">Project status</a></p>
</div>

![Noesis block editor with nested pages, a checklist, callout and math formula](docs/images/editor.png)

Noesis brings block-based notes and source-grounded research into one application. Organize a project, collect its documents, ask questions with navigable citations, and turn the results into notes you can keep editing.

Your workspace lives on your computer. Notes, databases, tasks and local search work without an account, an AI key or an internet connection. Cloud AI is optional and requires your consent.

> **Early preview.** Windows installers are unsigned. AI integrations are covered by mock-provider tests; compatibility with live APIs is not yet verified. See [known limitations](#known-limitations) before relying on this preview for important work.

## What you can do

| Write and organize | Research and understand |
| --- | --- |
| Rich-text blocks, slash commands, Markdown paste, drag handles, live page embeds and block references | Collect PDFs, DOCX, Markdown, text, HTML, CSV and web sources |
| Nested pages, workspaces, daily notes, tabs/split view, tags (with offline suggestions), backlinks and a local graph per page | Select the sources each notebook should use |
| Columns, tables, code, math, diagrams (Mermaid), footnotes, checklists, callouts, images and attachments | Ask questions with streamed answers and source references |
| Autosave, page history, trash and restore, page locks and aliases, comments on text | Generate summaries, study guides, mind maps, spaced-repetition flashcards, quizzes and weekly digests |
| Databases with table, board, calendar, timeline, list, gallery and chart views | Preview AI writing changes and custom AI prompts before applying them |
| Two-way relations, rollups, formulas, buttons, simple automations and a form for adding entries | Read images and scanned PDFs with offline OCR (English, Turkish) |
| Tasks, recurring reminders, search, a knowledge graph and canvases of linked cards | Create audio overviews with a supported provider |
| Quick capture from anywhere (`Ctrl+Shift+Space`, tray icon) | Clip web pages from Chrome, Edge or Firefox |
| Import Notion exports and Obsidian vaults | Let Claude, Cursor & co. use your notes through MCP |
| Export pages to PDF, Word, Markdown and HTML, or present them as slides | Four visual themes and eight colour palettes, each in light and dark |

### A research desk for your own sources

![Noesis research notebook with its selected source, chat and studio panels](docs/images/research.png)

Import documents, review extracted text, then choose which sources a notebook can use. Retrieved passages retain source, page and text-location information. Citation markers are checked against retrieved passages, and clicking a reference opens the relevant source excerpt. A valid reference does not guarantee that the model interpreted it correctly; review the evidence when accuracy matters.

### Structure that fits your work

![Noesis reading database displayed as a Kanban board](docs/images/database.png)

Save any page as a template; `{{date}}`, `{{date:DD.MM.YYYY}}`, `{{time}}`, `{{weekday}}`, `{{title}}` and `{{week}}` are filled in when you create a page or a daily note from it.

Track projects and reading lists with typed properties, filters, sorting, grouping and saved views. Link databases with two-way relations and summarise linked rows with rollups (count, sum, average, min/max, percent done). Use recurring tasks and subtasks alongside the notes that give them context.

![Noesis reading list on a timeline: one bar per book on its date](docs/images/timeline.png)

The **timeline** view places rows on their dates; drag a bar to move it, or drag its right edge to set an end date.

### Capture first, organise later

![Noesis quick note window over the app](docs/images/quick-capture.png)

Press **`Ctrl+Shift+Space`** anywhere in Windows (or use the tray icon) to jot something down. Markdown works, `Ctrl+Enter` saves, and the note lands on your **Inbox** page. From the browser, the **web clipper** extension saves a whole article or just your selection to **Web clips**, with a link back to the source.

Moving in? **Settings → Storage & backups → Import…** reads a Notion export (pages, links, databases from CSV) or an Obsidian vault. Pages export to **PDF**, **Word**, Markdown and HTML, and **Export all…** saves the whole workspace (pages as Markdown folders, databases as CSV, images and files, tasks and sources) as one open `.zip`. Import that zip on another computer to move everything over. To keep a **live Markdown copy** of the workspace for Obsidian, search tools or backups, pick a folder in **Settings → Markdown folder**: every page is written as a `.md` file (sub-pages in folders) and updated every minute. The copy is one-way; Noesis stays the original. The other way round, **Settings → Inbox folder** (desktop, off by default) turns every `.md` file you drop into a folder into a new note and moves the file to `Noesis processed`.

### Connect your AI assistants (MCP)

Turn on **Settings → AI connections** and click **Connect** next to Claude Desktop, Cursor, Windsurf or LM Studio; Noesis writes their configuration for you (with a backup) and starts automatically when they need it. For Claude Code, copy the one-line command shown there.

Assistants can search notes and sources (with compact index results, bounded snippets, subtree/kind/date filters and recency sorting), browse recent pages and page outline trees, list and read pages in layers (heading outlines, individual sections, or paged chunks), inspect backlinks, check link health (broken internal links and orphan pages), get one overview of what needs care (`get_maintenance_report`, see [Note maintenance](docs/note-maintenance.md)), browse the trash, find duplicate pages, create pages and tasks, restore trashed pages, and reorganise existing pages (move, rename, edit, append, merge or move to trash). Text wrapped in `<private>...</private>` is omitted from MCP responses while staying visible in the app. You can toggle `create`, `modify` and `trash` capability groups in **Settings → AI connections**; changing, moving, renaming, merging or trashing an existing page always needs your approval in a dialog, and pages are never permanently deleted through MCP. The endpoint listens only on `127.0.0.1`, requires a key and refuses web pages. On machines where unsigned `noesis.exe` cannot start, the standalone [Node MCP sidecar](docs/mcp-node-sidecar.md) serves the same tools over stdio on `node:sqlite`. For Claude Code and Codex, the [Noesis agent skill](extensions/agent-skill/README.md) teaches assistants search, layered reading, tagging and approval rules.

- **Read-only tools:** `search_notes`, `list_pages`, `list_tags`, `suggest_tags`, `list_recent_pages`, `get_page_outline_tree`, `read_page`, `get_backlinks`, `check_links`, `get_maintenance_report`, `list_trash`, `find_duplicate_pages`, `list_tasks`, `list_sources`, `search_sources`
- **Additive tools (in-app notice, no approval dialog):** `create_page`, `clip_web_page`, `create_task`, `restore_page`
- **Page-modifying tools (approval dialog required):** `append_to_page`, `update_page`, `move_page`, `rename_page`, `set_page_tags`, `merge_pages`, `trash_page`

`read_page` includes tag names; `list_pages` and `search_notes` accept a `tag` name filter.
Tag edits preview additions, removals and newly created tags, and apply in one transaction after approval;
no-op edits need no dialog. Tag suggestions use public text only.

### Always up to date

Installed copies check for updates in the background and install them when you close the app (or right away from the banner). Every change merged to `main` produces a signed build. You can turn this off in **Settings → Updates**.

### Make it yours

![Noesis appearance settings with eight colour palettes, Nord selected in dark mode](docs/images/palettes.png)

Four whole-interface themes (Classic Noesis, Pastel Library, Kawaii Retro, Sherwood) and eight colour palettes (Paper, Slate, Nord, Solarized, Forest, Rosé, Midnight, High contrast), each with a light and a dark version, plus accent colours, interface size and reduced animations. The editor has its own settings: font (sans, serif, monospace), text size, line spacing, page width, spell check and word count. Choose whether Noesis opens on Home or on the last page, and on which day weeks start in calendars and timelines.

<details>
  <summary><strong>See dark mode</strong></summary>

![Noesis database in dark mode](docs/images/dark-mode.png)

</details>

*Screenshots show the real application in browser-preview mode with its built-in sample workspace. The Windows application uses the same interface in a native Tauri shell.*

## Download and install

1. Open the [latest release](https://github.com/Bluetwinklez/noesis/releases/latest).
2. Download **`Noesis_<version>_x64-setup.exe`** for a normal per-user installation. MSI packages (English and Turkish) are also provided for managed deployment. The **`noesis-web-clipper.zip`** asset is the browser extension ([install steps](extensions/web-clipper/README.md)).
3. Optionally compare the file's SHA-256 hash with `SHA256SUMS.txt` from the same release:

   ```powershell
   Get-FileHash .\Noesis_<version>_x64-setup.exe -Algorithm SHA256
   ```

4. Run the installer and complete onboarding. You can skip AI setup and start with sample content.

**Requirements:** Windows 10 or 11, x64. The installer can download Microsoft WebView2 if it is missing. Installers are **not code-signed** (no Windows publisher certificate) and may trigger SmartScreen warnings or be blocked by device policy. Updates *are* signed with the project's update key and verified before installing.

**Backups:** besides manual backups and **Export all**, the desktop app can back up automatically (daily or weekly) into its data folder and keep the newest 3–30 copies (**Settings → Storage & backups**). It also keeps separate "before AI changes" safety snapshots before destructive MCP writes and "before update" backups taken before migrations when the app version or schema changes (newest 5 each). The trash can also empty itself after 7, 30 or 90 days.

**Updates:** from v0.1.3 on, Noesis updates itself. It checks shortly after start and every few hours, downloads in the background and installs when you close it (or immediately from the banner). Coming from **v0.1.0**? That version has no updater: install the latest release once over it; your workspace is kept.

Uninstall through **Settings → Apps → Installed apps → Noesis**. Workspace data is kept in `%APPDATA%\app.noesis.desktop`. Export a backup before changing your installation.

## Get started

1. **Make a workspace.** Choose a theme and create your first page. Sample content is optional.
2. **Capture an idea.** Use `/` to insert a block and `@` to mention another page.
3. **Bring in sources.** Open Sources, import documents, and check the extraction status.
4. **Open a research notebook.** Select its sources. To ask AI questions, configure a provider in Settings.
5. **Keep the useful parts.** Review citations and save generated material as editable notes.
6. **Back up your work.** Use Settings → Storage & backups to export a `.noesisbak` archive.

### AI, on your terms

Noesis includes adapters for OpenAI, Gemini, Anthropic, Ollama and OpenAI-compatible servers. Capabilities vary by provider and model. API usage may carry provider charges.

- **Cloud:** the application requests permission before sending content. Desktop API keys use Windows Credential Manager.
- **Local:** use an Ollama or compatible server on your computer. Offline semantic search also has a lightweight local-vector fallback.
- **Try without a key:** run `node scripts/mock-ai-server.mjs 11435`, choose an OpenAI-compatible server at `http://127.0.0.1:11435/v1`, and enter `test-key`. This produces deterministic test responses, not real AI reasoning.

See [AI configuration](docs/ai-configuration.md) and [privacy & security](docs/security/privacy-security.md).

### Keyboard shortcuts

| Shortcut | Action |
| --- | --- |
| `Ctrl+K` | Search or run a command |
| `Ctrl+Shift+Space` | Quick note (system-wide in the desktop app) |
| `Ctrl+Alt+N` | Create a page |
| `Ctrl+Alt+D` | Open or create today's daily note |
| `Ctrl+Alt+F` | Insert a footnote |
| `Ctrl+Shift+F` | Open search |
| `Ctrl+,` | Open settings |
| `Ctrl+\` | Toggle the sidebar |
| `Ctrl+Shift+L` | Toggle light/dark appearance |
| `Alt+←` / `Alt+→` | Navigate back/forward |

App-wide shortcuts can be changed or turned off in **Settings → Keyboard shortcuts**, and there are optional shortcuts for the graph, tasks and notes.

## Run from source

Install **Node.js 24**, Rust stable, and the [Tauri platform prerequisites](https://v2.tauri.app/start/prerequisites/). Windows builds need the Visual Studio C++ Build Tools and WebView2.

```bash
git clone https://github.com/Bluetwinklez/noesis.git
cd noesis
npm ci
npm run dev          # Browser preview: http://localhost:1420
npx tauri dev        # Native desktop application
```

The browser preview uses SQLite WASM and IndexedDB. It is intended for development; its API-key storage does not provide the protection of Windows Credential Manager. Use test keys in the preview.

```bash
npm run typecheck    # TypeScript checks
npm test            # Unit and integration tests
npm run e2e         # Browser workflows (Edge by default)
npm run build       # Production frontend
cd src-tauri
cargo test --locked # Native backend tests; build the frontend first
cd ..
npx tauri build     # Windows NSIS and MSI installers
```

For Chromium instead of Edge, run `npx playwright install chromium` and set `PW_CHANNEL=chromium`. [Testing documentation](docs/testing/README.md) explains each check. `npm run screenshots` regenerates the README images from sample data.

## Reliability and release checks

The release workflow checks TypeScript, unit/integration tests, browser workflows and production dependencies. A Windows runner then executes Rust tests, builds NSIS/MSI installers, installs the NSIS package, launches the app, checks database creation and uninstalls it. Published assets include SHA-256 checksums.

Backup creation uses a consistent database snapshot and refuses to silently omit missing attachments. Restore validates manifest versions, table counts and attachment checksums before replacing data. Cancelling the safety-backup dialog also cancels the restore.

These checks are useful evidence, not a claim that every device or live AI provider has been tested. The [implementation status](docs/implementation-status.md) keeps that distinction explicit.

## Known limitations

- Preview software; installers are not code-signed (needs a purchased certificate).
- Live AI provider compatibility, transcription and speech quality still need real-provider verification. OCR runs offline (Tesseract); accuracy on poor scans is limited.
- Sync covers text, databases and tasks, not attached files, and has not been tried on real devices much; the [sync server](docs/sync-relay.md) is new and must be deployed by whoever builds the app. No database encryption at rest or YouTube transcript import.
- Local hashed vectors are a fallback, not a replacement for a trained embedding model (use Ollama or a cloud provider for real semantic search).
- Direct PDF export embeds Roboto: emoji and CJK characters are dropped (use **Print…** for those).
- The web clipper is installed in developer mode; it is not in the Chrome/Firefox stores yet.
- Notifications require the app to be running. Very large graphs and source collections need further performance testing.
- Database IPC still accepts SQL strings (guarded by an SQLite authorizer); see [security notes](docs/security/privacy-security.md).
- English and Turkish interfaces are available. Repository documentation is maintained in English, with a short [Turkish summary](#türkçe).

## Roadmap

- [x] Offline OCR, signed auto-updates, SSRF-safe fetching and a guarded SQL bridge.
- [x] Direct PDF/DOCX export, timeline view, two-way relations and rollups, Notion/Obsidian import.
- [x] Web clipper, quick capture, MCP connection for AI assistants, colour palettes.
- [ ] Verify live provider chat, embeddings, transcription and audio.
- [ ] Add a trained local embedding model.
- [ ] Code signing certificate; publish the clipper to browser stores.
- [ ] Replace the SQL bridge with typed native commands; optional database encryption.
- [ ] User-controlled synchronization; improve large-graph performance with recorded benchmarks.

## Documentation and contributing

[Architecture](docs/architecture/README.md) · [Database schema](docs/architecture/database-schema.md) · [AI setup](docs/ai-configuration.md) · [Node MCP sidecar](docs/mcp-node-sidecar.md) · [Security](docs/security/privacy-security.md) · [Testing](docs/testing/README.md) · [Benchmarks](docs/testing/benchmarks.md) · [Research](docs/research/README.md) · [Releasing](docs/releases/README.md) · [Web clipper](extensions/web-clipper/README.md) · [All releases](https://github.com/Bluetwinklez/noesis/releases)

Found a bug? [Open an issue](https://github.com/Bluetwinklez/noesis/issues/new) with reproduction steps, your OS, app version and relevant redacted diagnostics. Never include API keys or private source documents. For code contributions, start with [CONTRIBUTING.md](CONTRIBUTING.md).

Noesis is an independent implementation inspired by publicly documented workspace and research concepts. It is not affiliated with Notion or Google NotebookLM and includes no proprietary code, branding or private APIs from either product.

## Türkçe

Noesis; notlarınızı, veritabanlarınızı ve kaynak belgelerinizi tek bir yerde toplayan, **bilgisayarınızda çalışan** bir masaüstü uygulamasıdır. Hesap, internet veya yapay zekâ anahtarı olmadan çalışır; bulut yapay zekâ isteğe bağlıdır ve her zaman onayınızı ister. Arayüz Türkçe ve İngilizce'dir.

- **İndir:** [son sürüm](https://github.com/Bluetwinklez/noesis/releases/latest) → `Noesis_<sürüm>_x64-setup.exe`. Windows “bilinmeyen yayıncı” uyarısı verirse *Ek bilgi → Yine de çalıştır* deyin (kod imzalama sertifikası henüz yok).
- **Güncelleme:** v0.1.3'ten itibaren uygulama kendini günceller; uygulamayı kapattığınızda kurulur. v0.1.0 kullanıyorsanız son sürümü bir kez elle üzerine kurun, verileriniz korunur.
- **Neler var:** bloklu editör, iç içe sayfalar, günlük notlar, sekmeler/bölünmüş görünüm, veritabanları (tablo, pano, takvim, zaman çizelgesi; iki yönlü ilişki ve toplama), görevler, bilgi grafiği, kaynaklara dayalı yapay zekâ defterleri, aralıklı tekrar kartları, haftalık özet, çevrimdışı OCR (Türkçe dahil), PDF/Word dışa aktarma, Notion/Obsidian içe aktarma, 4 görsel tema ve 8 renk paleti.
- **Başka bilgisayara taşıma:** *Ayarlar → Depolama ve yedekler → Tümünü dışa aktar…* her şeyi tek bir `.zip`'e koyar (sayfalar Markdown, veritabanları CSV, resimler, görevler, kaynaklar). Diğer bilgisayarda *İçe aktar…* ile o zip'i seçin.
- **Otomatik yedek:** *Ayarlar → Depolama ve yedekler → Otomatik yedekleme* (günlük/haftalık, son 3–30 yedek saklanır).
- **Hızlı not:** Windows'un herhangi bir yerinde `Ctrl+Shift+Space`. **Web kırpıcı** eklentisi ile tarayıcıdan sayfa kaydedin.
- **Yapay zekâ asistanları:** *Ayarlar → AI bağlantıları* bölümünden Claude Desktop, Cursor, Windsurf veya LM Studio'ya tek tıkla bağlayın; mevcut bir sayfanın değiştirilmesi her zaman onayınızı gerektirir.
- Hata bildirmek için [issue açın](https://github.com/Bluetwinklez/noesis/issues/new); API anahtarı veya özel belge paylaşmayın.

[Security policy](SECURITY.md) · [Repository security audit](SECURITY_AUDIT.md)
