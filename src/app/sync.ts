/**
 * Runs sync through the shared folder: setting it up, a sync round now and then, pausing and
 * leaving. The merge rules live in core/sync/engine.ts and the folder format in core/sync/folder.ts.
 */
import { create } from 'zustand';
import { useApp } from './state';
import { runAutoBackup } from './maintenance';
import { flushAllWrites } from './pendingWrites';
import { isTauri, secrets, syncFolder } from '../lib/platform';
import { disableSync, enableSync, resetSync, syncStatus, type SyncConflict } from '../core/sync/engine';
import { openSyncFolder, syncWithFolder, type SyncFolderSession } from '../core/sync/folder';
import { chunkSourcePages } from '../ingestion/chunker';
import { localHashEmbed } from '../search/vectors';
import type { Repos } from '../core/store';

export const SYNC_PASSPHRASE_KEY = 'sync-passphrase';
const ROUND_MS = 2 * 60_000;

export interface SyncUiState {
  running: boolean;
  lastSyncAt: number | null;
  lastError: string | null;
  /** Conflicts reported by recent rounds (newest first, capped). */
  conflicts: SyncConflict[];
  /** Files that could not be read yet (still uploading, or damaged). */
  unreadable: number;
  /** Bumped after each round so status panels re-read the database. */
  rounds: number;
}

export const useSync = create<SyncUiState>(() => ({ running: false, lastSyncAt: null, lastError: null, conflicts: [], unreadable: 0, rounds: 0 }));

let session: { root: string; s: SyncFolderSession } | null = null;
let inFlight: Promise<void> | null = null;

function repos(): Repos {
  const r = useApp.getState().repos;
  if (!r) throw new Error('Noesis is still starting.');
  return r;
}

async function openSession(passphrase?: string, create = false): Promise<SyncFolderSession> {
  const root = await syncFolder.current();
  if (!root) throw new Error('No sync folder is chosen.');
  if (session && session.root === root && !passphrase) return session.s;
  const pass = passphrase ?? (await secrets.get(SYNC_PASSPHRASE_KEY));
  if (!pass) throw new Error('Enter the sync passphrase again to continue syncing.');
  const s = await openSyncFolder(syncFolder.files, pass, { create });
  session = { root, s };
  return s;
}

/** Turns sync on with the folder already chosen (`syncFolder.choose`). Takes a backup first. */
export async function setupSync(opts: { passphrase: string; deviceName: string }) {
  const r = repos();
  // Checks the passphrase (or sets up the empty folder) before anything changes on this PC.
  await openSession(opts.passphrase, true);
  if (isTauri()) await runAutoBackup();
  await enableSync(r.db, { deviceName: opts.deviceName });
  await secrets.set(SYNC_PASSPHRASE_KEY, opts.passphrase);
  await syncNow();
}

/** Enters the passphrase again (after it was removed from this PC's credential store). */
export async function unlockSync(passphrase: string) {
  await openSession(passphrase);
  await secrets.set(SYNC_PASSPHRASE_KEY, passphrase);
  await syncNow();
}

/** Re-chunks sources that another PC added or changed; their vectors are made on this PC. */
async function reindexSources(r: Repos, ids: string[]) {
  for (const id of ids) {
    const src = await r.sources.get(id);
    if (!src || !src.text_content) continue;
    const { chunks } = chunkSourcePages([{ pageNumber: null, text: src.text_content }]);
    await r.sources.replaceChunks(
      id,
      chunks.map((c) => ({ text: c.text, pageNumber: c.pageNumber, charStart: c.charStart, charEnd: c.charEnd, embedding: c.public ? localHashEmbed(c.text) : null })),
      null,
    );
  }
}

/** One sync round; a round already running is joined instead of starting another. */
export function syncNow(): Promise<void> {
  inFlight ??= (async () => {
    useSync.setState({ running: true });
    try {
      const r = repos();
      if ((await syncStatus(r.db)).mode !== 'on') return;
      const s = await openSession();
      // Typing not yet saved goes out with this round instead of being replaced by a merge.
      await flushAllWrites();
      const { pull } = await syncWithFolder(r.db, s);
      if (pull.touchedSources.length) await reindexSources(r, pull.touchedSources);
      if (pull.batches) {
        const app = useApp.getState();
        // Only a changed body reloads an open editor; a renamed or moved page refreshes in place.
        for (const id of pull.changedBodies) app.markPageReplaced(id);
        app.bump();
      }
      useSync.setState((st) => ({
        lastSyncAt: Date.now(),
        lastError: null,
        unreadable: pull.unreadable.length,
        conflicts: [...pull.conflicts, ...st.conflicts].slice(0, 50),
      }));
    } catch (e) {
      session = null;
      useSync.setState({ lastError: (e as Error).message });
      throw e;
    } finally {
      useSync.setState((st) => ({ running: false, rounds: st.rounds + 1 }));
      inFlight = null;
    }
  })();
  return inFlight;
}

export async function pauseSync() {
  await disableSync(repos().db);
  useSync.setState((st) => ({ rounds: st.rounds + 1 }));
}

export async function resumeSync() {
  const r = repos();
  const { deviceName } = await syncStatus(r.db);
  await enableSync(r.db, { deviceName });
  await syncNow();
}

/** Stops syncing on this PC and forgets its sync identity; the folder and other PCs keep their data. */
export async function leaveSync() {
  const r = repos();
  await r.db.transaction((tx) => resetSync(tx));
  await secrets.remove(SYNC_PASSPHRASE_KEY);
  await syncFolder.forget();
  session = null;
  useSync.setState({ lastSyncAt: null, lastError: null, conflicts: [], unreadable: 0 });
  useSync.setState((st) => ({ rounds: st.rounds + 1 }));
}

let loopStarted = false;
/** Syncs every two minutes and when the window comes back into focus, while sync is on. */
export function startSyncLoop() {
  if (loopStarted || typeof window === 'undefined') return;
  loopStarted = true;
  const tick = () => {
    if (!useApp.getState().repos) return;
    void syncNow().catch((e) => console.warn('sync', e));
  };
  setTimeout(tick, 15_000);
  setInterval(tick, ROUND_MS);
  window.addEventListener('focus', tick);
}
