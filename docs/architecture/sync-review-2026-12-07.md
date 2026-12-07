# Sync core review (2026-12-07)

Adversarial review of PR #77 before merge: six lenses, 32 distinct findings, each verified by a probe test that asserts the correct behaviour.

- Confirmed (probe test fails on current code): 17
- Not verified yet (review stopped at a usage limit): 15

**Status (same day): all 17 confirmed findings are fixed in PR #77** (`src/core/sync/engine.ts`,
the generated triggers in `src/core/db/migrations.ts`), with regression tests in
`tests/unit/sync.test.ts` and database cell and select-option edits added to the randomized
three-PC test (300 seeds converge). Of the unverified list, these were handled too: damaged
values are refused (non-text page body, a new-row op whose key does not match its row, a batch
without a PC name), a batch stamped more than a day ahead is refused, a second PC using the same
sync identity is detected, and a changed reminder time is due again on the receiving PC. Known
limits that stay: `tasks.notes`, `notebook_notes.content_md` and `notebook_notes.data_json`
still merge as whole fields (last writer wins), and two-way relation back-links follow the cell
they live in.

How each confirmed finding was fixed:

| Finding | Fix |
| --- | --- |
| SET NULL reference dropped / delete trigger drops referenced insert | Missing targets of `ON DELETE SET NULL` references (`SET_NULL` next to `PARENT_COL`) are emptied on insert and on field edits instead of skipping the row |
| `INSERT OR IGNORE` turns the trigger's version write into a no-op | Triggers write versions with DELETE then a plain INSERT |
| Delete of a merged tag deletes the kept tag | A delete that arrives under a merged tag id only records the tombstone under that id |
| Changes made while sync is off are never sent | Turning sync off sets mode `paused`: changes are still recorded, merging stops (`applyBatches` refuses unless mode is `on`) |
| Re-export after a crash overlaps the stored batch | `exportBatch` returns the same in-flight batch until `markExported`; folding skips in-flight ops; `markExported` never moves back |
| Restore and rejoin reverts newer edits | Snapshot ops and versions use clock 0, older than any real edit or delete |
| Page added under a parent trashed elsewhere stays hidden | Clean-up moves such pages to the top level as a logged change, reported as `moved-to-top` |
| Concurrent edits of different cells of a row | `db_rows.values_json` syncs per entry (`values_json/<property id>` ops), applied with `json_set` / `json_remove` |
| Older delete overwrites a newer tombstone | Tombstones only move forward |
| Page tag tombstones not re-keyed in a tag merge | All `page_tags` versions of the replaced tag move to the kept tag (newer wins) |
| Field edit made before a delete and re-add | The delete version stays after a re-add; edits from another PC whose `prev` is older than the delete are skipped; field versions are cleared on delete and re-add |
| Stale column versions after delete | Cleared in the delete trigger and when a delete or re-add is merged |
| Deleted conflict copy comes back | The copy is stamped with the losing edit's clock, so any later delete of it wins |
| Select options added on two PCs | The losing side's options are added back after merging as a logged change (sorted by name, so the result depends only on which options exist) |
| Source processing echoes between PCs | `touchedSources` lists only new sources and sources whose `text_content` changed |
| Folding keeps an old `prev` | Folding keeps the oldest `prev` only while the field's version is this PC's own |

## Confirmed

### Rows whose ON DELETE SET NULL reference points at a row deleted elsewhere are dropped ('missing parent') or rejected on apply, while the origin keeps them with NULL

`set-null-fk-dropped` · high · `src/core/sync/engine.ts:564`

**Scenario.** A and B share page P. B creates a task with projectPageId=P while A trashes and purges P. On A the task insert fails the FK; parent_id is null so line 564 returns 'missing parent' and A never gets the task; every later edit is 'missing row'. On B, A's delete runs SET NULL locally, so B keeps the task with NULL. Field case: B moves task E from Q to P while A purges P; A rejects the update (line 630) and keeps Q, B has NULL. Single-PC variant: create P, create task with project/sourcePageId=P, purge P before export; receivers skip the task. Same for tasks.source_page_id, tasks.next_task_id, sources.attachment_id, audio_overviews.attachment_id.

