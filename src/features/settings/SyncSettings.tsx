import { useEffect, useState } from 'react';
import { Cloud, Copy, ExternalLink, FolderOpen, KeyRound, LogOut, QrCode, RefreshCw, Trash2 } from 'lucide-react';
import { useApp } from '../../app/state';
import { errorMessage } from '../../app/services';
import {
  currentSyncCode,
  deleteSyncChain,
  folderTarget,
  inspectChosenFolder,
  joinRelaySync,
  leaveSync,
  pauseSync,
  resumeSync,
  setupSync,
  startRelaySync,
  switchSyncToCode,
  syncNow,
  syncTarget,
  unlockSync,
  useSync,
} from '../../app/sync';
import { relayUrl, useRelay } from '../../app/relay';
import {
  cancelOneDriveSignIn,
  chooseOneDriveFolder,
  createOneDriveSyncFolder,
  listOneDriveSyncFolders,
  loadOneDrive,
  oneDriveConfig,
  oneDriveFolderLabel,
  signInToOneDrive,
  signOutOfOneDrive,
  useOneDrive,
  usesOneDrive,
} from '../../app/onedrive';
import type { DriveFolder } from '../../core/sync/onedrive';
import { syncStatus } from '../../core/sync/engine';
import type { SyncFolderKind } from '../../core/sync/folder';
import { isAndroidApp, isIosApp, isMobileApp, openExternal, syncFolder } from '../../lib/platform';
import { relativeTime } from '../../lib/util';
import { useT } from '../../i18n';
import { Badge, Button, confirmDialog, Input, useAsync } from '../../components/ui';
import { Field, NewSyncCode, SyncCodeInput, SyncCodeQr, SyncCodeWords } from './SyncCode';

export function SyncSettings() {
  const t = useT();
  const lang = useApp((s) => s.lang);
  const repos = useApp((s) => s.repos);
  const sync = useSync();
  const [folder, setFolder] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { data: status, reload } = useAsync(async () => (repos ? syncStatus(repos.db) : null), [repos, sync.rounds]);

  const relay = useRelay((s) => s.active);
  /** Set while this screen starts a new chain: its code is shown right away, for the other device. */
  const [started, setStarted] = useState(false);
  const active = status?.mode === 'on' || status?.mode === 'paused' || status?.mode === 'applying';

  // Setup is about the folder; the status shows wherever this device syncs now.
  useEffect(() => {
    void (async () => setFolder(await (active ? await syncTarget() : folderTarget()).current()))();
  }, [sync.rounds, active, relay]);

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

  return (
    <section className="space-y-5">
      {(error || sync.lastError) && (
        <p role="alert" className="rounded-lg border border-danger/40 p-3 text-sm text-danger">
          {error ?? sync.lastError}
        </p>
      )}
      {active ? (
        <Status folder={folder} status={status} lang={lang} busy={busy} run={run} relay={relay} showCode={relay && started} />
      ) : (
        <>
          <RelaySetup busy={busy} run={run} onStart={setStarted} />
          <details open={!relayUrl()} className="rounded-lg border border-line p-4">
            <summary className="cursor-pointer text-sm font-medium">{t(usesOneDrive() ? 'sync.otherWaysPhone' : 'sync.otherWays')}</summary>
            <div className="mt-4 space-y-4">
              <p className="rounded-lg bg-accent-soft/50 p-4 text-sm">{t(usesOneDrive() ? 'sync.introPhone' : 'sync.intro')}</p>
              <Setup folder={folder} setFolder={setFolder} busy={busy} run={run} />
            </div>
          </details>
        </>
      )}
      <p className="text-xs text-muted">{t('sync.noFiles')}</p>
    </section>
  );
}

const defaultDeviceName = (): string => (isIosApp() ? 'iPhone' : isAndroidApp() ? 'Android' : isMobileApp() ? 'Phone' : 'PC');

