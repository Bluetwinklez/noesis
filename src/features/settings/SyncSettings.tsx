import { useEffect, useId, useState } from 'react';
import { createPortal } from 'react-dom';
import { Cloud, Copy, ExternalLink, FolderOpen, KeyRound, LogOut, QrCode, RefreshCw } from 'lucide-react';
import { useApp } from '../../app/state';
import { errorMessage } from '../../app/services';
import { currentSyncCode, inspectChosenFolder, leaveSync, pauseSync, resumeSync, setupSync, switchSyncToCode, syncNow, syncTarget, unlockSync, useSync } from '../../app/sync';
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
import { generateSyncCode, isValidSyncCode, splitSyncCode, SYNC_CODE_WORDS, syncCodeFromQr, syncCodeQrText } from '../../core/sync/syncCode';
import { openExternal, syncFolder } from '../../lib/platform';
import { encodeQr, qrSvgPath } from '../../lib/qr';
import { canScanQr, cancelQrScan, scanQrCode } from '../../lib/qrScanner';
import { relativeTime } from '../../lib/util';
import { useT } from '../../i18n';
import { Badge, Button, confirmDialog, Input, Textarea, useAsync } from '../../components/ui';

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
    void syncTarget().current().then(setFolder);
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
      <p className="rounded-lg bg-accent-soft/50 p-4 text-sm">{t(usesOneDrive() ? 'sync.introPhone' : 'sync.intro')}</p>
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

/** The 24 words in numbered columns, with a copy button. */
function SyncCodeWords({ code }: { code: string }) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  const words = code.split(' ');
  return (
    <div className="space-y-2">
      <ol className="grid grid-cols-3 gap-x-4 gap-y-1 rounded-lg border border-line p-3 font-mono text-sm sm:grid-cols-4" aria-label={t('sync.codeWords')} data-testid="sync-code">
        {words.map((w, i) => (
          <li key={i} className="flex gap-2">
            <span className="w-5 text-right text-muted">{i + 1}.</span>
            <span>{w}</span>
          </li>
        ))}
      </ol>
      <Button
        size="sm"
        onClick={() =>
          void navigator.clipboard
            .writeText(code)
            .then(() => setCopied(true))
            .catch(() => setCopied(false))
        }
      >
        <Copy className="size-4" aria-hidden="true" /> {copied ? t('sync.codeCopied') : t('sync.copyCode')}
      </Button>
    </div>
  );
}

/** The sync code as a QR code, for a phone to scan. Always dark on white, whatever the theme. */
function SyncCodeQr({ code }: { code: string }) {
  const t = useT();
  const [qr, setQr] = useState<{ size: number; path: string } | null>(null);
  useEffect(() => {
    let live = true;
    void syncCodeQrText(code).then((text) => {
      const q = encodeQr(text);
      if (live) setQr({ size: q.size + 8, path: qrSvgPath(q, 4) });
    });
    return () => {
      live = false;
    };
  }, [code]);
  if (!qr) return null;
  return (
    <figure className="space-y-1">
      <svg viewBox={`0 0 ${qr.size} ${qr.size}`} role="img" aria-label={t('sync.qrLabel')} className="size-48 rounded-md" shapeRendering="crispEdges" data-testid="sync-code-qr">
        <rect width={qr.size} height={qr.size} fill="#fff" />
        <path d={qr.path} fill="#000" />
      </svg>
      <figcaption className="text-xs text-muted">{t('sync.qrHint')}</figcaption>
    </figure>
  );
}

/** Shown over the camera picture while a QR code is scanned. */
function ScanOverlay() {
  const t = useT();
  return createPortal(
    <div className="fixed inset-0 z-[100] flex flex-col items-center justify-between p-6 pb-[max(1.5rem,env(safe-area-inset-bottom))] pt-[max(1.5rem,env(safe-area-inset-top))]">
      <p className="rounded-lg bg-black/70 px-3 py-2 text-center text-sm text-white" role="status">
        {t('sync.scanning')}
      </p>
      <div className="size-64 rounded-2xl border-4 border-white/90" aria-hidden="true" />
      <Button onClick={() => void cancelQrScan()}>{t('common.cancel')}</Button>
    </div>,
    document.body,
  );
}

