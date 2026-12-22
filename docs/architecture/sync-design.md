# Sync between PCs — design for review

Status: **approach chosen by the owner (2026-12-07): Option A, shared cloud folder.** Implemented:
the change log and merge engine (`src/core/sync/engine.ts`) and the encrypted shared-folder transport
with its settings panel (`src/core/sync/folder.ts`, `src/app/sync.ts`, Settings → Sync between PCs).
Not yet: attachments (blobs), settings sync, compaction/snapshots, and a real two-PC OneDrive test.

Update 2026-12-22: Option B exists in a small form, without accounts and as the recommended choice in
the app: a relay that stores the same sealed files. See [sync-relay.md](../sync-relay.md). The folder
and OneDrive stay as they are.

## Goal and non-goals

Goal: the same person, on two or more Windows PCs, sees the same workspaces, pages, databases,
tasks, notebooks, sources and attachments, while every PC keeps working fully offline. Edits made
offline on different PCs are merged when they meet again, and nothing is lost silently.

Non-goals for the first version: real-time collaboration between different people, sharing with
other accounts, mobile apps, a web version. The design must not block them later.

## What the data looks like today (constraints from the schema)

Checked against `src/core/db/migrations.ts` (schema v10):

- Primary keys are random text ids (UUIDs) — two PCs never invent the same id. Good for merging.
- Most tables have `created_at` / `updated_at` in wall-clock milliseconds. Wall clocks on two PCs
  disagree, so they cannot order edits safely on their own.
- Deletion is soft (`deleted_at`) for pages, but the trash is purged after N days and some tables
  delete rows for real (`ON DELETE CASCADE`). Without tombstones a purge on PC A looks like
  "row never existed" to PC B, and PC B would bring it back.
- A page body is one JSON document (`pages.content_json`). Two PCs editing different paragraphs of
  the same page offline produce two whole documents; row-level "last write wins" keeps one and
  drops the other.
