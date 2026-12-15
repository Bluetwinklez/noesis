# Feature comparison: Noesis and the tools it stands in for

Last checked against the code: 2026-12-10 (`main` after #106).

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
| Embedded (transcluded) page, synced content | ✅ | **Embed page** block shows another page live (#98); embedding a single block is not built 🟡 |
| Diagrams as text (flowcharts, sequence diagrams) | ✅ | Mermaid **Diagram** block (#100) |
| Footnotes | ✅ | Real Word footnotes on export (#103) ➕ |
| Multi-column layout | ❌ | |
| Comments and discussions on blocks | ❌ | Single-user app; a local "margin note" could come later |
| Page lock (read-only) | ❌ | |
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
| Form view for adding rows | ❌ | |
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
| Sync between your own PCs | ✅ | Encrypted shared folder, no account needed ➕ |
| Canvas (free-form board of cards and links) | ✅ | **Canvas** block; imports/exports JSON Canvas `.canvas` files (#104) |
| Page embeds (`![[page]]`) and block references | 🟡 | Page embeds yes (#98); block references not yet |
| Page aliases | ❌ | |
| Custom hotkeys | ❌ | Fixed shortcuts only |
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

Next, most valuable first, each as its own pull request with tests:

1. Block references (link to and embed a single block).
2. Page lock (read-only pages).
3. Page aliases (other names that links and search recognise).
4. Multi-column layout.
5. Database form view for adding rows.
6. Local comments on blocks (margin notes).
7. Custom hotkeys.