**Fix.** In src/core/sync/engine.ts, give SyncTable a per-table list of ON DELETE SET NULL reference columns and their target tables, placed next to PARENT_COL: tasks.project_page_id and tasks.source_page_id point at pages, tasks.next_task_id at tasks, and sources.attachment_id and audio_overviews.attachment_id at attachments.

- '*' path (lines 562-564): on a FOREIGN KEY failure, set to NULL each listed column whose target row is missing, then retry the insert. Keep 'missing parent' only for CASCADE references.
- applyField (line 630): when op.col is one of these columns and the target is missing, write NULL and still call setVersion, the same way the parent_id case is rescued, instead of returning 'rejected'.

Every PC then ends up with the same row and NULL in those columns, which is what the origin already has after its local SET NULL.

### Delete trigger drops a row's unsent '*' op although other unsent rows still reference it through ON DELETE SET NULL; those rows never reach other PCs

`delete-trigger-drops-referenced-insert` · high · `src/core/db/migrations.ts:116`

**Scenario.** Offline on A: create page P, create task T with projectPageId=P, trash and purge P before export. sync_pages_del deletes P's unsent '*' op; T's '*' still holds project_page_id=P. On B, T's insert fails the FK and returns 'missing parent'; the NULL update is 'missing row'. T never appears on B. Same for sources.attachment_id etc.; for pages.parent_id a spurious 'moved-to-top' conflict is reported.

**Fix.** Either fix works on its own:

(a) Engine side, which also covers other ways this can happen: in applyOp's '*' path (src/core/db/migrations.ts is untouched), when the INSERT fails a FOREIGN KEY check, find each FK column of the table whose action is ON DELETE SET NULL and whose target row is absent. Use PRAGMA foreign_key_list, or a static map such as tasks: project_page_id, source_page_id, next_task_id; sources/audio_overviews: attachment_id. Set those columns to NULL and retry the insert, the same way parent_id is handled now. Record the row as rescued instead of returning 'missing parent'.

(b) Trigger side: at src/core/db/migrations.ts:116, the delete trigger should not drop the unsent '*' op while another unsent op still references the row. Simplest version: only delete unsent column-update ops, never the '*' op, so the remote PC receives P's insert and then '-', and the FK SET NULL happens there as well. The cost is shipping a short-lived row.

### Insert trigger's INSERT OR REPLACE INTO sync_versions becomes OR IGNORE under addTag/addSource/ensureDailyNote, so the '*' version of a re-added row stays stale

`or-ignore-stale-insert-version` · high · `src/core/db/migrations.ts:112`

**Scenario.** In SQLite, the outer statement's conflict clause replaces the ones inside the trigger. addTag (pages.ts:709), addSource (research.ts:101) and ensureDailyNote (daily.ts:73) use INSERT OR IGNORE, so on a re-add sync_versions keeps the old '*' hlc while '-' is newer. (1) A removes and re-adds source S; B sets selected=0; A skips B's op as 'deleted' -> A selected=1, B selected=0. (2) B removes tag from P; A removes and re-adds; A applies B's '-', the stale '*' is not newer, and A deletes its own re-added row. PCs never converge.

**Fix.** Make the version writes in the generated triggers immune to the outer statement's conflict policy. In syncTriggersSql (src/core/db/migrations.ts), the insert trigger (line 112), delete trigger (line 118) and per-column update triggers (line 132) each use `INSERT OR REPLACE INTO sync_versions`. Replace each one with `DELETE FROM sync_versions WHERE tbl = T AND row_key = k AND col = C;` followed by a plain `INSERT INTO sync_versions(...) VALUES (...)`. A plain INSERT after the DELETE never conflicts, so an outer OR IGNORE or OR ROLLBACK cannot turn it into a no-op or an abort. A local re-add should also probably drop or supersede the '-' version. Because v11 freezes the trigger SQL, ship this as a new migration that re-runs syncTriggersSql(SYNC_TABLES_V11). An alternative or extra fix is to stop using INSERT OR IGNORE on synced tables: pages.ts:709 addTag, research.ts:101 addSource, daily.ts:73 ensureDailyNote and importer.ts:305; for example, check whether the row exists first and then do a plain INSERT. Add a regression test that removes and re-adds a row, like the probe above.

