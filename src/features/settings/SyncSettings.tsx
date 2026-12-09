import { useEffect, useId, useState } from 'react';
import { FolderOpen, RefreshCw } from 'lucide-react';
import { useApp } from '../../app/state';
import { errorMessage } from '../../app/services';
import { leaveSync, pauseSync, resumeSync, setupSync, syncNow, unlockSync, useSync } from '../../app/sync';
import { syncStatus } from '../../core/sync/engine';
import { syncFolder } from '../../lib/platform';
import { relativeTime } from '../../lib/util';
import { useT } from '../../i18n';
import { Badge, Button, confirmDialog, Input, useAsync } from '../../components/ui';

const MIN_PASSPHRASE = 8;

/** A labelled control; the hint is its description, not part of its name. */
function Field({ label, hint, children }: { label: string; hint?: string; children: (ids: { id: string; describedBy?: string }) => React.ReactNode }) {
  const id = useId();
  const hintId = hint ? `${id}-hint` : undefined;
  return (
    <div className="space-y-1">
      <label htmlFor={id} className="block text-sm font-medium">
        {label}
      </label>
      {children({ id, describedBy: hintId })}
      {hint && (
        <p id={hintId} className="text-xs text-muted">
          {hint}
        </p>
      )}
    </div>
  );
}

export function SyncSettings() {
  const t = useT();
  const lang = useApp((s) => s.lang);
  const repos = useApp((s) => s.repos);
  const sync = useSync();
  const [folder, setFolder] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { data: status, reload } = useAsync(async () => (repos ? syncStatus(repos.db) : null), [repos, sync.rounds]);

  useEffect(() => {
    void syncFolder.current().then(setFolder);
  }, [sync.rounds]);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
      reload();
    }
  };

  if (!status) return null;
  const active = status.mode === 'on' || status.mode === 'paused' || status.mode === 'applying';

  return (
    <section className="space-y-5">
      <p className="rounded-lg bg-accent-soft/50 p-4 text-sm">{t('sync.intro')}</p>
      {active ? (
        <Status folder={folder} status={status} lang={lang} busy={busy} run={run} />
      ) : (
        <Setup folder={folder} setFolder={setFolder} busy={busy} run={run} />
      )}
      {(error || sync.lastError) && (
        <p role="alert" className="rounded-lg border border-danger/40 p-3 text-sm text-danger">
          {error ?? sync.lastError}
        </p>
      )}
    </section>
  );
}

function Setup({ folder, setFolder, busy, run }: { folder: string | null; setFolder: (f: string | null) => void; busy: boolean; run: (fn: () => Promise<void>) => Promise<void> }) {
  const t = useT();
  const [name, setName] = useState('');
  const [pass, setPass] = useState('');
  const [again, setAgain] = useState('');
  const mismatch = again.length > 0 && pass !== again;
  const ready = !!folder && pass.length >= MIN_PASSPHRASE && pass === again && !busy;
  return (
    <div className="space-y-4">
      <div role="group" aria-labelledby="sync-folder-label" className="space-y-1">
        <div id="sync-folder-label" className="text-sm font-medium">
          {t('sync.folder')}
        </div>
        <div className="flex items-center gap-2">
          <Button size="sm" onClick={() => void run(async () => setFolder(await syncFolder.choose()))} disabled={busy} aria-describedby="sync-folder-hint">
            <FolderOpen className="size-4" aria-hidden="true" /> {t('sync.chooseFolder')}
          </Button>
          <span className="truncate text-sm text-muted" data-testid="sync-folder" aria-live="polite">
            {folder ?? t('sync.noFolder')}
          </span>
        </div>
        <p id="sync-folder-hint" className="text-xs text-muted">
          {t('sync.folderHint')}
        </p>
      </div>
      <Field label={t('sync.deviceName')} hint={t('sync.deviceNameHint')}>
        {({ id, describedBy }) => (
          <Input id={id} aria-describedby={describedBy} value={name} maxLength={80} onChange={(e) => setName(e.target.value)} placeholder={t('sync.deviceNamePlaceholder')} />
        )}
      </Field>
      <Field label={t('sync.passphrase')} hint={t('sync.passphraseHint', { n: MIN_PASSPHRASE })}>
        {({ id, describedBy }) => <Input id={id} aria-describedby={describedBy} type="password" autoComplete="new-password" value={pass} onChange={(e) => setPass(e.target.value)} />}
      </Field>
      <Field label={t('sync.passphraseAgain')}>
        {({ id }) => (
          <Input id={id} type="password" autoComplete="new-password" value={again} onChange={(e) => setAgain(e.target.value)} aria-invalid={mismatch || undefined} />
        )}
      </Field>
      {mismatch && <p className="text-sm text-danger">{t('sync.passphraseMismatch')}</p>}
      <Button variant="primary" disabled={!ready} onClick={() => void run(() => setupSync({ passphrase: pass, deviceName: name.trim() || 'PC' }))}>
        {busy ? t('sync.working') : t('sync.turnOn')}
      </Button>
    </div>
  );
}

