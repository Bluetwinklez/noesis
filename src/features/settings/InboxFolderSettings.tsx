import { useEffect, useState } from 'react';
import { FolderOpen, RefreshCw } from 'lucide-react';
import { useApp } from '../../app/state';
import { errorMessage } from '../../app/services';
import { chooseInboxFolder, refreshInboxFolderState, scanInboxNow, stopInboxFolder, useInboxFolder } from '../../app/inbox-folder';
import { relativeTime } from '../../lib/util';
import { useT } from '../../i18n';
import { Button, confirmDialog } from '../../components/ui';

const SHOWN = 50;

/** Settings → Inbox folder: `.md` files dropped into a folder become new notes. */
export function InboxFolderSettings() {
  const t = useT();
  const lang = useApp((s) => s.lang);
  const st = useInboxFolder();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void refreshInboxFolderState().catch((e) => setError(errorMessage(e)));
  }, []);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="space-y-5">
      <p className="rounded-lg bg-accent-soft/50 p-4 text-sm">{t('inboxFolder.intro')}</p>
      {st.root ? (
        <div className="space-y-4">
          <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-2 text-sm">
            <dt className="text-muted">{t('mdFolder.folder')}</dt>
            <dd className="truncate" title={st.root} data-testid="inbox-folder">
              {st.root}
            </dd>
            <dt className="text-muted">{t('inboxFolder.lastScan')}</dt>
            <dd>{st.running ? t('inboxFolder.working') : st.lastScanAt ? relativeTime(st.lastScanAt, lang) : t('sync.never')}</dd>
            <dt className="text-muted">{t('inboxFolder.lastResult')}</dt>
            <dd aria-live="polite" data-testid="inbox-last">
              {st.last ? t('inboxFolder.lastImport', { n: st.last.imported, when: relativeTime(st.last.at, lang) }) : t('inboxFolder.nothingYet')}
            </dd>
          </dl>
          <div className="flex flex-wrap gap-2">
            <Button variant="primary" disabled={busy} onClick={() => void run(scanInboxNow)}>
              <RefreshCw className="size-4" aria-hidden="true" /> {t('inboxFolder.scanNow')}
            </Button>
            <Button
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  if (await confirmDialog(t('mdFolder.stop'), t('inboxFolder.stopConfirm'))) await stopInboxFolder();
                })
              }
            >
              {t('mdFolder.stop')}
            </Button>
          </div>
          {st.failed.length > 0 && (
            <div className="space-y-1 rounded-lg border border-line p-3 text-sm">
              <h3 className="font-medium">{t('inboxFolder.failed')}</h3>
              <ul className="max-h-64 space-y-1 overflow-y-auto" data-testid="inbox-failed">
                {st.failed.slice(0, SHOWN).map((f) => (
                  <li key={f.name}>
                    <span className="font-medium break-all">{f.name}</span>
                    <span className="text-muted"> · {t(`inboxFolder.reason.${f.reason}`)}</span>
                  </li>
                ))}
              </ul>
              {st.failed.length > SHOWN && <p className="text-xs text-muted">{t('inboxFolder.failedMore', { n: st.failed.length - SHOWN })}</p>}
            </div>
          )}
        </div>
      ) : (
        <div className="space-y-1">
          <Button
            size="sm"
            disabled={busy}
            aria-describedby="inbox-folder-hint"
            onClick={() => void run(() => chooseInboxFolder((root, n) => confirmDialog(t('settings.inboxFolder'), t('inboxFolder.existing', { root, n }))))}
          >
            <FolderOpen className="size-4" aria-hidden="true" /> {t('mdFolder.choose')}
          </Button>
          <p id="inbox-folder-hint" className="text-xs text-muted">
            {t('inboxFolder.hint')}
          </p>
        </div>
      )}
      {(error || st.lastError) && (
        <p role="alert" className="rounded-lg border border-danger/40 p-3 text-sm text-danger">
          {error ?? st.lastError}
        </p>
      )}
    </section>
  );
}