### A delete of a tag that was merged into another tag (via sync_aliases) deletes the kept tag and its page tags on other PCs

`tag-alias-delete-kills-kept-tag` · high · `src/core/sync/engine.ts:486`

**Scenario.** A creates 'work' tA on p1, B creates 'work' tB on p2. A merges tB into tA (alias tB->tA). B removes the tag from p2, deleting tB. On A, translate() maps '-' tB to tA and deletes tA; the cascade removes (p1,tA) unlogged. On B, tA inserts normally with (p1,tA). A: p1 untagged; B: p1 tagged 'work', permanently.

**Fix.** In applyOp in src/core/sync/engine.ts, a '-' op on the tags table should not follow the alias. When translate() changed the key (the raw tag id differs from the local id), do not delete the kept tag. Record the delete version under the raw id's key, optionally drop the sync_aliases row, and return null. The deletes of the merged tag's page_tags rows already arrive as separate ops, and those can still be translated. Add a test with removeTag after a concurrent tag merge, covering both directions (A's tag older and B's tag older).

A related variant has the same effect without translate(). If the remote tag is the older one, mergeTag on the receiving PC renames that PC's own tag to the remote id. A later '-' for that remote id from the other PC then deletes the tag together with page tags the other PC never saw.

### Changes made while sync is turned off are never sent after it is turned back on (permanent divergence)

`sync-off-changes-never-sent` · high · `src/core/sync/engine.ts:129`

**Scenario.** A and B synced. A calls disableSync (mode 'off', triggers log nothing), renames page P / creates page Q, then enableSync; snapshot flag is already '1' so nothing is recorded. B keeps the old title forever; later edits to Q are skipped on B as 'missing row'. Stale sync_versions also let older remote edits silently overwrite pause-time edits. Also, applyBatches while mode is 'off' restores 'off' before cleanUp, so conflict copies and loop fixes are not logged.

**Fix.** Pick one of these:

(a) Make disableSync a transport-only pause. Keep the triggers logging (mode stays 'on', with a separate 'paused' flag the transport checks).

(b) On re-enable after an 'off' period, do a reconciliation snapshot. Record every current row as a '*' op, and record a '-' op for every row that has a sync_versions entry but no longer exists. Give these ops versions that cannot override newer remote field edits: per-field ops with a prev equal to the last known version, instead of fresh '*' versions that outrank everything.

Also, in applyBatches, refuse to run unless mode is 'on'. Otherwise keep mode at 'on' through cleanUp (engine.ts:349-352), so that conflict copies and loop fixes are always logged.

### Batch re-exported after a crash before markExported overlaps the stored one, and the receiver waits on that PC forever

`reexport-overlap-waits-forever` · high · `src/core/sync/engine.ts:316`

**Scenario.** A exports (after 0, seqTo 2), transport stores it, app crashes (or markExported fails with SQLITE_BUSY) before markExported. A edits more (folding may rewrite ops in the handed-out batch) and exports (after 0, seqTo 4), then (after 4, ...). B applied the first file (have=2); (0->4) is not a duplicate and after 0 != 2, so it and every later A batch stay 'waiting' forever. The stall spreads to batches from C with seen[A] >= 4. markExported also is not monotonic, so a late smaller markExported moves 'exported' backwards and can silently drop ops.

**Fix.** Make export idempotent until it is confirmed:
- In exportBatch, store the range handed out but not yet confirmed (after, seqTo, plus the batch or its op seqs) in sync_meta, and return that same batch until markExported confirms it.
- Keep the update/delete triggers from folding into or deleting ops at or below that range. The 'unsent' condition should use MAX(exported, inflight seqTo) instead of exported.
- Make markExported monotonic: write MAX(current exported, seqTo) and clear the stored range.

Alternative: put a per-op seq in each batch. applyBatches would then accept a batch with after <= have < seqTo and skip the ops with seq <= have. This only works if folding never moves an op below have.