function Status({
  folder,
  status,
  lang,
  busy,
  run,
}: {
  folder: string | null;
  status: Awaited<ReturnType<typeof syncStatus>>;
  lang: string;
  busy: boolean;
  run: (fn: () => Promise<void>) => Promise<void>;
}) {
  const t = useT();
  const sync = useSync();
  const navigate = useApp((s) => s.navigate);
  const [pass, setPass] = useState('');
  const needsPass = !!sync.lastError && /passphrase/i.test(sync.lastError);
  const paused = status.mode === 'paused';
  return (
    <div className="space-y-4">
      <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-2 text-sm">
        <dt className="text-muted">{t('sync.status')}</dt>
        <dd>
          <Badge color={paused ? 'amber' : 'green'}>{paused ? t('sync.paused') : t('sync.on')}</Badge>
        </dd>
        <dt className="text-muted">{t('sync.folder')}</dt>
        <dd className="truncate">{folder ?? t('sync.noFolder')}</dd>
        <dt className="text-muted">{t('sync.deviceName')}</dt>
        <dd>{status.deviceName}</dd>
        <dt className="text-muted">{t('sync.lastSync')}</dt>
        <dd aria-live="polite">{sync.running ? t('sync.working') : sync.lastSyncAt ? relativeTime(sync.lastSyncAt, lang) : t('sync.never')}</dd>
        <dt className="text-muted">{t('sync.pending')}</dt>
        <dd>{status.pending}</dd>
        <dt className="text-muted">{t('sync.otherPcs')}</dt>
        <dd>
          {status.peers.length === 0
            ? t('sync.noPeers')
            : status.peers.map((p) => (
                <div key={p.device}>
                  {p.name} · {relativeTime(p.appliedAt, lang)}
                </div>
              ))}
        </dd>
      </dl>
      {sync.unreadable > 0 && <p className="text-sm text-muted">{t('sync.unreadable', { n: sync.unreadable })}</p>}
      {sync.conflicts.length > 0 && (
        <div className="space-y-1 text-sm">
          <div className="font-medium">{t('sync.conflicts', { n: sync.conflicts.length })}</div>
          {sync.conflicts.map((c, i) =>
            c.kind === 'page-content' ? (
              <button key={i} className="block text-left text-accent hover:underline" onClick={() => navigate({ name: 'page', id: c.copyId })}>
                {t('sync.conflictCopy')}
              </button>
            ) : (
              <div key={i} className="text-muted">
                {t(`sync.conflict.${c.kind}` as const)}
              </div>
            ),
          )}
        </div>
      )}
      {needsPass && (
        <div className="flex items-end gap-2">
          <Field label={t('sync.passphrase')}>
            {({ id }) => <Input id={id} type="password" autoComplete="current-password" value={pass} onChange={(e) => setPass(e.target.value)} />}
          </Field>
          <Button disabled={busy || !pass} onClick={() => void run(() => unlockSync(pass))}>
            {t('sync.unlock')}
          </Button>
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        <Button variant="primary" disabled={busy || paused} onClick={() => void run(syncNow)}>
          <RefreshCw className="size-4" aria-hidden="true" /> {t('sync.now')}
        </Button>
        <Button disabled={busy} onClick={() => void run(paused ? resumeSync : pauseSync)}>
          {paused ? t('sync.resume') : t('sync.pause')}
        </Button>
        <Button
          variant="danger"
          disabled={busy}
          onClick={() =>
            void run(async () => {
              if (await confirmDialog(t('sync.leave'), t('sync.leaveConfirm'), { danger: true })) await leaveSync();
            })
          }
        >
          {t('sync.leave')}
        </Button>
      </div>
    </div>
  );
}
