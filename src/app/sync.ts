/**
 * Runs sync through the sync server, a shared folder or OneDrive: setting it up, a sync round now and then, pausing and
 * leaving. The merge rules live in core/sync/engine.ts and the folder format in core/sync/folder.ts.
 */
import { create } from 'zustand';
import { useApp } from './state';
import { runAutoBackup } from './maintenance';
import { flushAllWrites } from './pendingWrites';
import { isTauri, secrets, syncFolder } from '../lib/platform';
import { oneDriveSyncTarget, usesOneDrive } from './onedrive';
import { beginRelay, deleteRelayChain, dropRelay, keepRelay, loadRelay, reconnectRelay, refreshRelay, relayErrorText, relaySyncTarget, SYNC_CODE_KEY, usesRelay } from './relay';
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
  type SyncFolderIO,
  type SyncFolderKind,
  type SyncFolderSession,
  type SyncSecret,
} from '../core/sync/folder';
import { canonicalSyncCode, generateSyncCode, InvalidSyncCodeError } from '../core/sync/syncCode';
import { isNetworkFailure } from '../core/sync/onedrive';
import { relayBackoffMs, RelayError } from '../core/sync/relay';
import { chunkSourcePages } from '../ingestion/chunker';
import { localHashEmbed } from '../search/vectors';
import type { Repos } from '../core/store';

/** Older sync folders (format 1) are opened with a passphrase the user chose. */
export const SYNC_PASSPHRASE_KEY = 'sync-passphrase';
/** Sync-code folders (format 2): the 24 words, kept in the credential store like Brave keeps its seed. */
export { SYNC_CODE_KEY };
const ROUND_MS = 2 * 60_000;
/** How often the sync server is asked for changes while Noesis is on screen (one small request each). */
const RELAY_CHECK_MS = 30_000;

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
  /** No connection to OneDrive or the sync server: rounds wait until it is back online instead of failing. */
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

type SyncTarget = Pick<typeof syncFolder, 'current' | 'forget'> & { files: SyncFolderIO };

/** The folder way to sync: a local folder on PCs, OneDrive over the web on phones. */
export function folderTarget(): SyncTarget {
  return usesOneDrive() ? oneDriveSyncTarget : syncFolder;
}

/** Where this device syncs: the sync server when it was set up that way, else its folder. */
export async function syncTarget(): Promise<SyncTarget> {
  await loadRelay();
  return usesRelay() ? relaySyncTarget : folderTarget();
}
let inFlight: Promise<void> | null = null;
/** Set once a round has finished: until something changes here or on the server, there is nothing to do. */
let settled = false;
let failures = 0;
let failedAt = 0;

/** A local folder syncs offline too; OneDrive and the sync server need the network. */
const needsNetwork = (): boolean => usesRelay() || usesOneDrive();

function waitingForNetwork(): boolean {
  return needsNetwork() && typeof navigator !== 'undefined' && navigator.onLine === false;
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
  const target = await syncTarget();
  if (usesRelay() && secret) {
    if (!('code' in secret)) throw new InvalidSyncCodeError('count');
    await reconnectRelay(secret.code);
  }
  const root = await target.current();
  if (!root) throw new Error('No sync folder is chosen.');
  if (session && session.root === root && !secret) return session.s;
  const use = secret ?? (await storedSecret());
  if (!use) throw new Error(useSync.getState().kind === 'passphrase' ? 'Enter the sync passphrase again to continue syncing.' : 'Enter the sync code again to continue syncing.');
  try {
    return opened(root, await openSyncFolder(target.files, use));
  } catch (e) {
    // The server never held a passphrase folder: do not let a false one ask for a passphrase.
    if (usesRelay() && e instanceof PassphraseNeededError) throw new RelayError('server');
    throw e;
  }
}

/** What the chosen folder holds, so the setup screen can offer a new code or ask for the existing one. */
export async function inspectChosenFolder(): Promise<SyncFolderKind> {
  return inspectSyncFolder(folderTarget().files);
}

/**
 * Turns sync on with the folder already chosen (`syncFolder.choose`, or a OneDrive folder on phones). Takes a backup first.
 * An empty folder is set up with `create` and a new code; a folder that already syncs is joined
 * with its sync code, or with the passphrase of a folder made by an earlier Noesis.
 */
export async function setupSync(opts: { secret: SyncSecret; deviceName: string; create?: boolean }) {
  const r = repos();
  await dropRelay();
  const secret = 'code' in opts.secret ? { code: (await canonicalSyncCode(opts.secret.code)) ?? opts.secret.code } : opts.secret;
  // Checks the secret (or sets up the empty folder) before anything changes on this PC.
  if (opts.create) {
    if (!('code' in secret)) throw new Error('A new sync folder is set up with a sync code.');
    const root = await folderTarget().current();
    if (!root) throw new Error('No sync folder is chosen.');
    opened(root, await createSyncFolder(folderTarget().files, secret.code));
  } else {
    await openSession(secret);
  }
  if (isTauri()) await runAutoBackup();
  await enableSync(r.db, { deviceName: opts.deviceName });
  await rememberSecret(secret);
  await syncNow();
}

/**
 * Turns sync on through the sync server: with a new code, which makes a chain there, or with the
 * code of another device, which joins its chain. Takes a backup first.
 */