/** The recommended way: devices meet on the sync server, with nothing but the QR code or the 24 words. */
function RelaySetup({ busy, run, onStart }: { busy: boolean; run: (fn: () => Promise<void>) => Promise<void>; onStart: (started: boolean) => void }) {
  const t = useT();
  const [name, setName] = useState('');
  const [joining, setJoining] = useState(false);
  const [code, setCode] = useState<string | null>(null);
  const deviceName = name.trim() || defaultDeviceName();
  const start = () => {
    onStart(true);
    void run(() => startRelaySync(deviceName));
  };
  const join = (words: string) => {
    onStart(false);
    void run(() => joinRelaySync(words, deviceName));
  };
  return (
    <section aria-labelledby="sync-relay-title" className="space-y-4 rounded-lg border border-accent/40 bg-accent-soft/50 p-4">
      <div className="space-y-1">
        <h3 id="sync-relay-title" className="flex flex-wrap items-center gap-2 text-sm font-medium">
          {t('sync.relay.title')} <Badge color="green">{t('sync.relay.recommended')}</Badge>
        </h3>
        <p className="text-sm">{t('sync.relay.intro')}</p>
      </div>
      {!relayUrl() ? (
        <p className="text-sm text-muted">{t('sync.relay.notConfigured')}</p>
      ) : (
        <>
          <Field label={t('sync.relay.deviceName')}>
            {({ id }) => <Input id={id} value={name} maxLength={80} onChange={(e) => setName(e.target.value)} placeholder={defaultDeviceName()} />}
          </Field>
          {joining ? (
            <div className="space-y-3">
              <SyncCodeInput place="relay" onChange={setCode} onScan={join} hint={t('sync.relay.codeHint')} />
              <div className="flex flex-wrap gap-2">
                <Button variant="primary" disabled={busy || !code} onClick={() => join(code!)}>
                  {busy ? t('sync.working') : t('sync.relay.joinNow')}
                </Button>
                <Button disabled={busy} onClick={() => setJoining(false)}>
                  {t('common.cancel')}
                </Button>
              </div>
            </div>
          ) : (
            <div className="flex flex-wrap gap-2">
              <Button variant="primary" disabled={busy} onClick={start}>
                <RefreshCw className="size-4" aria-hidden="true" /> {busy ? t('sync.working') : t('sync.relay.start')}
              </Button>
              <Button disabled={busy} onClick={() => setJoining(true)}>
                <QrCode className="size-4" aria-hidden="true" /> {t('sync.relay.join')}
              </Button>
            </div>
          )}
        </>
      )}
    </section>
  );
}

