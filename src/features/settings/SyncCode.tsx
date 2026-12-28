/** The parts of Settings → Sync that show, make and take in a sync code. */
import { useEffect, useId, useState } from 'react';
import { createPortal } from 'react-dom';
import { Copy, QrCode } from 'lucide-react';
import { errorMessage } from '../../app/services';
import { generateSyncCode, isValidSyncCode, splitSyncCode, SYNC_CODE_WORDS, syncCodeFromQr, syncCodeQrText, type SyncCodePlace } from '../../core/sync/syncCode';
import { encodeQr, qrSvgPath } from '../../lib/qr';
import { canScanQr, cancelQrScan, scanQrCode } from '../../lib/qrScanner';
import { useT } from '../../i18n';
import { Button, Textarea } from '../../components/ui';

/** A labelled control; the hint is its description, not part of its name. */
export function Field({ label, hint, children }: { label: string; hint?: string; children: (ids: { id: string; describedBy?: string }) => React.ReactNode }) {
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

/** The 24 words in numbered columns, with a copy button. */
export function SyncCodeWords({ code }: { code: string }) {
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
export function SyncCodeQr({ code, place }: { code: string; place: SyncCodePlace }) {
  const t = useT();
  const [qr, setQr] = useState<{ size: number; path: string } | null>(null);
  useEffect(() => {
    let live = true;
    void syncCodeQrText(code, place).then((text) => {
      const q = encodeQr(text);
      if (live) setQr({ size: q.size + 8, path: qrSvgPath(q, 4) });
    });
    return () => {
      live = false;
    };
  }, [code, place]);
  if (!qr) return null;
  return (
    <figure className="space-y-1">
      <svg viewBox={`0 0 ${qr.size} ${qr.size}`} role="img" aria-label={t('sync.qrLabel')} className="size-48 rounded-md" shapeRendering="crispEdges" data-testid="sync-code-qr">
        <rect width={qr.size} height={qr.size} fill="#fff" />
        <path d={qr.path} fill="#000" />
      </svg>
      <figcaption className="text-xs text-muted">{t(place === 'relay' ? 'sync.relay.qrHint' : 'sync.qrHint')}</figcaption>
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
export function NewSyncCode({ onChange }: { onChange: (code: string | null) => void }) {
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

/**
 * A field for the 24 words; reports the code once it is complete and valid. A scanned QR code made for
 * another way to sync than `place` is refused with a hint. `onScan` runs once a QR code was read.
 */
export function SyncCodeInput({
  onChange,
  onScan,
  place,
  label,
  hint,
}: {
  onChange: (code: string | null) => void;
  onScan?: (code: string) => void;
  place: SyncCodePlace;
  label?: string;
  hint?: string;
}) {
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
      const found = await syncCodeFromQr(content);
      if (!found) setScanError(t('sync.notSyncQr'));
      else if (found.place !== place) setScanError(t(found.place === 'relay' ? 'sync.qrIsRelay' : 'sync.qrIsFolder'));
      else {
        setText(found.code);
        onScan?.(found.code);
      }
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
    <Field label={label ?? t('sync.code')} hint={hint ?? t('sync.codeHint', { n: SYNC_CODE_WORDS })}>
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