async function setupRelay(code: string, deviceName: string, create: boolean) {
  const r = repos();
  session = null;
  settled = false;
  await beginRelay(code);
  let remembered = false;
  try {
    if (create) opened((await relaySyncTarget.current())!, await createSyncFolder(relaySyncTarget.files, code));
    else {
      try {
        await refreshRelay();
      } catch (e) {
        throw e instanceof RelayError && e.code === 'no_chain' ? new RelayError('join_none') : e;
      }
      await openSession({ code });
    }
    if (isTauri()) await runAutoBackup();
    // Kept before sync is turned on, so a crash in between cannot leave sync on without its code.
    remembered = true;
    await rememberSecret({ code });
    await keepRelay();
    await enableSync(r.db, { deviceName });
  } catch (e) {
    session = null;
    await dropRelay();
    if (remembered) await secrets.remove(SYNC_CODE_KEY);
    throw e;
  }
  await syncNow();
}

/** Starts a new sync chain on the server; the code is then shown for the other devices. */
export async function startRelaySync(deviceName: string) {
  await setupRelay(await generateSyncCode(), deviceName, true);
}

export async function joinRelaySync(code: string, deviceName: string) {
  const canonical = await canonicalSyncCode(code);
  if (!canonical) throw new InvalidSyncCodeError('checksum');
  await setupRelay(canonical, deviceName, false);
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
  const root = await folderTarget().current();
  if (!root) throw new Error('No sync folder is chosen.');
  const passphrase = await secrets.get(SYNC_PASSPHRASE_KEY);
  if (!passphrase) throw new Error('Enter the sync passphrase again to continue syncing.');
  const canonical = await canonicalSyncCode(code);
  if (!canonical) throw new InvalidSyncCodeError('checksum');
  await syncNow();
  opened(root, await switchToSyncCode(folderTarget().files, passphrase, canonical));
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
      await loadRelay();
      const r = repos();
      if ((await syncStatus(r.db)).mode !== 'on') return;
      // Notes keep saving on this device; they go out with the first round after the connection is back.
      if (waitingForNetwork()) {
        useSync.setState({ offline: true });
        return;
      }
      useSync.setState({ offline: false });
      // The folder list below answers from this; a chain that is gone is noticed here.
      if (usesRelay()) await refreshRelay();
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
        offline: false,
        unreadable: pull.unreadable.length,
        conflicts: [...pull.conflicts, ...st.conflicts].slice(0, 50),
      }));
      settled = true;
      failures = 0;
    } catch (e) {
      session = null;
      settled = false;
      failures++;
      failedAt = Date.now();
      if (e instanceof RelayError ? e.code === 'offline' : usesOneDrive() && isNetworkFailure(e)) {
        // A dropped connection is not a sync problem to show; the next round retries.
        useSync.setState({ offline: true });
        return;
      }
      useSync.setState((st) => ({ lastError: relayErrorText(e) ?? (e as Error).message, needs: secretNeededBy(e, st.kind) }));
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
  await (await syncTarget()).forget();
  session = null;
  settled = false;
  failures = 0;
  useSync.setState({ lastSyncAt: null, lastError: null, conflicts: [], unreadable: 0, kind: null, needs: null, offline: false });
  useSync.setState((st) => ({ rounds: st.rounds + 1 }));
}

/**
 * Removes the chain from the sync server, then leaves it here. Every device keeps its notes; the
 * others report that the chain is gone.
 */
export async function deleteSyncChain() {
  await inFlight?.catch(() => undefined);
  await deleteRelayChain();
  await leaveSync();
}

/**
 * The regular look at the sync server: one small request when nothing changed on either side, a full
 * round otherwise. After failures it waits longer and longer.
 */
async function checkRelay() {
  if (inFlight || waitingForNetwork()) return;
  const waited = Date.now() - failedAt;
  if (failures && waited >= 0 && waited < relayBackoffMs(failures)) return;
  const status = await syncStatus(repos().db);
  if (status.mode !== 'on') return;
  if (settled && !status.pending) {
    // A problem here is met again, and reported, by the round.
    const changed = await refreshRelay().catch(() => true);
    if (!changed) {
      useSync.setState({ lastSyncAt: Date.now() });
      return;
    }
  }
  await syncNow();
}

let loopStarted = false;
/**
 * Syncs every two minutes, when the window comes back into focus and when a phone is back online,
 * while sync is on. The sync server is asked more often while Noesis is on screen, and once more when
 * it leaves the screen, so that a note written on the phone is out before the phone is put away.
 */
export function startSyncLoop() {
  if (loopStarted || typeof window === 'undefined') return;
  loopStarted = true;
  const tick = () => {
    if (!useApp.getState().repos) return;
    void syncNow().catch((e) => console.warn('sync', e));
  };
  const check = () => {
    if (!useApp.getState().repos) return;
    void checkRelay().catch((e) => console.warn('sync', e));
  };
  void loadRelay().catch((e) => console.warn('sync', e));
  setTimeout(tick, 15_000);
  setInterval(() => (usesRelay() ? document.visibilityState === 'hidden' && check() : tick()), ROUND_MS);
  setInterval(() => usesRelay() && document.visibilityState === 'visible' && check(), RELAY_CHECK_MS);
  window.addEventListener('focus', tick);
  // Phones rarely fire focus; coming back to the app is the moment to catch up.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') tick();
    else if (usesRelay()) check();
  });
  window.addEventListener('online', tick);
  window.addEventListener('offline', () => {
    if (needsNetwork()) useSync.setState({ offline: true });
  });
}
