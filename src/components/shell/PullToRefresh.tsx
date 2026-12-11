import { useEffect, useRef, useState } from 'react';
import { ArrowDown, RefreshCw } from 'lucide-react';
import { useT } from '../../i18n';
import { cx } from '../ui';

/** How far to pull, in CSS pixels, before letting go refreshes. */
export const PULL_TRIGGER = 72;
const PULL_MAX = 110;

export type PullStage = 'idle' | 'pull' | 'release' | 'busy';

/** What the indicator shows for a pull of `dist` pixels. */
export function pullStage(dist: number, busy: boolean): PullStage {
  if (busy) return 'busy';
  if (dist >= PULL_TRIGGER) return 'release';
  return dist > 0 ? 'pull' : 'idle';
}

/**
 * Pull down from the top of a scrolling area and let go to refresh, as in most phone apps.
 * Listens on `scrollId`'s element; listeners are passive, so normal scrolling is untouched.
 */
export function PullToRefresh({ scrollId, onRefresh }: { scrollId: string; onRefresh: () => Promise<void> }) {
  const t = useT();
  const [pull, setPull] = useState(0);
  const [busy, setBusy] = useState(false);
  const refresh = useRef(onRefresh);
  refresh.current = onRefresh;

  useEffect(() => {
    const el = document.getElementById(scrollId);
    if (!el) return;
    let startY: number | null = null;
    let dist = 0;
    const start = (e: TouchEvent) => {
      startY = el.scrollTop <= 0 && e.touches.length === 1 ? e.touches[0].clientY : null;
      dist = 0;
    };
    const move = (e: TouchEvent) => {
      if (startY === null) return;
      if (el.scrollTop > 0) {
        startY = null;
        dist = 0;
        setPull(0);
        return;
      }
      dist = Math.max(0, e.touches[0].clientY - startY);
      setPull(Math.min(dist, PULL_MAX));
    };
    const end = () => {
      if (startY !== null && dist >= PULL_TRIGGER) {
        setBusy(true);
        void refresh
          .current()
          .catch((err) => console.warn('refresh', err))
          .finally(() => setBusy(false));
      }
      startY = null;
      dist = 0;
      setPull(0);
    };
    el.addEventListener('touchstart', start, { passive: true });
    el.addEventListener('touchmove', move, { passive: true });
    el.addEventListener('touchend', end);
    el.addEventListener('touchcancel', end);
    return () => {
      el.removeEventListener('touchstart', start);
      el.removeEventListener('touchmove', move);
      el.removeEventListener('touchend', end);
      el.removeEventListener('touchcancel', end);
    };
  }, [scrollId]);

  const stage = pullStage(pull, busy);
  const height = busy ? 40 : pull * 0.5;
  return (
    <div
      aria-live="polite"
      data-testid="pull-to-refresh"
      className={cx('flex items-center justify-center gap-2 overflow-hidden text-xs font-medium text-muted', !pull && 'transition-[height] duration-200')}
      style={{ height }}
    >
      {stage === 'busy' ? (
        <>
          <RefreshCw className="size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> {t('mobile.pull.refreshing')}
        </>
      ) : stage !== 'idle' ? (
        <>
          <ArrowDown className={cx('size-4 transition-transform', stage === 'release' && 'rotate-180')} aria-hidden="true" />{' '}
          {stage === 'release' ? t('mobile.pull.release') : t('mobile.pull.pull')}
        </>
      ) : null}
    </div>
  );
}