function Setup({ folder, setFolder, busy, run }: { folder: string | null; setFolder: (f: string | null) => void; busy: boolean; run: (fn: () => Promise<void>) => Promise<void> }) {
  const t = useT();
  const [name, setName] = useState('');
  const [kind, setKind] = useState<SyncFolderKind | null>(null);
  const [code, setCode] = useState<string | null>(null);
  const [pass, setPass] = useState('');
  useEffect(() => {
    setKind(null);
    setCode(null);
    if (folder) void run(async () => setKind(await inspectChosenFolder()));
    // `run` is recreated on every render; the folder alone decides when to look again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [folder]);
  const ready = !!folder && !busy && (kind === 'passphrase' ? pass.length > 0 : !!code);
  const deviceName = name.trim() || (usesOneDrive() ? 'Phone' : 'PC');
  const turnOn = () =>
    run(() =>
      kind === 'passphrase'
        ? setupSync({ secret: { passphrase: pass }, deviceName })
        : setupSync({ secret: { code: code! }, deviceName, create: kind === 'empty' }),
    );
  return (
    <div className="space-y-4">
      {usesOneDrive() ? (
        <OneDriveFolderPicker setFolder={setFolder} busy={busy} run={run} />
      ) : (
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
      )}
      <Field label={t('sync.deviceName')} hint={t('sync.deviceNameHint')}>
        {({ id, describedBy }) => (
          <Input id={id} aria-describedby={describedBy} value={name} maxLength={80} onChange={(e) => setName(e.target.value)} placeholder={t('sync.deviceNamePlaceholder')} />
        )}
      </Field>
      {kind === 'empty' && <NewSyncCode onChange={setCode} />}
      {kind === 'code' && <SyncCodeInput place="folder" onChange={setCode} />}
      {kind === 'passphrase' && (
        <Field label={t('sync.passphrase')} hint={t('sync.passphraseLegacyHint')}>
          {({ id, describedBy }) => <Input id={id} aria-describedby={describedBy} type="password" autoComplete="current-password" value={pass} onChange={(e) => setPass(e.target.value)} />}
        </Field>
      )}
      <Button variant="primary" disabled={!ready} onClick={() => void turnOn()}>
        {busy ? t('sync.working') : t('sync.turnOn')}
      </Button>
    </div>
  );
}

/**
 * Phones: sign in to OneDrive with a device code, then pick the "Noesis Sync" folder the PCs
 * use (or make one). Reports the chosen folder's label through `setFolder`.
 */
function OneDriveFolderPicker({ setFolder, busy, run }: { setFolder: (f: string | null) => void; busy: boolean; run: (fn: () => Promise<void>) => Promise<void> }) {
  const t = useT();
  const od = useOneDrive();
  const [found, setFound] = useState<DriveFolder[] | null>(null);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    void loadOneDrive();
  }, []);
  useEffect(() => {
    setFolder(od.signedIn && od.folder ? oneDriveFolderLabel(od.folder) : null);
  }, [od.signedIn, od.folder, setFolder]);
  const pick = (f: DriveFolder) => run(() => chooseOneDriveFolder(f));
  const look = () => run(async () => setFound(await listOneDriveSyncFolders()));
  return (
    <div role="group" aria-labelledby="sync-folder-label" className="space-y-2">
      <div id="sync-folder-label" className="text-sm font-medium">
        {t('sync.folder')}
      </div>
      {!oneDriveConfig() ? (
        <p className="text-sm text-muted">{t('sync.od.notConfigured')}</p>
      ) : od.prompt ? (
        <div className="space-y-2 rounded-lg border border-line p-3" aria-live="polite">
          <p className="text-sm">{t('sync.od.codePrompt', { url: od.prompt.verificationUri })}</p>
          <p className="font-mono text-2xl tracking-widest" data-testid="onedrive-user-code">
            {od.prompt.userCode}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="primary" onClick={() => void openExternal(od.prompt!.verificationUri)}>
              <ExternalLink className="size-4" aria-hidden="true" /> {t('sync.od.openPage')}
            </Button>
            <Button
              size="sm"
              onClick={() =>
                void navigator.clipboard
                  .writeText(od.prompt!.userCode)
                  .then(() => setCopied(true))
                  .catch(() => setCopied(false))
              }
            >
              <Copy className="size-4" aria-hidden="true" /> {copied ? t('sync.codeCopied') : t('sync.od.copyCode')}
            </Button>
            <Button size="sm" onClick={cancelOneDriveSignIn}>
              {t('common.cancel')}
            </Button>
          </div>
          <p className="text-xs text-muted">{t('sync.od.waiting')}</p>
        </div>
      ) : !od.signedIn ? (
        <Button size="sm" disabled={busy || !od.loaded} onClick={() => void run(signInToOneDrive)}>
          <Cloud className="size-4" aria-hidden="true" /> {t('sync.od.signIn')}
        </Button>
      ) : od.folder ? (
        <div className="space-y-2">
          <p className="truncate text-sm" data-testid="sync-folder" aria-live="polite">
            {oneDriveFolderLabel(od.folder)}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  setFound(null);
                  await chooseOneDriveFolder(null);
                })
              }
            >
              {t('sync.od.change')}
            </Button>
            <Button size="sm" disabled={busy} onClick={() => void run(signOutOfOneDrive)}>
              <LogOut className="size-4" aria-hidden="true" /> {t('sync.od.signOut')}
            </Button>
          </div>
        </div>
      ) : (
        <div className="space-y-2">
          <p className="text-xs text-muted">
            {t('sync.od.signedIn')}. {t('sync.od.folderHint')}
          </p>
          <Button size="sm" disabled={busy} onClick={() => void look()}>
            <FolderOpen className="size-4" aria-hidden="true" /> {t('sync.od.find')}
          </Button>
          {found && found.length === 0 && <p className="text-sm text-muted">{t('sync.od.noneFound')}</p>}
          {found && found.length > 0 && (
            <ul className="space-y-1" aria-label={t('sync.od.find')}>
              {found.map((f) => (
                <li key={f.id} className="flex items-center justify-between gap-2 rounded-lg border border-line p-2 text-sm">
                  <span className="min-w-0 truncate">{oneDriveFolderLabel(f)}</span>
                  <Button size="sm" disabled={busy} onClick={() => void pick(f)}>
                    {t('sync.od.use')}
                  </Button>
                </li>
              ))}
            </ul>
          )}
          {found && (
            <Button size="sm" disabled={busy} onClick={() => void run(async () => void (await createOneDriveSyncFolder()))}>
              {t('sync.od.create')}
            </Button>
          )}
          <Button size="sm" disabled={busy} onClick={() => void run(signOutOfOneDrive)}>
            <LogOut className="size-4" aria-hidden="true" /> {t('sync.od.signOut')}
          </Button>
        </div>
      )}
    </div>
  );
}