- Uniqueness rules that two offline PCs can both satisfy locally and then violate together:
  `tags (workspace_id, name)`, `daily_notes (workspace_id, day)` (both PCs create today's note),
  `semantic_links (from, to)`.
- Attachments are files addressed by `storage_key`, with `sha256` recorded.
- Derived data: `source_chunks`, FTS tables (`chunks_fts`, `search_index`), embeddings,
  `semantic_links`, recents. These can be rebuilt from the synced data and should not be synced.
- Secrets (AI API keys) live in the Windows credential store via `keyring`, not in SQLite. They
  must never be synced.

## Common core (needed by both options)

1. **Change log.** Every local write also appends an operation to a `sync_ops` table:
   `(op_id, device_id, hlc, table, row_id, field, value, schema_version)`. Ops are per field, not
   per row, so editing a page title on one PC and its icon on another both survive.
2. **Hybrid logical clock (HLC).** Each op carries an HLC timestamp (wall time + counter +
   device id). Ordering by HLC is consistent on all PCs even when their clocks drift.
3. **Merge rule for plain fields:** last writer wins per field by HLC; ties broken by device id.
4. **Merge rule for page bodies:**
   - Phase 1: if both PCs changed the same page body since they last synced, keep the newer one
     in place and save the other as a sibling page "Title (conflict copy, <date>)". Nothing is
     lost; the user merges by hand. Conflict pages are listed in one place (with the PC name,
     which is left out of the title because PCs can know another PC under different names).
     The copy is an ordinary logged insert with an id derived from the conflict, so whichever PC
     notices the conflict first creates it and the others receive it.
   - Phase 2: store page bodies as Yjs documents (TipTap has a Yjs collaboration extension) and
     sync Yjs updates. Concurrent edits to the same page then merge automatically. This is a
     bigger change (editor storage, export, backup, search indexing) and needs its own review.
5. **Tombstones.** Deletes and trash purges become ops. A tombstone is kept until every known
   device has acknowledged it (each device records the highest HLC it has seen per device).
6. **Unique-key conflicts:** tags with the same name merge into the older tag on every PC
   (page tags re-pointed, later field edits such as the colour still win); for two daily notes
   of the same day the earlier one stays the day's note and the other stays a normal page,
   reported as a conflict; duplicate semantic links are dropped.
7. **Tree moves:** two PCs moving pages under each other can create a cycle. On merge, detect
   cycles and move the later-moved page to the workspace root, reported as a conflict (the fix
   is logged like a user change so it reaches every PC). A page or task created or moved under
   a parent that another PC deleted meanwhile goes to the top level instead of being lost.
7a. **Delivery order:** each batch names the previous batch of its PC (`after`) and what its
   PC had merged from others (`seen`). A PC merges a batch only when those are merged too, so
   cloud folders that deliver files in any order cannot apply an edit before the row it edits.
7b. **Derived data:** page text, links between pages and the search index are rebuilt on each
   PC from the merged content, so they always match the body that won. A page body replaced by
   another PC's version is kept in this PC's page history.
7c. **Pausing and re-sending:** turning sync off pauses it: local changes are still recorded and
   go out once it is on again, but nothing is merged meanwhile. An exported batch is returned
   unchanged until the transport confirms it, so a crash between writing and confirming a file
   cannot produce two overlapping batches. The first snapshot (and a rejoin after restoring a
   backup) is stamped older than any real edit, so it only fills rows other PCs lack.
7d. **Entry-wise fields:** database cells (`db_rows.values_json`) sync one entry per property,
   so two PCs editing different cells of a row both keep their edit. Select options added on two
   PCs at once are all kept (the merged list is sorted by name). References that become empty
   when their target is deleted (a task's project page, a source's attachment) become empty on
   merge too when the target was deleted elsewhere, instead of the row being dropped. A page
   added under a parent that another PC moved to the trash moves to the top level.
8. **Schema versions:** each op carries the schema version. A PC never applies ops from a newer
   schema; it shows "Update Noesis on this PC to continue syncing". Migrations must be written
   so that old ops can be upgraded.
9. **Attachments:** content-addressed by sha256; uploaded once, never modified. A missing blob
   shows a placeholder and is fetched later; it never blocks syncing text.
10. **What does not sync:** derived tables (rebuilt locally), recents, per-PC settings (window
    size, interface scale, start page, backup folder), API keys, MCP permissions. Which settings
    sync is a per-setting decision listed in the implementation PR.
11. **Encryption:** sync data is encrypted on the PC before it leaves it (end-to-end). The cloud
    folder or server only ever sees ciphertext, file names and sizes. Since 2026-12-11 the secret
    is a **sync code** that Noesis makes, not a passphrase the user picks (see "Sync code" below).
    Losing the code means other PCs cannot join; data on existing PCs stays.
12. **Safety:** before the first sync and before applying a large batch of remote ops, take an
    automatic backup. A sync status panel shows last sync time, pending ops, conflicts and
    errors. Sync can be paused.

## Option A — shared cloud folder (OneDrive, Dropbox, Google Drive, Syncthing)

The user picks a folder that their cloud client already syncs. Noesis writes into it:

```
Noesis Sync/
  workspace.json          (format version, encryption salt, KDF parameters)
  devices/<device-id>/
    ops-000001.bin        (encrypted, append-only batches; never rewritten)
    ops-000002.bin
    ack.json              (highest HLC this device has applied from each other device)
  blobs/<sha256>.bin      (encrypted attachments, write-once)
  snapshots/<device-id>-<hlc>.bin   (periodic compaction)
```

- **Each PC writes only its own `devices/<id>/` folder** and never edits a file after writing it
  (write to a temp name, then rename). This avoids the cloud client's own conflict copies, which
  appear when two PCs change the same file.
- Other PCs read new batch files, verify them (authenticated encryption, sequence numbers with no
  gaps), and apply them. A batch that is still uploading or corrupt is skipped and retried.
- OneDrive "Files On-Demand" placeholders must be handled: reading a placeholder triggers a
  download; Noesis waits and retries instead of treating it as an empty file.
- Compaction: when all devices have acknowledged ops older than a point, a snapshot replaces
  them so the folder does not grow forever.

Pros:
- No server, no account system, no running cost; the user's existing cloud storage holds the data.
- Works with any sync tool, including Syncthing (no cloud at all).
- Fits the local-first promise and is easy to explain.

Cons and risks:
- Not real-time: changes arrive when the cloud client uploads and downloads (seconds to minutes).
- Depends on third-party client behaviour (placeholders, partial files, throttling, file-count
  limits). Needs testing with OneDrive in particular.
- No way to push a "please update" notice or revoke a lost PC except by changing the passphrase.
- A mobile app later would need its own access to the cloud provider's API.

## Option B — sync server

Noesis talks to a sync server over HTTPS. The server stores encrypted op batches and blobs per
account and tells devices when new data is there.

Pros:
- Near real-time, clear device list, revoke a lost PC, a natural base for mobile and sharing.
- One well-defined protocol instead of several cloud clients' behaviours.

Cons and risks:
- Someone must build, host, secure, back up and pay for the server, permanently. If the server
  goes away, sync stops (local data stays).
- Accounts, login, password reset, abuse protection, rate limits, monitoring.
- Legal duties for storing personal data (KVKK in Turkey, GDPR in the EU), even when it is
  end-to-end encrypted.
- Larger attack surface; needs its own security review.

## Recommendation

Build **Option A first**, with the common core designed so that the transport is replaceable:
the op log, HLC, merge rules, tombstones and encryption are the same for both options; only the
"where do batches go" layer differs. If later there is demand for real-time or mobile, a server
transport can be added without changing the data model.

Phase 1 (Option A): op log + HLC, field-level merge, conflict copies for page bodies, tombstones,
attachments, encryption, status panel, automatic pre-sync backup. Phase 2: Yjs page bodies.
Phase 3 (optional): server transport.

Rough size [estimate, not measured]: phase 1 is the largest feature so far — several weeks of
focused work, most of it in tests (two simulated devices, offline edits, crashes mid-sync, clock
skew, schema upgrades, OneDrive placeholder behaviour on Windows).

## Required verification before release

- Unit: HLC ordering under clock skew; every merge rule; tombstones vs purge; unique-key
  conflicts; tree-move cycles; schema-version gating; corrupt and partial batch files.
- Integration: two or three in-process "devices" sharing a temp folder; random offline edit
  sequences must converge to identical databases (property-based test), with no lost text.
- Crash injection at every step of writing and applying batches.
- Windows: a real OneDrive folder on two PCs (owner), including Files On-Demand and an offline
  laptop that comes back after a week.
- Export, import and backup keep working with sync enabled, and restoring a backup on one PC
  does not silently overwrite the others (restore resets that device's sync state and asks).

## Decisions

1. **Decided (owner, 2026-12-07): Option A, shared cloud folder.** A server transport (Option B)
   stays possible later because the core is transport-independent.

Defaults for the remaining questions, used unless the owner changes them before phase 1 starts:

2. Page bodies in phase 1: **conflict copies** (simpler, nothing lost); Yjs is phase 2.
3. Settings: sync **content-level** settings (custom AI prompts, editor font and spacing, week
   start, trash retention); keep **per PC** window/interface size, start page, backup folder and
   schedule, update settings, MCP settings and every API key.
4. Sync passphrase: **separate** from the encryption-at-rest password (encryption at rest is not
   implemented yet, and the two protect different things).
5. Attachments: **sync by default**, with a per-file size limit (proposed 100 MB) above which a
   file is fetched on demand; the limit is a setting.

## Sync code (Brave Sync model, 2026-12-11)

Brave Sync v2 was read from its own sources (brave-core `components/brave_sync/crypto/crypto.cc`,
`time_limited_words.cc`, `qr_code_data.cc`, the "Brave Sync v2" wiki page and `brave/go-sync`):

- The first device makes a 32-byte random seed and shows it as 24 BIP39 words. Other devices
  type the words or scan a QR code. There is no account.
- HKDF-SHA512 of the seed gives an Ed25519 key pair that signs a timestamp to authenticate to
  Brave's go-sync server (tokens older than a day are refused).
- Data is encrypted with Chromium's "custom passphrase" feature, the passphrase forced to be the
  BIP39 words: scrypt (N = 2^13, r = 8, p = 11, salt kept on the server) gives an AES-128-CTR +
  HMAC key. The server sees only ciphertext plus metadata it needs (device name and type, item
  ids, versions, times) and deletes data not accessed for 12 months.
- The code shown on screen has a 25th word: the number of days since 2022-05-10, valid for about
  a day, so an old photo of the code is refused by the UI. The QR code holds
  `{"version":"2","sync_code_hex":…,"not_after":<now + 30 min>}`. Both limits are checked by the
  app only: the 24 words alone still derive every key.
- The seed is stored on the device encrypted by the operating system.

What Noesis takes, and why:

| Brave | Noesis | Why |
| --- | --- | --- |
| 32 random bytes as 24 BIP39 words | Same (`src/core/sync/syncCode.ts`) | 256 bits nobody chose; the checksum catches typos before a key is derived |
| scrypt over the words, salt on the server | HKDF-SHA256 over the 32 bytes, salt in `workspace.json` | Stretching protects weak secrets; a random 256-bit code needs none, so opening is instant |
| Key straight from the code | The code key unwraps a random per-folder data key | Lets a passphrase folder switch to a code without rewriting batches, and the code could be changed later without re-encrypting |
| Seed in OS-encrypted prefs | Code in Windows Credential Manager | Same idea, existing secret store |
| Words shown again on a synced device | **Show sync code** | Adding a PC needs no other channel |

Left out: the server, its Ed25519 sign-in and server-side device list (option A has no server; a
PC is removed by leaving sync on it, and a lost PC means making a new folder with a new code);
the 25th word and the QR code (an expiry would only be checked by our own UI, and Noesis runs on
PCs without cameras; revisit both with a mobile app). Since then the QR code was added for phones
(`NOESIS SYNC` for a folder, `NOESIS RELAY` for the sync server, each followed by the words' first four
letters), and the relay has a sign-in derived from the code.

Folder format 2: `workspace.json` = `{ format, version: 2, kdf: { name: "HKDF-SHA256", salt, info },
keys: { data, legacy? } }`. `keys.*` are 32-byte keys sealed with the code key (path bound as
`workspace.json#data` / `#legacy`). Files sealed with the data key start with `NSY2`; files from
format 1 (`NSY1`) are opened with `keys.legacy`. Switching a format-1 folder rewrites only
`workspace.json`. Two PCs switching the same folder at once would each make a different data key;
the UI says to switch on one PC only, and this case is not handled automatically.
