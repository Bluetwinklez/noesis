/**
 * Runs sync through the shared folder: setting it up, a sync round now and then, pausing and
 * leaving. The merge rules live in core/sync/engine.ts and the folder format in core/sync/folder.ts.
 */
import { create } from 'zustand';
import { useApp } from './state';
import { runAutoBackup } from './maintenance';
import { flushAllWrites } from './pendingWrites';
import { isTauri, secrets, syncFolder } from '../lib/platform';
import { oneDriveSyncTarget, usesOneDrive } from './onedrive';
import { disableSync, enableSync, resetSync, syncStatus, type SyncConflict } from '../core/sync/engine';
import {
  createSyncFolder,
  inspectSyncFolder,
  openSyncFolder,
  PassphraseNeededError,
  switchToSyncCode,
  SyncCodeNeededError,
  syncWithFolder,
  WrongPassphraseError,
  WrongSyncCodeError,
  type SyncFolderKind,
  type SyncFolderSession,
  type SyncSecret,
} from '../core/sync/folder';
import { canonicalSyncCode, InvalidSyncCodeError } from '../core/sync/syncCode';
import { isNetworkFailure } from '../core/sync/onedrive';
import { chunkSourcePages } from '../ingestion/chunker';
import { localHashEmbed } from '../search/vectors';
import type { Repos } from '../core/store';

/** Older sync folders (format 1) are opened with a passphrase the user chose. */
export const SYNC_PASSPHRASE_KEY = 'sync-passphrase';
/** Sync-code folders (format 2): the 24 words, kept in the credential store like Brave keeps its seed. */
export const SYNC_CODE_KEY = 'sync-code';
const ROUND_MS = 2 * 60_000;

/** Which secret the user has to type for syncing to go on, from the error that stopped it. */
export type SyncSecretNeeded = 'code' | 'passphrase' | null;

export function secretNeededBy(e: unknown, kind: SyncFolderKind | null): SyncSecretNeeded {
  if (e instanceof SyncCodeNeededError || e instanceof WrongSyncCodeError) return 'code';
  if (e instanceof PassphraseNeededError || e instanceof WrongPassphraseError) return 'passphrase';
  if (e instanceof InvalidSyncCodeError) return 'code';
  if (e instanceof Error && /Enter the sync (code|passphrase) again/.test(e.message)) return kind === 'passphrase' ? 'passphrase' : 'code';
  return null;
}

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
  /** The folder's format once it has been opened: a sync code, or an older passphrase. */
  kind: SyncFolderKind | null;
  /** Set when syncing stopped until the user types the sync code or passphrase. */
  needs: SyncSecretNeeded;
  /** A phone with no connection: rounds wait until it is back online instead of failing. */
  offline: boolean;
}

export const useSync = create<SyncUiState>(() => ({
  running: false,
  lastSyncAt: null,
  lastError: null,
  conflicts: [],
  unreadable: 0,
  rounds: 0,
  kind: null,
  needs: null,
  offline: false,
}));

let session: { root: string; s: SyncFolderSession } | null = null;

/** Where the sync folder is: a local folder on PCs, OneDrive over the web on phones. */
export function syncTarget(): Pick<typeof syncFolder, 'current' | 'forget' | 'files'> {
  return usesOneDrive() ? oneDriveSyncTarget : syncFolder;
}
let inFlight: Promise<void> | null = null;

/** Only the OneDrive target needs the network; a local folder syncs offline too. */
function waitingForNetwork(): boolean {
  return usesOneDrive() && typeof navigator !== 'undefined' && navigator.onLine === false;
}

function repos(): Repos {
  const r = useApp.getState().repos;
  if (!r) throw new Error('Noesis is still starting.');
  return r;
}

async function storedSecret(): Promise<SyncSecret | null> {
  const code = await secrets.get(SYNC_CODE_KEY);
  if (code) return { code };
  const passphrase = await secrets.get(SYNC_PASSPHRASE_KEY);
  return passphrase ? { passphrase } : null;
}

/** Keeps exactly one secret for the folder on this PC. */
async function rememberSecret(secret: SyncSecret) {
  if ('code' in secret) {
    await secrets.set(SYNC_CODE_KEY, secret.code);
    await secrets.remove(SYNC_PASSPHRASE_KEY);
  } else {
    await secrets.set(SYNC_PASSPHRASE_KEY, secret.passphrase);
    await secrets.remove(SYNC_CODE_KEY);
  }
}

