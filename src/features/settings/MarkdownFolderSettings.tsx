import { useEffect, useState } from 'react';
import { FolderOpen, RefreshCw } from 'lucide-react';
import { useApp } from '../../app/state';
import { errorMessage } from '../../app/services';
import { chooseMarkdownFolder, refreshMarkdownFolderState, stopMarkdownFolder, updateMarkdownFolder, useMarkdownFolder } from '../../app/markdown-folder';
import { relativeTime } from '../../lib/util';
import { useT } from '../../i18n';
import { Button, confirmDialog } from '../../components/ui';

/** Settings → Markdown folder: a one-way, readable Markdown copy of the workspace. */
export function MarkdownFolderSettings() {
  const t = useT();
  const lang = useApp((s) => s.lang);
  const st = useMarkdownFolder();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void refreshMarkdownFolderState();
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
      <p className="rounded-lg bg-accent-soft/50 p-4 text-sm">{t('mdFolder.intro')}</p>
      {st.root ? (
        <div className="space-y-4">
          <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-2 text-sm">
            <dt className="text-muted">{t('mdFolder.folder')}</dt>
            <dd className="truncate" data-testid="md-folder">
              {st.root}
            </dd>
            <dt className="text-muted">{t('mdFolder.lastUpdate')}</dt>
            <dd aria-live="polite">{st.running ? t('mdFolder.working') : st.lastRunAt ? relativeTime(st.lastRunAt, lang) : t('sync.never')}</dd>
            <dt className="text-muted">{t('mdFolder.files')}</dt>
            <dd data-testid="md-folder-files">{st.files}</dd>
          </dl>
          <div className="flex flex-wrap gap-2">
            <Button variant="primary" disabled={busy} onClick={() => void run(updateMarkdownFolder)}>
              <RefreshCw className="size-4" aria-hidden="true" /> {t('mdFolder.updateNow')}
            </Button>
            <Button
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  if (await confirmDialog(t('mdFolder.stop'), t('mdFolder.stopConfirm'))) await stopMarkdownFolder();
                })
              }
            >
              {t('mdFolder.stop')}
            </Button>
          </div>
        </div>
      ) : (
        <div className="space-y-1">
          <Button size="sm" onClick={() => void run(chooseMarkdownFolder)} disabled={busy} aria-describedby="md-folder-hint">
            <FolderOpen className="size-4" aria-hidden="true" /> {t('mdFolder.choose')}
          </Button>
          <p id="md-folder-hint" className="text-xs text-muted">
            {t('mdFolder.hint')}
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