/** Shows this device's sync code, to set up another one; `open` shows it at once. */
function ShowSyncCode({ relay, open }: { relay: boolean; open: boolean }) {
  const t = useT();
  const [code, setCode] = useState<string | null>(null);
  useEffect(() => {
    if (open) void currentSyncCode().then(setCode);
  }, [open]);
  return code ? (
    <div className="space-y-2">
      <p className={relay ? 'text-sm' : 'text-xs text-muted'}>{t(relay ? 'sync.relay.showCodeHint' : 'sync.showCodeHint')}</p>
      {relay && <SyncCodeQr code={code} place="relay" />}
      <SyncCodeWords code={code} />
      {!relay && <SyncCodeQr code={code} place="folder" />}
      <Button size="sm" onClick={() => setCode(null)}>
        {t('sync.hideCode')}
      </Button>
    </div>
  ) : (
    <Button size="sm" onClick={() => void currentSyncCode().then(setCode)}>
      <KeyRound className="size-4" aria-hidden="true" /> {t(relay ? 'sync.relay.addDevice' : 'sync.showCode')}
    </Button>
  );
}

/** Offered on folders made by an earlier Noesis: replaces the passphrase with a sync code. */
function SwitchToCode({ busy, run }: { busy: boolean; run: (fn: () => Promise<void>) => Promise<void> }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [code, setCode] = useState<string | null>(null);
  if (!open)
    return (
      <div className="space-y-2 rounded-lg border border-line p-3">
        <div className="text-sm font-medium">{t('sync.switchTitle')}</div>
        <p className="text-xs text-muted">{t('sync.switchHint')}</p>
        <Button size="sm" disabled={busy} onClick={() => setOpen(true)}>
          <KeyRound className="size-4" aria-hidden="true" /> {t('sync.switchStart')}
        </Button>
      </div>
    );
  return (
    <div className="space-y-3 rounded-lg border border-line p-3">
      <NewSyncCode onChange={setCode} />
      <p className="text-xs text-muted">{t('sync.switchOnePc')}</p>
      <div className="flex gap-2">
        <Button
          variant="primary"
          disabled={busy || !code}
          onClick={() =>
            void run(async () => {
              if (await confirmDialog(t('sync.switchTitle'), t('sync.switchConfirm'))) await switchSyncToCode(code!);
            })
          }
        >
          {t('sync.switchNow')}
        </Button>
        <Button disabled={busy} onClick={() => setOpen(false)}>
          {t('common.cancel')}
        </Button>
      </div>
    </div>
  );
}