function opened(root: string, s: SyncFolderSession): SyncFolderSession {
  session = { root, s };
  useSync.setState({ kind: s.kind, needs: null });
  return s;
}

async function openSession(secret?: SyncSecret): Promise<SyncFolderSession> {
  const root = await syncTarget().current();
  if (!root) throw new Error('No sync folder is chosen.');
  if (session && session.root === root && !secret) return session.s;
  const use = secret ?? (await storedSecret());
  if (!use) throw new Error(useSync.getState().kind === 'passphrase' ? 'Enter the sync passphrase again to continue syncing.' : 'Enter the sync code again to continue syncing.');
  return opened(root, await openSyncFolder(syncTarget().files, use));
}

/** What the chosen folder holds, so the setup screen can offer a new code or ask for the existing one. */
export async function inspectChosenFolder(): Promise<SyncFolderKind> {
  return inspectSyncFolder(syncTarget().files);
}

/**
 * Turns sync on with the folder already chosen (`syncFolder.choose`, or a OneDrive folder on phones). Takes a backup first.
 * An empty folder is set up with `create` and a new code; a folder that already syncs is joined
 * with its sync code, or with the passphrase of a folder made by an earlier Noesis.
 */
export async function setupSync(opts: { secret: SyncSecret; deviceName: string; create?: boolean }) {
  const r = repos();
  const secret = 'code' in opts.secret ? { code: (await canonicalSyncCode(opts.secret.code)) ?? opts.secret.code } : opts.secret;
  // Checks the secret (or sets up the empty folder) before anything changes on this PC.
  if (opts.create) {
    if (!('code' in secret)) throw new Error('A new sync folder is set up with a sync code.');
    const root = await syncTarget().current();
    if (!root) throw new Error('No sync folder is chosen.');
    opened(root, await createSyncFolder(syncTarget().files, secret.code));
  } else {
    await openSession(secret);
  }
  if (isTauri()) await runAutoBackup();
  await enableSync(r.db, { deviceName: opts.deviceName });
  await rememberSecret(secret);
  await syncNow();
}

/** Enters the sync code or passphrase again (after another PC switched the folder, or the credential store lost it). */
export async function unlockSync(secret: SyncSecret) {
  const use = 'code' in secret ? { code: (await canonicalSyncCode(secret.code)) ?? secret.code } : secret;
  await openSession(use);
  await rememberSecret(use);
  await syncNow();
}

/** The sync code of this PC's folder, to set up another PC. Null for an older passphrase folder. */
export async function currentSyncCode(): Promise<string | null> {
  return secrets.get(SYNC_CODE_KEY);
}

/**
 * Switches an older passphrase folder to a sync code (on this PC only; the other PCs then ask
 * for the code). Changes not yet sent go out first, so nothing waits behind the switch.
 */
export async function switchSyncToCode(code: string) {
  const root = await syncTarget().current();
  if (!root) throw new Error('No sync folder is chosen.');
  const passphrase = await secrets.get(SYNC_PASSPHRASE_KEY);
  if (!passphrase) throw new Error('Enter the sync passphrase again to continue syncing.');
  const canonical = await canonicalSyncCode(code);
  if (!canonical) throw new InvalidSyncCodeError('checksum');
  await syncNow();
  opened(root, await switchToSyncCode(syncTarget().files, passphrase, canonical));
  await rememberSecret({ code: canonical });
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
      // Notes keep saving on the phone; they go out with the first round after the connection is back.
      if (waitingForNetwork()) {
        useSync.setState({ offline: true });
        return;
      }
      useSync.setState({ offline: false });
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
      if (usesOneDrive() && isNetworkFailure(e)) {
        // A dropped connection is not a sync problem to show; the next round retries.
        useSync.setState({ offline: true });
        return;
      }
      useSync.setState((st) => ({ lastError: (e as Error).message, needs: secretNeededBy(e, st.kind) }));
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
  await secrets.remove(SYNC_CODE_KEY);
  await syncTarget().forget();
  session = null;
  useSync.setState({ lastSyncAt: null, lastError: null, conflicts: [], unreadable: 0, kind: null, needs: null, offline: false });
  useSync.setState((st) => ({ rounds: st.rounds + 1 }));
}

let loopStarted = false;
/** Syncs every two minutes, when the window comes back into focus and when a phone is back online, while sync is on. */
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
  // Phones rarely fire focus; coming back to the app is the moment to catch up.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') tick();
  });
  window.addEventListener('online', tick);
  window.addEventListener('offline', () => {
    if (usesOneDrive()) useSync.setState({ offline: true });
  });
}