### Restoring a backup and turning sync back on silently reverts newer edits on every other PC and brings back purged rows

`restore-rejoin-overwrites` · high · `src/core/sync/engine.ts:177`

**Scenario.** A and B synced; A takes a backup. B renames page X 'Plan v1'->'Plan v2', edits task notes, purges page G; syncs to A. A runs restoreBackup (resetSync, backup.ts:212) and enableSync; snapshot() stamps every row '*' with hlc=max(hlc+1, now), prev 0. On B every field merges and the snapshot wins: title back to 'Plan v1', notes reverted, G re-inserted over its tombstone; conflicts=[]. Only page bodies get conflict copies. Remapped attachment storage_keys are pushed too. Same when a second PC is set up by restoring a backup from the first and then enables sync. Contradicts the design doc.

**Fix.** Snapshot ops must not outrank versions that already exist on other PCs. In snapshot() (src/core/sync/engine.ts:177-180), give ops that come from a first enable or a rejoin a version lower than any real edit, for example hlc 0. A '*' op on a row that already exists then never wins a field through applyField (engine.ts:547-550), and a '*' op never beats a tombstone (engine.ts:541). Snapshot rows then only fill rows that are missing on a peer. Keep the local sync_versions entry at that low version too, so later real edits still order correctly. A safer alternative is for a rejoining device to merge every peer batch before it sends a snapshot, and send only rows the peers lack. Add a backup, restore and rejoin test that asserts B's newer edits and purges survive.

### A page moved or created under a page that is trashed on another PC stays live under the trashed parent and is purged without ever appearing in the trash

`child-under-trashed-parent` · high · `src/core/sync/engine.ts:628`

**Scenario.** A trashes Old. B, unaware, moves Thesis under Old (or creates a child). After sync both PCs have Thesis live under trashed Old; listTrash shows only Old and the sidebar hides Thesis. Emptying the trash purges Old, cascade-deletes Thesis, and the delete syncs, losing it on all PCs with no conflict. Orphan rescue only fires when the parent row is missing.

**Fix.** In cleanUp (src/core/sync/engine.ts), after the rescue loop and before breakLoops, add a pass over the touched pages and tasks. Find each live row whose parent has deleted_at set, where either the child (a parent_id change or a new row) or the parent (a deleted_at change) is in touched.rows. Set that row's parent_id to NULL with an ordinary UPDATE. Do it after the 'applying' mode is restored to 'on', the same way the loop fix is done, so the triggers log it and every PC receives it. Report each one as { kind: 'moved-to-top', reason: 'parent-deleted' }. This works for pages only, because tasks has no deleted_at column. The alternative is to set deleted_at on those children so they go to the trash with the parent; that also converges, because the fix is logged like any change. As a second safeguard, PageRepo.purge (src/core/repos/pages.ts:622-629) could move live descendants to the top level before its DELETE, so that the parent_id ON DELETE CASCADE cannot remove pages that are not in the trash. Add a sync test covering both the move and the create case.

### Concurrent edits to different cells of one database row (and two-way relation back-links, flashcard reviews) silently lose one edit

`values-json-lww` · high · `src/core/repos/databases.ts:249`

**Scenario.** Row R synced. Offline, A sets Budget=5000 (updateCell), B sets Owner='Ayse'. Each rewrites the whole values_json, synced as one LWW field. After sync both PCs have only {Owner:'Ayse'}, conflicts=[]. setLink back-links, property deletion, notebook_notes.data_json reviews, tasks.notes and notebook_notes.content_md lose concurrent edits the same way.

**Fix.** In applyField (src/core/sync/engine.ts, around lines 601-625), handle `db_rows.values_json` specially when the edit is concurrent (`current.device !== who.device && op.prev !== current.hlc`). Instead of last-writer-wins on the whole blob, merge the JSON object key by key: start from the local object and take the remote value for every key the remote side changed. Relation arrays (back-links) can be merged as a set union. To make that deterministic on every PC, either keep per-cell versions in sync_versions (for example col = 'values_json/<propId>') or have the trigger log per-key ops; per-cell versions also give deletes (removeProperty) a proper tombstone. Apply the same key-wise merge to `notebook_notes.data_json`. For the long text fields (`tasks.notes`, `notebook_notes.content_md`), handle a concurrent edit like page bodies: report a conflict and keep the losing text instead of reporting it only as skipped. Add database row and relation edits to the randomized convergence test, together with a no-lost-cell check.

