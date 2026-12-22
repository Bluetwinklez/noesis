/**
 * Inbox folder (Settings → Inbox folder, desktop only, off by default): scans the chosen folder
 * every few seconds while the app runs, also when it is hidden in the tray, and turns new `.md`
 * files into notes of the workspace that is open. See src/import/inbox.ts for how one scan works.
 */
import { create } from 'zustand';
import type { FailedFile, ScanResult } from '../import/inbox';
import { inboxFolder, isMobileApp } from '../lib/platform';
import { t } from '../i18n';
import { registerFlusher } from './pendingWrites';
import { errorMessage } from './services';
import { useApp } from './state';

export const INBOX_FOLDER_KEY = 'inbox-folder';
export const INBOX_ROUND_MS = 10_000;
const WARN_EVERY_MS = 60_000;

interface SavedInbox {
  /** Scanning is on only while this is the folder the Rust core remembers. */
  root: string | null;
  last: { at: number; imported: number } | null;
}

export interface InboxFolderState {
  root: string | null;
  running: boolean;
  lastScanAt: number | null;
  /** The last scan that made notes. */
  last: SavedInbox['last'];
  failed: FailedFile[];
  lastError: string | null;
}

const OFF: InboxFolderState = { root: null, running: false, lastScanAt: null, last: null, failed: [], lastError: null };
export const useInboxFolder = create<InboxFolderState>(() => OFF);

let inFlight: Promise<ScanResult | null> | null = null;
let stopRequested = false;
let scanner: { root: string; repos: unknown; scan(): Promise<ScanResult> } | null = null;
/** Problems already announced, so the same file does not cause a notice on every scan. */
let announced = new Set<string>();
let lastWarnAt: number | null = null;

function repos() {
  const r = useApp.getState().repos;
  if (!r) throw new Error('Noesis is still starting.');
  return r;
}

const saved = () => repos().settings.get<SavedInbox>(INBOX_FOLDER_KEY, { root: null, last: null });

/** Reads the folder and the last result from storage. */
export async function refreshInboxFolderState() {
  if (!useApp.getState().repos) return;
  const root = await inboxFolder.current();
  const s = await saved();
  // A folder without the user's go-ahead in this database (a restored backup, a crash before the
  // confirmation) is not scanned.
  if (root && root === s.root) useInboxFolder.setState({ root, last: s.last });
  else useInboxFolder.setState(OFF);
}

async function openScanner(root: string) {
  const r = repos();
  if (scanner?.root === root && scanner.repos === r) return scanner;
  const { createInboxScanner } = await import('../import/inbox');
  const { scan } = createInboxScanner({
    repos: r,
    files: inboxFolder.files,
    root,
    workspaceId: () => useApp.getState().workspaceId,
    inboxTitle: () => t('inboxFolder.pageTitle'),
    stopped: () => stopRequested,
    persist: async () => {
      await r.db.flushNow();
      // SQLite's WAL is not synced on every commit. Do it now, so that a power cut cannot undo
      // the notes of files that were already moved. Best effort: the files are kept either way.
      if (r.db.driver.kind === 'tauri') await r.db.get('PRAGMA wal_checkpoint(FULL)').catch((e) => console.warn('inbox folder: checkpoint', e));
    },
  });
  announced = new Set();
  scanner = { root, repos: r, scan };
  return scanner;
}

function announce(result: ScanResult) {
  const app = useApp.getState();
  const keys = result.failed.map((f) => `${f.name}\n${f.sig}\n${f.reason}`);
  const fresh = keys.filter((k) => !announced.has(k)).length;
  announced = new Set(keys);
  if (result.imported) app.toast(t('inboxFolder.imported', { n: result.imported }), 'success');
  if (fresh)
    app.toast(t('inboxFolder.failedToast', { n: fresh }), 'error', {
      label: t('nav.settings'),
      run: () => useApp.getState().navigate({ name: 'settings', section: 'inbox-folder' }),
    });
}

/** One scan; a call during a scan joins it. Resolves to null when the inbox is off. */
export function scanInboxFolder(): Promise<ScanResult | null> {
  inFlight ??= (async () => {
    const { root } = useInboxFolder.getState();
    if (!root || !useApp.getState().repos || !useApp.getState().workspaceId) return null;
    stopRequested = false;
    useInboxFolder.setState({ running: true });
    try {
      const result = await (await openScanner(root)).scan();
      const at = Date.now();
      useInboxFolder.setState({ lastScanAt: at, failed: result.failed, lastError: null });
      if (result.imported) {
        useApp.getState().bump();
        const last = { at, imported: result.imported };
        useInboxFolder.setState({ last });
        await repos().settings.set(INBOX_FOLDER_KEY, { root, last } satisfies SavedInbox);
      }
      announce(result);
      return result;
    } catch (e) {
      useInboxFolder.setState({ lastError: errorMessage(e) });
      throw e;
    } finally {
      useInboxFolder.setState({ running: false });
    }
  })().finally(() => {
    inFlight = null;
  });
  return inFlight;
}

/** "Scan now": also waits for files that were just dropped to settle, and takes them too. */
export async function scanInboxNow() {
  const result = await scanInboxFolder();
  if (!result?.waiting) return;
  const { SETTLE_MS } = await import('../import/inbox');
  await new Promise((resolve) => setTimeout(resolve, SETTLE_MS + 100));
  await scanInboxFolder();
}

/**
 * Picks the folder in the native dialog. `confirm` gets the folder and the number of `.md` files
 * already in it, which would be imported and moved too; without a yes the folder is forgotten.
 */
export async function chooseInboxFolder(confirm: (root: string, files: number) => Promise<boolean>) {
  const root = await inboxFolder.choose();
  if (!root) return;
  let ok = false;
  try {
    const { files } = await inboxFolder.files.list();
    ok = files.length === 0 || (await confirm(root, files.length));
    if (ok) await repos().settings.set(INBOX_FOLDER_KEY, { root, last: null } satisfies SavedInbox);
  } catch (e) {
    ok = false;
    throw e;
  } finally {
    if (!ok) await inboxFolder.forget();
  }
  if (!ok) return;
  useInboxFolder.setState({ ...OFF, root });
  await scanInboxNow();
}

/** Stops scanning and forgets the folder; notes and files stay. */
export async function stopInboxFolder() {
  stopRequested = true;
  useInboxFolder.setState({ root: null });
  await inFlight?.catch(() => undefined);
  // The markers of files that are imported but not moved stay, in case the folder is chosen again.
  await repos().settings.set(INBOX_FOLDER_KEY, { root: null, last: null } satisfies SavedInbox);
  await inboxFolder.forget();
  scanner = null;
  useInboxFolder.setState(OFF);
}

let loopStarted = false;
export function startInboxFolderLoop() {
  if (loopStarted || typeof window === 'undefined' || isMobileApp()) return;
  loopStarted = true;
  const tick = () => {
    if (!useInboxFolder.getState().root) return;
    void scanInboxFolder().catch((e) => {
      if (lastWarnAt !== null && Date.now() - lastWarnAt < WARN_EVERY_MS) return;
      lastWarnAt = Date.now();
      console.warn('inbox folder', e);
    });
  };
  // Quitting waits for the file being imported; the rest is left for the next start.
  registerFlusher(async () => {
    stopRequested = true;
    await inFlight?.catch(() => undefined);
  });
  void refreshInboxFolderState().catch((e) => console.warn('inbox folder', e));
  // No visibility check on purpose: notes should also arrive while the window is in the tray.
  setInterval(tick, INBOX_ROUND_MS);
}
