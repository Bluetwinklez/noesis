# Feature comparison: Noesis and the tools it stands in for

Last checked against the code: 2026-12-21 (`main` after #119).

Noesis combines a block editor with databases (the Notion use case), a linked local knowledge base (the Obsidian use case) and source-grounded research notebooks (the NotebookLM use case). This table compares features by **what Noesis's code actually does**, not by marketing claims. Features of the other products are described in our own words from their public documentation; Noesis contains no code, assets or wording from them.

Legend: ✅ Noesis has it · 🟡 partial · ❌ missing · ➕ Noesis goes further · ⛔ out of scope (would need someone else's private API, a hosted service, or copying another product)

## Pages and the editor (compared with Notion and Obsidian)

| Feature | Noesis | Notes |
| --- | --- | --- |
| Rich-text blocks, slash menu, drag handles | ✅ | `src/editor/Editor.tsx` (TipTap) |
| Headings, lists, to-dos, quotes, callouts, dividers | ✅ | |
| Toggle blocks | ✅ | `Details` extension |
| Tables | ✅ | Resizable columns |
| Code blocks with syntax highlighting | ✅ | lowlight |
| Math (block and inline) | ✅ | KaTeX |
| Images, file attachments, web bookmarks | ✅ | Attachments live in the local blob store |
| Table of contents block | ✅ | |
| Nested pages, sub-page blocks, `@` page mentions | ✅ | |
| Page icon and cover | ✅ | |
| Templates (save page as template, new page from template, daily-note template) | ✅ | With variables: `{{date}}`, `{{date:FORMAT}}`, `{{title}}`, `{{week}}`… (#102) |
| Page history, trash and restore | ✅ | Trash can empty itself after 7/30/90 days ➕ |
| Favorites, tabs and split view | ✅ | |
| Markdown paste and Markdown export | ✅ | |
| Embedded (transcluded) page, synced content | ✅ | **Embed page** block shows another page live (#98); a single block can be embedded too (#110) |
| Diagrams as text (flowcharts, sequence diagrams) | ✅ | Mermaid **Diagram** block (#100) |
| Footnotes | ✅ | Real Word footnotes on export (#103) ➕ |
| Multi-column layout | ✅ | **Columns** block with 2–4 columns; stacks on narrow windows (#111) |
| Comments and discussions on blocks | 🟡 | Comments on a selected text range, resolvable and kept with the page; no block-level or threaded discussions. Comments also go into Word export (#112, #115) |
| Page lock (read-only) | ✅ | Locked pages open read-only; toggle in the page menu (#108) |
| Real-time multi-user editing, guests, permissions | ⛔ | Needs a hosted service; Noesis syncs your own PCs instead |
| Publish to the web as a public site | ⛔ hosted / 🟡 | HTML export exists; no hosting |

## Databases (compared with Notion)

| Feature | Noesis | Notes |
| --- | --- | --- |
| Typed properties (text, number, select, multi-select, date, checkbox, URL…) | ✅ | |
| Table, board, calendar, timeline, list and gallery views | ✅ | |
| Filters, sorting, grouping, saved views | ✅ | |
| Two-way relations and rollups | ✅ | |
| Formulas | ✅ | `src/core/formula.ts` |
| Rows open as full pages | ✅ | |
| CSV import (Notion export) and CSV export | ✅ | |
| Chart view | ✅ | Bar, horizontal bar, line, donut (#101) |
| Form view for adding rows | ✅ | Add-row form opened from the database (a dialog, not a saved view type) (#109) |
| Database automations and buttons | ✅ | **Button** property (set values, stamp today's date, open a URL) and per-database **Automations…** ("when a property changes (to a value), set …"); no time-based or cross-database automations |

## Knowledge base (compared with Obsidian)

| Feature | Noesis | Notes |
| --- | --- | --- |
| Backlinks | ✅ | |
| Unlinked mentions with one-click linking | ✅ | `src/core/link-suggestions.ts` |
| Graph view, with neighbours highlighted on hover/select | ✅ | Also a 3D graph ➕ |
| Local graph of one page | ✅ | Under each page's backlinks (#106) |
| Daily notes with a calendar | ✅ | |
| Tags with offline suggestions | ✅ | |
| Quick switcher / command palette (`Ctrl+K`) | ✅ | |
| Link health (broken links, orphan pages), duplicate finder | ✅ ➕ | |
| Import an Obsidian vault | ✅ | |
| Works offline, data stays on your PC | ✅ | SQLite in the app data folder rather than plain `.md` files 🟡 |
| Plain Markdown folder as the live storage | 🟡 | One-way copy: Settings → Markdown folder keeps a live `.md` mirror of the workspace (front matter with `noesis-id`, sub-pages in folders) for Obsidian, grep and backups; edits in the folder are not read back |
| Sync between your own devices | ✅ | End-to-end encrypted, no account: scan a QR code or type 24 words ([own sync server](sync-relay.md)), or use a shared folder ➕ |
| Canvas (free-form board of cards and links) | ✅ | **Canvas** block; imports/exports JSON Canvas `.canvas` files (#104) |
| Page embeds (`![[page]]`) and block references | ✅ | Page embeds (#98); block links and block embeds (**Copy link to block**, **Copy block embed**) (#110) |
| Page aliases | ✅ | Other names for a page, found by search, @ mentions and link suggestions (#108) |
| Custom hotkeys | 🟡 | Settings → hotkeys lets you rebind the main actions (#113); quick capture (`Ctrl+Shift+Space`) stays fixed |
| Community plugins | ❌ | MCP connection lets external AI tools read and write notes ➕ |
| Slides from a note | ✅ | **Present as slides** (#105) |

## Research notebooks (compared with NotebookLM)

| Feature | Noesis | Notes |
| --- | --- | --- |
| Sources: PDF, DOCX, Markdown, text, HTML, CSV, web pages | ✅ | |
| Scanned PDFs and images (OCR) | ✅ | Offline, English and Turkish ➕ |
| Choose which sources each notebook uses | ✅ | |
| Answers with checked, clickable citations | ✅ | |
| Summary, study guide, FAQ, timeline, briefing, comparison | ✅ | |
| Flashcards and quizzes | ✅ | With spaced repetition ➕ |
| Audio overview | ✅ | Needs a supported provider |
| Save answers as editable notes | ✅ | |
| Ask across the whole workspace (notes + sources) | ✅ | |
| Works with local models (Ollama) or no AI at all | ✅ ➕ | |
| Mind map of a notebook's sources | ✅ | Foldable, with clickable citations and SVG export (#99) |
| Video overview | ⛔ | Needs a video generation service |
| Discover sources by web search | ⛔ | Needs a search API; the web clipper covers manual collection |
| Share a notebook with other people | ⛔ | Hosted service |

## Everything else Noesis replaces

| Feature | Noesis | Notes |
| --- | --- | --- |
| Tasks with recurring reminders and subtasks | ✅ | |
| Quick capture from anywhere (`Ctrl+Shift+Space`, tray) | ✅ | |
| Web clipper (Chrome, Edge, Firefox) | ✅ | Developer-mode install |
| Weekly AI digest | ✅ ➕ | |
| Export to PDF, Word, Markdown, HTML; whole-workspace zip | ✅ | |
| Automatic backups and pre-update backups | ✅ ➕ | |
| Signed automatic updates | ✅ | Also installed and updated by Lantern |
| Connect AI assistants over MCP | ✅ ➕ | |
| Mobile app | 🟡 | iOS and Android builds with a phone layout and sync through OneDrive; not in the stores yet ([mobile.md](mobile.md)) |

## Roadmap from this comparison

Shipped from the first round: page embeds (#98), mind maps (#99), diagrams (#100), chart view (#101), template variables (#102), footnotes (#103), canvas (#104), slides (#105), local graph (#106).

Shipped from the second round: page lock and aliases (#108), database add-row form (#109), block references (#110), multi-column layout (#111), comments on text (#112), custom hotkeys (#113), database buttons and automations (#114), comments in Word export (#115), Markdown folder (#116), sync code (#117), phone builds (#118), OneDrive sync for phones (#119).

Still open, as its own pull request with tests:

1. Local comments on blocks (margin notes); comments on text ranges shipped in #112.