### An older delete overwrites a newer tombstone, so an add made between the two deletes comes back on one PC only

`older-delete-overwrites-tombstone` · medium · `src/core/sync/engine.ts:536`

**Scenario.** A removes tag t from p1 (20), re-adds (25). B removes t from p1 (30). On B, A's '-'@20 unconditionally replaces B's tombstone 30 with 20; A's '*'@25 then beats it and is inserted. On A, B's '-'@30 deletes the row. B has p1 tagged, A does not, permanently. Also affects notebook_sources and daily_notes.

**Fix.** In applyOp's '-' branch (src/core/sync/engine.ts:536), write the tombstone only if no newer one is stored: `if (!del || newer(incoming, del)) await setVersion(tx, t.name, key, '-', incoming);`. The same guard fits line 572 (the '*' setVersion after insert), so the code never lowers a stored version.

### When the other PC's tag replaces the local one, page_tags tombstones stay under the old tag id

`mergetag-tombstones-not-rekeyed` · medium · `src/core/sync/engine.ts:703`

**Scenario.** mergeTag's replace branch moves only page_tags rows and their '*' versions to remoteId; '-' versions stay under [page, existingId]. B removes 'work' from p9 last ('-' (p9,tB)); after tA replaces tB on B, A's '*' (p9,tA) finds no tombstone and is inserted. p9 tagged on B but not on A or a third PC.

**Fix.** In mergeTag's replace branch (src/core/sync/engine.ts, around lines 703-707), re-key all page_tags sync_versions for the old tag id, not only the rows still present in page_tags. For each sync_versions row with tbl='page_tags' whose row_key is [page, existing.id] (both '*' and '-'), write the same version under [page, remoteId]. If a version already exists under the new key, keep whichever is newer by newer(). Then remove the old-key rows or leave them unused. Example: SELECT row_key, col, hlc, device FROM sync_versions WHERE tbl='page_tags' AND json_extract(row_key,'$[1]') = existing.id. For each result, compute nk = JSON.stringify([json page_id, remoteId]) and call setVersion(tx,'page_tags',nk,col,v) when there is no current version or v is newer. Do this before applying any later ops, so a later '*' (p,remoteId) older than the tombstone is skipped as 'deleted later'.

### A field edit made before a delete-and-re-add is seen is dropped on the writer's PC but applied to the re-added row elsewhere

`field-edit-before-readd` · medium · `src/core/sync/engine.ts:583`

**Scenario.** A, B, C share notebook_sources (N,S). A removes and re-adds S (selected=1). B, unaware, sets selected=0 at later hlc. On B, A's ops overwrite B's edit (selected=1). On C, B's op is newer than the re-add and applies (selected=0). A=1, B=1, C=0.

**Fix.** In applyOp (src/core/sync/engine.ts), skip a field op as 'deleted' at line 583 when the edit was made before the writer saw the row's delete and re-add. One way: keep the last delete version when the row is re-inserted, or record the incarnation hlc. Then skip the op when it comes from another device and op.prev is lower than that delete's hlc. Also clear the row's per-column sync_versions on a '*' insert after a delete (lines 573-574) and in the '-' branch, so B's stale column version for `selected` cannot outlive the deleted row. Separately, addSource's INSERT OR IGNORE makes the insert trigger's `INSERT OR REPLACE INTO sync_versions` act as OR IGNORE, which left A's local '*' version stale. The trigger should write versions in a way the outer statement's conflict policy cannot override, for example DELETE then INSERT, or an UPSERT.

### Delete trigger and remote '-' apply keep per-column sync_versions, so a re-created row is judged against versions from its deleted incarnation

`stale-column-versions-after-delete` · medium · `src/core/db/migrations.ts:118`