function Status({
  folder,
  status,
  lang,
  busy,
  run,
  relay,
  showCode,
}: {
  folder: string | null;
  status: Awaited<ReturnType<typeof syncStatus>>;
  lang: string;
  busy: boolean;
  run: (fn: () => Promise<void>) => Promise<void>;
  relay: boolean;
  showCode: boolean;
}) {
  const t = useT();
  const sync = useSync();
  const navigate = useApp((s) => s.navigate);
  const [pass, setPass] = useState('');
  const [code, setCode] = useState<string | null>(null);
  // Before the first round of this session the folder is read once to know its format.
  const { data: folderKind } = useAsync(async () => (relay ? 'code' : sync.kind ? sync.kind : folder ? inspectChosenFolder().catch(() => null) : null), [relay, sync.kind, folder]);
  const kind = relay ? 'code' : (sync.kind ?? folderKind ?? null);
  const paused = status.mode === 'paused';
  return (
    <div className="space-y-4">
      <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-2 text-sm">
        <dt className="text-muted">{t('sync.status')}</dt>
        <dd>
          <Badge color={paused ? 'amber' : 'green'}>{paused ? t('sync.paused') : t('sync.on')}</Badge>
        </dd>
        <dt className="text-muted">{t(relay ? 'sync.relay.place' : 'sync.folder')}</dt>
        <dd className="truncate">{folder ?? t('sync.noFolder')}</dd>
        <dt className="text-muted">{t(relay ? 'sync.relay.thisDevice' : 'sync.deviceName')}</dt>
        <dd>{status.deviceName}</dd>
        <dt className="text-muted">{t('sync.lastSync')}</dt>
        <dd aria-live="polite">{sync.running ? t('sync.working') : sync.offline ? t('mobile.sync.offline') : sync.lastSyncAt ? relativeTime(sync.lastSyncAt, lang) : t('sync.never')}</dd>
        <dt className="text-muted">{t('sync.pending')}</dt>
        <dd>{status.pending}</dd>
        <dt className="text-muted">{t(relay ? 'sync.relay.otherDevices' : 'sync.otherPcs')}</dt>
        <dd>
          {status.peers.length === 0
            ? t(relay ? 'sync.relay.noPeers' : 'sync.noPeers')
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
      {sync.needs === 'passphrase' && (
        <div className="flex items-end gap-2">
          <Field label={t('sync.passphrase')}>
            {({ id }) => <Input id={id} type="password" autoComplete="current-password" value={pass} onChange={(e) => setPass(e.target.value)} />}
          </Field>
          <Button disabled={busy || !pass} onClick={() => void run(() => unlockSync({ passphrase: pass }))}>
            {t('sync.unlock')}
          </Button>
        </div>
      )}
      {sync.needs === 'code' && (
        <div className="space-y-2">
          <SyncCodeInput place={relay ? 'relay' : 'folder'} onChange={setCode} label={t('sync.codeAgain')} hint={relay ? t('sync.relay.codeHint') : undefined} />
          <Button disabled={busy || !code} onClick={() => void run(() => unlockSync({ code: code! }))}>
            {t('sync.unlock')}
          </Button>
        </div>
      )}
      {!sync.needs && kind === 'code' && <ShowSyncCode relay={relay} open={showCode} />}
      {!sync.needs && kind === 'passphrase' && <SwitchToCode busy={busy} run={run} />}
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
              if (await confirmDialog(t(relay ? 'sync.relay.leave' : 'sync.leave'), t(relay ? 'sync.relay.leaveConfirm' : 'sync.leaveConfirm'), { danger: true })) await leaveSync();
            })
          }
        >
          {t(relay ? 'sync.relay.leave' : 'sync.leave')}
        </Button>
        {relay && (
          <Button
            variant="danger"
            disabled={busy}
            onClick={() =>
              void run(async () => {
                if (await confirmDialog(t('sync.relay.delete'), t('sync.relay.deleteConfirm'), { danger: true })) await deleteSyncChain();
              })
            }
          >
            <Trash2 className="size-4" aria-hidden="true" /> {t('sync.relay.delete')}
          </Button>
        )}
      </div>
    </div>
  );
}
