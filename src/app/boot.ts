import { setPdfJsLoader } from '../ingestion/extractors';
import { appInfo, isDesktopApp, isMobileApp, isTauri, previewInboxFolder, previewMarkdownFiles } from '../lib/platform';
import { openStore } from '../core/store';
import type { SqlDriver } from '../core/db/driver';
import { useApp } from './state';
import { applyTheme, loadSettings, startReminderLoop } from './services';
import { currentVersion, startUpdateLoop } from './updater';
import { startMcpIfEnabled } from '../mcp/host';
import { backupBeforeUpdate, LAST_RUN_VERSION_KEY, openStartPage, startMaintenance } from './maintenance';
import { t } from '../i18n';
import { flushAllWrites, hookQuit } from './pendingWrites';
import { recoverInterruptedSources } from './recover-sources';
import { startExternalWriteWatcher } from './externalWrites';

let bootPromise: Promise<void> | undefined;
/** React StrictMode mounts effects twice; initialize storage and recovery once. */
export function boot(): Promise<void> {
  return bootPromise ??= initializeApp();
}

async function initializeApp(): Promise<void> {
  setPdfJsLoader(async () => {
    const pdfjs = await import('pdfjs-dist');
    const worker = await import('pdfjs-dist/build/pdf.worker.min.mjs?url');
    pdfjs.GlobalWorkerOptions.workerSrc = worker.default;
    return pdfjs as never;
  });

  let driver: SqlDriver;
  if (isTauri()) {
    const info = await appInfo();
    if (info?.startupError) throw new Error(info.startupError);
    const { TauriDriver } = await import('../core/db/tauri-driver');
    driver = new TauriDriver();
  } else {
    const { WasmDriver } = await import('../core/db/wasm-driver');
    driver = await WasmDriver.open(new URLSearchParams(location.search).get('db') ?? 'main');
  }
  // After an update, keep a full backup of the data exactly as the previous version left it,
  // taken before any migration runs. A failed backup is reported but does not lock the user out.
  const appVersion = await currentVersion();
  let backupError: string | null = null;
  const repos = await openStore(driver, {
    beforeMigrate: async (db, versions) => {
      try {
        await backupBeforeUpdate(db, versions, { appVersion });
      } catch (e) {
        backupError = e instanceof Error ? e.message : String(e);
        console.warn('before-update backup', e);
      }
    },
  });
  await repos.settings.set(LAST_RUN_VERSION_KEY, appVersion);
  await recoverInterruptedSources(repos);
  useApp.setState({ repos, storageKind: driver.kind });
  await loadSettings();
  if (backupError) useApp.getState().toast(t('boot.beforeUpdateBackupFailed', { error: backupError }), 'error');

  // Validate the remembered workspace still exists.
  const list = await repos.workspaces.list();
  const cur = useApp.getState().workspaceId;
  if (!cur || !list.some((w) => w.id === cur)) useApp.setState({ workspaceId: list[0]?.id ?? null });

  window.addEventListener('online', () => useApp.setState({ online: true }));
  window.addEventListener('offline', () => useApp.setState({ online: false }));
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    const { prefs } = useApp.getState();
    if (prefs.theme === 'system') applyTheme(prefs);
  });
  // Finish delayed saves before the tab or window goes away.
  window.addEventListener('pagehide', () => void flushAllWrites());
  if (isDesktopApp()) void hookQuit();
  // A phone may stop an app in the background without warning, so save when it leaves the screen.
  if (isMobileApp())
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') void flushAllWrites();
    });
  await openStartPage();
  window.matchMedia('(prefers-reduced-motion: reduce)').addEventListener('change', () => applyTheme(useApp.getState().prefs));
  startReminderLoop();
  startMaintenance();
  void import('./sync').then(({ startSyncLoop }) => startSyncLoop());
  void import('./markdown-folder').then(({ startMarkdownFolderLoop }) => startMarkdownFolderLoop());
  void import('./inbox-folder').then(({ startInboxFolderLoop }) => startInboxFolderLoop());
  startUpdateLoop();
  startMcpIfEnabled();
  if (isDesktopApp()) startExternalWriteWatcher();
  // Dev-only handle for debugging and e2e diagnostics.
  if (import.meta.env.DEV) (window as unknown as { __noesis: typeof useApp }).__noesis = useApp;
  if (import.meta.env.DEV && !isTauri()) (window as unknown as { __noesisMarkdownFiles: typeof previewMarkdownFiles }).__noesisMarkdownFiles = previewMarkdownFiles;
  if (import.meta.env.DEV && !isTauri()) (window as unknown as { __noesisInbox: typeof previewInboxFolder }).__noesisInbox = previewInboxFolder;
}