/** A new code for the user to write down; `onChange` gets it once they confirm they saved it. */
function NewSyncCode({ onChange }: { onChange: (code: string | null) => void }) {
  const t = useT();
  const [code, setCode] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  useEffect(() => {
    void generateSyncCode().then(setCode);
  }, []);
  useEffect(() => onChange(saved ? code : null), [saved, code, onChange]);
  if (!code) return null;
  return (
    <div className="space-y-2">
      <div className="text-sm font-medium">{t('sync.newCode')}</div>
      <p className="text-xs text-muted">{t('sync.newCodeHint', { n: SYNC_CODE_WORDS })}</p>
      <SyncCodeWords code={code} />
      <label className="inline-flex cursor-pointer items-center gap-2 text-sm">
        <input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} className="size-3.5 rounded accent-accent" />
        <span>{t('sync.codeSaved')}</span>
      </label>
    </div>
  );
}

/** A field for the 24 words; reports the code once it is complete and valid. */
function SyncCodeInput({ onChange, label }: { onChange: (code: string | null) => void; label?: string }) {
  const t = useT();
  const [text, setText] = useState('');
  const [valid, setValid] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);
  const count = splitSyncCode(text).length;
  const scan = async () => {
    setScanError(null);
    setScanning(true);
    try {
      const content = await scanQrCode();
      if (content === null) return;
      const code = await syncCodeFromQr(content);
      if (code) setText(code);
      else setScanError(t('sync.notSyncQr'));
    } catch (e) {
      setScanError(errorMessage(e));
    } finally {
      setScanning(false);
    }
  };
  useEffect(() => {
    let live = true;
    void isValidSyncCode(text).then((ok) => {
      if (!live) return;
      setValid(ok);
      onChange(ok ? text : null);
    });
    return () => {
      live = false;
    };
  }, [text, onChange]);
  return (
    <Field label={label ?? t('sync.code')} hint={t('sync.codeHint', { n: SYNC_CODE_WORDS })}>
      {({ id, describedBy }) => (
        <div className="space-y-1">
          <Textarea
            id={id}
            aria-describedby={describedBy}
            rows={3}
            spellCheck={false}
            autoComplete="off"
            value={text}
            onChange={(e) => setText(e.target.value)}
            aria-invalid={(count >= SYNC_CODE_WORDS && !valid) || undefined}
          />
          <p className={count >= SYNC_CODE_WORDS && !valid ? 'text-xs text-danger' : 'text-xs text-muted'} aria-live="polite">
            {count >= SYNC_CODE_WORDS && !valid ? t('sync.codeInvalid') : valid ? t('sync.codeValid') : t('sync.codeCount', { n: count, total: SYNC_CODE_WORDS })}
          </p>
          {canScanQr() && (
            <Button size="sm" onClick={() => void scan()} disabled={scanning}>
              <QrCode className="size-4" aria-hidden="true" /> {t('sync.scanQr')}
            </Button>
          )}
          {scanError && (
            <p role="alert" className="text-xs text-danger">
              {scanError}
            </p>
          )}
          {scanning && <ScanOverlay />}
        </div>
      )}
    </Field>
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
      {kind === 'code' && <SyncCodeInput onChange={setCode} />}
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

/** Shows this PC's sync code, to set up another PC. */
function ShowSyncCode() {
  const t = useT();
  const [code, setCode] = useState<string | null>(null);
  return code ? (
    <div className="space-y-2">
      <p className="text-xs text-muted">{t('sync.showCodeHint')}</p>
      <SyncCodeWords code={code} />
      <SyncCodeQr code={code} />
      <Button size="sm" onClick={() => setCode(null)}>
        {t('sync.hideCode')}
      </Button>
    </div>
  ) : (
    <Button size="sm" onClick={() => void currentSyncCode().then(setCode)}>
      <KeyRound className="size-4" aria-hidden="true" /> {t('sync.showCode')}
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
  const [code, setCode] = useState<string | null>(null);
  // Before the first round of this session the folder is read once to know its format.
  const { data: folderKind } = useAsync(async () => (sync.kind ? sync.kind : folder ? inspectChosenFolder().catch(() => null) : null), [sync.kind, folder]);
  const kind = sync.kind ?? folderKind ?? null;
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
          <SyncCodeInput onChange={setCode} label={t('sync.codeAgain')} />
          <Button disabled={busy || !code} onClick={() => void run(() => unlockSync({ code: code! }))}>
            {t('sync.unlock')}
          </Button>
        </div>
      )}
      {!sync.needs && kind === 'code' && <ShowSyncCode />}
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