**Scenario.** A, B, C share source row N/S with versions[selected]=(hB,B). C offline sets selected=0 at hC. A removes and re-adds (selected=1). B re-inserts on applying A's batch but keeps versions[selected]=(hB,B); C's hC > hB wins on B. A skips C's op. A=1, B=0, C=1.

**Fix.** When a row is deleted, also delete that row's per-column sync_versions entries (col NOT IN ('-','*')). Do this in two places: in the delete trigger in syncTriggersSql (src/core/db/migrations.ts:114-119), and in applyOp's '-' path just before setVersion(…, '-', …) (src/core/sync/engine.ts:534-536). A re-created row is then judged only against its new '*' version. Separately, and not part of this finding: addSource's `INSERT OR IGNORE` overrides the trigger's `INSERT OR REPLACE INTO sync_versions`, so a locally re-added row keeps the old '*' version, which is older than '-', and is wrongly treated as deleted.

### A deleted or trashed conflict copy comes back when another PC detects the same conflict later

`conflict-copy-resurrected` · medium · `src/core/sync/engine.ts:647`

**Scenario.** A and B edit Draft offline. A creates copy C and the user deletes C. B (or offline PC C) sees the edit batches before the delete batch, detects the conflict, and creates C with a fresh current hlc newer than the delete. The '-' then is skipped as 'added again later', and the new '*' beats the tombstone everywhere. Trash-only case also resets deleted_at to NULL. Contradicts 'Not created again if the copy was deleted on any PC.'

**Fix.** Make the copy's creation version deterministic and old, so that any real delete or trash of the copy always wins over it.

In createConflictCopy (src/core/sync/engine.ts:644-656), do the INSERT while mode is 'applying', so the trigger does not log it. Then write the op and version by hand with the loser's HLC and the loser's device:
- insert into sync_ops: hlc = loser.hlc, col '*', value = the row JSON, prev 0
- set sync_versions ('pages', [id], '*') to {hlc: loser.hlc, device: loser.device}

Every PC that notices the conflict then produces the same version. A later '-' or deleted_at edit made by the user always has a higher HLC than loser.hlc, so it wins at lines 523, 541 and 601-602.

Alternative: in applyOp, when a '*' arrives for an id that starts with 'conflict-' and there is already a '-' version or row for it, skip the field merge.

### Select options added on two PCs: one option list wins, and the other PC's cells point to an option id that no longer exists

`select-options-lww` · medium · `src/core/repos/databases.ts:178`

**Scenario.** Offline, A runs ensureOption('Urgent') on r1, B runs ensureOption('Later') on r2. ensureOption rewrites options_json. After sync options_json is ['Urgent'] on both; r2's 'Later' id is unresolvable and the cell shows empty, no conflict.

**Fix.** In applyField (src/core/sync/engine.ts), handle `db_properties.options_json` as a special case, the way `pages.content_json` already is. Parse the local and incoming JSON and merge `options` as a set keyed by option id, so an option added on either PC is kept. When the same id has different name or color, pick one by the existing HLC/device order. Take the other keys of the JSON (relationPropertyId, expression, rollup) from whichever side wins under LWW. Write the merged value without logging it as a local op, set the version to max(local, incoming), and make the merge order-independent so all PCs still converge. A cleaner option is to sync each option as its own field or row so the generic per-field LWW applies to it.

### Each PC's local source processing writes the synced updated_at column, so processing echoes between PCs through touchedSources

`source-updated-at-echo` · medium · `src/core/repos/research.ts:298`

**Scenario.** setStatus (298), setExtracted (302), replaceChunks (337) set synced updated_at. A processes S; B gets S in touchedSources, re-chunks/embeds and logs updated_at; A gets S back, and so on: endless re-processing, paid embedding calls and sync traffic.

**Fix.** Either fix alone breaks the loop.

1. Stop per-PC processing from writing the synced updated_at. In src/core/repos/research.ts, remove `updated_at = ?` from setStatus (line 298) and from the embedding_model update in replaceChunks (line 337). In setExtracted (line 302), only bump updated_at when text_content, page_count or metadata_json actually change.

2. Narrow what the engine reports. In src/core/sync/engine.ts, add a source to touchedSources only when its row is new on this PC (a '*' op) or when an op on 'text_content' actually wins. Today touch() at line 519 runs for every op, including updated_at-only ops and ops skipped as older. Keep the general touch for search refresh, and record sources in a separate set.

