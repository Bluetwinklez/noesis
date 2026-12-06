import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Button, Input } from '../../components/ui';
import { useT, type MessageKey } from '../../i18n';
import { IngestionError, MAX_SOURCE_BYTES, extractPdf, validateBytes } from '../../ingestion/extractors';
import { MAX_NOTE_PAGES, MAX_NOTE_TEXT, pdfPagesToNote, selectPdfPages } from '../../import/pdf-note';
import { createPage } from '../actions';

export function PdfNoteImport({ close }: { close: () => void }) {
  const t = useT();
  const active = useRef<AbortController | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [range, setRange] = useState('');
  const [busy, setBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<MessageKey | null>(null);
  const [pageCount, setPageCount] = useState<number | null>(null);

  useEffect(() => () => active.current?.abort(), []);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!file || active.current) return;
    setError(null);
    if (file.size > MAX_SOURCE_BYTES) {
      setError('notes.pdfFileLimit');
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    active.current = controller;
    setBusy(true);
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      signal.throwIfAborted();
      validateBytes('pdf', bytes);
      const result = await extractPdf(bytes, signal, {
        pages: (total) => {
          setPageCount(total);
          return selectPdfPages(range, total);
        },
        maxCharacters: MAX_NOTE_TEXT,
      });
      signal.throwIfAborted();
      const title = file.name.replace(/\.pdf$/i, '').trim() || t('notes.pdfImport');
      const note = pdfPagesToNote(result.pages, (n) => t('notes.pdfPage', { n }), t('notes.pdfBlank'));
      setSaving(true);
      if (!await createPage(null, title, note) && !signal.aborted) setError('notes.pdfFailed');
    } catch (err) {
      if (signal.aborted) return;
      setError(err instanceof RangeError ? 'notes.pdfRangeError'
        : err instanceof IngestionError && err.code === 'empty' && err.stage === 'extraction' ? 'notes.pdfNoText'
        : err instanceof IngestionError && err.code === 'blocked' ? 'notes.pdfProtected'
        : err instanceof IngestionError && err.code === 'too_large' ? 'notes.pdfTextLimit'
        : 'notes.pdfFailed');
    } finally {
      active.current = null;
      if (!signal.aborted) {
        setBusy(false);
        setSaving(false);
      }
    }
  }

  return (
    <form className="mb-6 space-y-3 rounded-xl border border-line bg-elevated p-4" onSubmit={(e) => void submit(e)}>
      <p className="text-sm text-muted">{t('notes.pdfHelp')}</p>
      <label className="block text-sm">
        {t('notes.pdfFile')}
        <Input type="file" accept=".pdf,application/pdf" disabled={busy} onChange={(e) => {
          setFile(e.target.files?.[0] ?? null);
          setPageCount(null);
          setError(null);
        }} />
      </label>
      <label className="block text-sm">
        {t('notes.pdfRange')}
        <Input value={range} onChange={(e) => setRange(e.target.value)} disabled={busy} placeholder="1, 3-5" maxLength={512} />
      </label>
      {pageCount !== null ? <p className="text-xs text-muted">{t('notes.pdfTotal', { n: pageCount })}</p> : null}
      {error ? <p role="alert" className="text-sm">{t(error, { max: MAX_NOTE_PAGES })}</p> : null}
      <div className="flex items-center gap-2">
        <Button type="submit" variant="primary" disabled={busy || !file}>{busy ? t('notes.pdfBusy') : t('notes.pdfCreate')}</Button>
        <Button type="button" disabled={saving} onClick={close}>{t('common.cancel')}</Button>
      </div>
    </form>
  );
}
