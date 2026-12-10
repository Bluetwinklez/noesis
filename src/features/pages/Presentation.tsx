import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Expand, X } from 'lucide-react';
import { splitSlides } from '../../core/slides';
import type { DocNode } from '../../core/doc';
import { NoteEditor } from '../../editor/Editor';
import { useT } from '../../i18n';
import { IconButton } from '../../components/ui';

/** Full-window slide show of a page: `---` or headings split it into slides. */
export function Presentation({ pageId, title, doc, onClose }: { pageId: string; title: string; doc: DocNode | null; onClose: () => void }) {
  const t = useT();
  const slides = useMemo(() => splitSlides(doc), [doc]);
  const [i, setI] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  const count = Math.max(1, slides.length);
  const go = (n: number) => setI(Math.min(count - 1, Math.max(0, n)));

  useEffect(() => {
    root.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (document.fullscreenElement) return; // the browser leaves full screen first
        e.preventDefault();
        onClose();
      } else if (['ArrowRight', 'PageDown', ' ', 'Enter'].includes(e.key)) {
        e.preventDefault();
        setI((x) => Math.min(count - 1, x + 1));
      } else if (['ArrowLeft', 'PageUp', 'Backspace'].includes(e.key)) {
        e.preventDefault();
        setI((x) => Math.max(0, x - 1));
      } else if (e.key === 'Home') setI(0);
      else if (e.key === 'End') setI(count - 1);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [count, onClose]);

  return (
    <div
      ref={root}
      tabIndex={-1}
      role="dialog"
      aria-modal="true"
      aria-label={t('slides.label', { title })}
      className="fixed inset-0 z-[100] flex flex-col bg-bg outline-none"
      onClick={(e) => {
        // Click on the right half goes forward, left half back (not on links or controls).
        if ((e.target as HTMLElement).closest('a,button,input,textarea,[role="button"]')) return;
        const half = e.clientX > window.innerWidth / 2;
        go(i + (half ? 1 : -1));
      }}
    >
      <div className="flex items-center gap-2 px-4 py-2 text-xs text-muted">
        <span className="truncate font-medium">{title}</span>
        <span className="flex-1" />
        <span aria-live="polite">{t('slides.position', { n: i + 1, total: count })}</span>
        <IconButton size="sm" label={t('slides.fullscreen')} onClick={() => void (document.fullscreenElement ? document.exitFullscreen() : root.current?.requestFullscreen?.())?.catch(() => undefined)}>
          <Expand className="size-4" />
        </IconButton>
        <IconButton size="sm" label={t('slides.close')} onClick={onClose}>
          <X className="size-4" />
        </IconButton>
      </div>
      <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto px-[8vw] py-6">
        <div className="noesis-slide w-full max-w-[1100px] text-[1.45rem] [&_h1]:text-[2.6em] [&_h2]:text-[2em]">
          {slides.length ? (
            <NoteEditor key={`${pageId}:${i}`} pageId={pageId} initialContent={slides[i]} onChange={() => undefined} editable={false} />
          ) : (
            <h1 className="text-center font-display text-5xl font-bold">{title}</h1>
          )}
        </div>
      </div>
      <div className="flex items-center justify-center gap-3 pb-4">
        <IconButton label={t('slides.previous')} disabled={i === 0} onClick={() => go(i - 1)}>
          <ChevronLeft className="size-5" />
        </IconButton>
        <div className="h-1 w-48 overflow-hidden rounded-full bg-line" aria-hidden>
          <div className="h-full bg-accent transition-all" style={{ width: `${((i + 1) / count) * 100}%` }} />
        </div>
        <IconButton label={t('slides.next')} disabled={i >= count - 1} onClick={() => go(i + 1)}>
          <ChevronRight className="size-5" />
        </IconButton>
      </div>
    </div>
  );
}