### Folding unsent edits keeps the oldest prev even after the PC merged a newer remote version, which creates spurious conflict copies

`fold-keeps-old-prev` · low · `src/core/db/migrations.ts:128`

**Scenario.** A saves 'A first' (unsent, prev p0). B saves 'B text'; A applies it with a conflict copy. A then edits 'B text, reviewed by A'; the trigger keeps prev p0. On B, prev != hB so a second redundant conflict copy is created.

**Fix.** In syncTriggersSql (src/core/db/migrations.ts, around lines 127-130), keep the oldest unsent op's `prev` only while the field's current version is still this PC's own edit. Once a remote op has replaced that version, fall through to the field's current version:

COALESCE(
  (SELECT prev FROM sync_ops WHERE ${unsent}
     AND (SELECT device FROM sync_versions WHERE tbl = ${T} AND row_key = ${nk} AND col = ${C}) = ${DEVICE}
   ORDER BY seq LIMIT 1),
  (SELECT hlc FROM sync_versions WHERE tbl = ${T} AND row_key = ${nk} AND col = ${C}),
  (SELECT hlc FROM sync_versions WHERE tbl = ${T} AND row_key = ${nk} AND col = '*'), 0)

The PC's earlier unsent text is already kept in the conflict copy it created when it merged the remote body, so dropping the older `prev` loses nothing. Because migration 11 ships the triggers, the change has to go out as a new migration that re-runs syncTriggersSql.

## Not verified yet

- `duplicate-device-id` (high, `src/core/sync/engine.ts:304`): Two PCs with the same device id (copied or rolled-back database file) silently drop each other's batches
- `unbounded-remote-hlc` (medium, `src/core/sync/engine.ts:337`): Remote HLCs are adopted without bounds: one far-future or huge hlc pins every PC's clock, breaks last-writer-wins and crashes merging
- `translate-page-tags-throws` (medium, `src/core/sync/engine.ts:491`): A page_tags new-row op whose value is not a JSON object throws inside translate() and aborts the whole apply
- `non-string-body-crash` (medium, `src/core/sync/engine.ts:611`): A page-body value that is not a string reaches createConflictCopy and crashes the whole apply
- `storage-key-synced` (medium, `src/core/db/migrations.ts:35`): Storage keys of the local blob store are a synced column, so a restore (or any re-store of a file) breaks attachments on other PCs
- `reminder-notified-not-reset` (medium, `src/core/sync/engine.ts:628`): A reminder rescheduled on another PC never fires on a PC that already delivered the old one
- `recurring-double-occurrence` (medium, `src/core/repos/tasks.ts:165`): Completing a recurring task on two PCs creates two next occurrences, and both keep recurring
- `source-search-stale` (medium, `src/core/sync/engine.ts:414`): Source search entries are never refreshed after a merge: deleted or renamed sources stay in search
- `devicename-not-validated` (low, `src/core/sync/engine.ts:345`): deviceName is not validated, so a batch without it throws a TypeError after merging
- `op-key-not-checked` (low, `src/core/sync/engine.ts:558`): A new-row op's key is never checked against the row it carries: rows are inserted under another id or with a NULL id
- `note-search-stale-after-notebook-delete` (low, `src/core/search-rebuild.ts:464`): A notebook note added on one PC stays in search after another PC deletes its notebook
- `auto-tag-delete-drops-concurrent-use` (low, `src/core/repos/pages.ts:716`): Removing a tag from its last page deletes the tag, which silently drops another PC's concurrent use of it
- `remote-history-evicts-local` (low, `src/core/sync/engine.ts:617`): Remote body updates evict this PC's own page history
- `duplicate-daily-parent` (low, `src/features/daily-notes/daily.ts:68`): Two PCs opening daily notes offline create two 'Daily notes' parent pages, and merging never removes either
- `random-test-not-reproducible` (low, `tests/unit/sync.test.ts:409`): The randomized convergence test cannot reproduce a failing run: SYNC_SEED does not fix the sequence
