# Note maintenance

**Note maintenance** (Turkish: **Not bakımı**) shows what needs care in the current workspace: broken
links, orphan pages, duplicate pages, untagged pages and stale pages. Open it from the sidebar (above
Settings) or the command palette (Ctrl+K, "Note maintenance"). The same report is available to AI
assistants as the read-only MCP tool `get_maintenance_report`.

The report is computed in `src/core/note-maintenance.ts` (`buildMaintenanceReport`, plus the pure
`analyzeMaintenance`). It reads the workspace with two queries and one link-health query, and does not
change anything. The view is `src/features/maintenance/NoteMaintenancePage.tsx`.

## Definitions

Only live pages count: pages in the trash never appear anywhere, and links to them are broken links.

A page is **not checked as a note** (never listed as orphan-by-links, untagged or stale) when it is:

| Kind | How it is recognised |
| --- | --- |
| Template | `is_template = 1` |
| Daily note | a row in `daily_notes` points to it |
| Archived page | `archived_at` is set |
| Database | `kind = 'database'` (database rows are not pages) |
| Web clip | `web_origin` is set (text from the web) |
| Container | has sub-pages and is either top level or has almost no text (fewer than 20 characters) |

The view ends with the number of pages left out for each reason.

| Section | A page is listed when |
| --- | --- |
| Broken links | a live page links to a page that is missing or in the trash (`PageRepo.linkHealth`, the same data as the MCP tool `check_links`). Links to itself are not broken. |
| Orphan pages | its parent page is missing or in the trash, **or** it is a note with no link to or from any other live page. Self links and links to trashed pages do not count as connections. |
| Duplicate pages | at least two notes have identical text after trimming, collapsing white space and lower-casing with Turkish rules (`İ`/`I`/`ı` fold to `i`). Text under 20 characters is ignored; templates, daily notes, archived pages and databases are not compared; web clips are. |
| Untagged pages | a note without any tag |
| Stale pages | a note whose last edit is more than N days ago. N is 180 by default; the view offers 30, 90, 180 and 365, the MCP tool accepts 1 to 3650. Oldest first. |

Adding a tag counts as an edit (the page's "last edited" time changes), so a tagged page stops being stale.

## What you can do

- Every row opens its page.
- **Untagged pages:** select up to 100 pages, type a tag name (existing tags are suggested; names are matched with Turkish-aware case rules, so `ışık` finds `IŞIK`) and press **Add tag**. The change is one batch that can be undone: an **Undo** button appears in the notification and on the page. It uses the same batch and undo code as `batch_update_pages` (`PageBatchRepo`), but it is your own action, so it is **not** written to the AI activity timeline. The batch itself is kept (the newest 50 are), but only this view offers its Undo, and only until you leave or close it.
- **Duplicate pages:** **Merge into…** opens the existing merge dialog (the sidebar's "Merge into…") for that page. The merge asks for confirmation, moves the merged page to the trash (restorable) and redirects links.
- Nothing changes by itself, and nothing here deletes a page.

## MCP tool `get_maintenance_report`

Read-only. Arguments: `stale_days` (1-3650, default 180) and `limit` (entries per list, 1-50, default 10).
Returns `counts` (`broken_links`, `orphans`, `duplicate_groups`, `duplicate_pages`, `untagged`, `stale`),
the first `limit` entries of each list, and `truncated`. Titles and text are stripped of
`<private>...</private>` first (two notes that differ only inside a private section count as duplicates;
a link written inside a private section is not reported). Entries from pages that hold web text carry
`origin: "web"`, and the response then has one `notice`, like the other read tools. For the complete
lists use `check_links` and `find_duplicate_pages`.

## Speed

On 5,000 seeded pages (about 3,300 untagged, 1,250 stale, 200 duplicate groups, 70 broken links) the
report takes about 200 ms in Node with SQLite (`npx vitest run --config vitest.bench.config.ts
tests/bench/maintenance.bench.test.ts`; the test fails above 5 s). The lists are built in memory and
paged in the view, ten rows at a time.
