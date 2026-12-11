import type { ReactNode } from 'react';
import { AlertTriangle, Cloud, CloudOff, RefreshCw } from 'lucide-react';
import { repos, useApp } from '../../app/state';
import { useSync } from '../../app/sync';
import { syncStatus } from '../../core/sync/engine';
import { syncChipState, type SyncChipState } from '../../lib/syncChip';
import { useT } from '../../i18n';
import { cx, useAsync } from '../ui';
import { relativeTime } from '../../lib/util';

/**
 * Where syncing stands, in one tap target above the notes list: syncing, offline, waiting for the sync
 * code, a problem, conflicts to look at, or when it last finished. Tapping opens Settings → Sync.
 * Hidden until sync is set up on this phone.
 */
export default function SyncChip() {
  const t = useT();
  const lang = useApp((s) => s.lang);
  const version = useApp((s) => s.version);
  const navigate = useApp((s) => s.navigate);
  const sync = useSync();
  const { data: mode } = useAsync(async () => (await syncStatus(repos().db)).mode, [sync.rounds, version]);
  const state = syncChipState({ ...sync, mode, conflicts: sync.conflicts.length });
  if (state.kind === 'hidden') return null;

  const warn = 'text-amber-600 dark:text-amber-400';
  const look: Record<Exclude<SyncChipState['kind'], 'hidden'>, [ReactNode, string]> = {
    paused: [<Cloud className="size-4" />, 'text-muted'],
    needsCode: [<AlertTriangle className="size-4" />, warn],
    offline: [<CloudOff className="size-4" />, 'text-muted'],
    syncing: [<RefreshCw className="size-4 animate-spin motion-reduce:animate-none" />, 'text-muted'],
    problem: [<AlertTriangle className="size-4" />, 'text-danger'],
    conflicts: [<AlertTriangle className="size-4" />, warn],
    synced: [<Cloud className="size-4" />, 'text-muted'],
    notYet: [<Cloud className="size-4" />, 'text-muted'],
  };
  const [icon, tone] = look[state.kind];
  const label =
    state.kind === 'conflicts'
      ? t('mobile.sync.conflicts', { n: state.n })
      : state.kind === 'synced'
        ? t('mobile.sync.synced', { time: relativeTime(state.at, lang) })
        : t(`mobile.sync.${state.kind}` as const);

  return (
    <button
      type="button"
      data-testid="sync-chip"
      aria-live="polite"
      onClick={() => navigate({ name: 'settings', section: 'sync' })}
      className={cx('flex min-h-11 max-w-[60%] items-center gap-1.5 truncate rounded-full px-2 text-xs font-medium', tone)}
    >
      <span aria-hidden="true" className="shrink-0">
        {icon}
      </span>
      <span className="truncate">{label}</span>
    </button>
  );
}
