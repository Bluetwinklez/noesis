import { lazy, Suspense, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react';
import { ArrowLeft, CalendarDays, CheckSquare, FileText, Plus, Search, Settings, Star, Table2, Trash2, Zap } from 'lucide-react';
import { repos, useApp, wsId, type Route } from '../../app/state';
import { useT } from '../../i18n';
import { EmptyState, IconButton, Input, Spinner, cx, useAsync } from '../ui';
import { ErrorBoundary } from '../ErrorBoundary';
import { createPage, openDailyNote } from '../../features/actions';
import { openQuickCapture } from '../../features/capture/QuickCapture';
import { relativeTime } from '../../lib/util';
import { isAndroidApp } from '../../lib/platform';
import { phoneBack, watchAndroidBack } from '../../app/androidBack';
import { useActiveEditor } from '../../editor/activeEditor';
import { KeyboardBar } from './KeyboardBar';
import { PullToRefresh } from './PullToRefresh';

const PageView = lazy(() => import('../../features/pages/PageView').then((m) => ({ default: m.PageView })));
const SettingsPage = lazy(() => import('../../features/settings/SettingsPage'));
const SearchPage = lazy(() => import('../../features/search/SearchPage'));
const TasksPage = lazy(() => import('../../features/tasks/TasksPage'));
const FavoritesPage = lazy(() => import('../../features/pages/FavoritesPage'));
const TrashPage = lazy(() => import('../../features/pages/TrashPage'));
const DatabasesPage = lazy(() => import('../../features/databases/DatabasesPage'));
// Sync code loads on its own, as on the PC, so the first screen does not wait for it.
const SyncChip = lazy(() => import('./SyncChip'));

/**
 * Touch screens whose shorter side is under 640 px (phones, upright or sideways) get the mobile
 * shell; tablets and PCs keep the sidebar layout. Requiring a coarse pointer keeps a narrow PC
 * window, or a passing resize, from swapping the whole layout and losing what is open.
 */
export const PHONE_QUERY = '(pointer: coarse) and (max-width: 639px), (pointer: coarse) and (max-height: 639px)';

function subscribePhone(onChange: () => void) {
  const mq = window.matchMedia(PHONE_QUERY);
  mq.addEventListener('change', onChange);
  return () => mq.removeEventListener('change', onChange);
}

/** Screens the phone opens over the notes list, with a back button. */
const PHONE_SCREENS = new Set<Route['name']>(['page', 'settings', 'search', 'tasks', 'favorites', 'trash', 'databases']);

export function useIsPhone(): boolean {
  return useSyncExternalStore(subscribePhone, () => window.matchMedia(PHONE_QUERY).matches, () => false);
}

/**
 * The phone layout: a list of notes, one open screen at a time and a tab bar for today's note,
 * a quick note and settings. Search, tasks, favorites, databases and the trash open from the notes
 * list; notebooks, sources and the graph stay on the PC for now and fall back to the notes list.
 */
export function MobileShell() {
  const t = useT();
  const route = useApp((s) => s.route);
  const navigate = useApp((s) => s.navigate);
  const back = phoneBack;
  const editing = useActiveEditor((s) => s.editor);
  // Android's back button steps back through these screens instead of closing the app.
  useEffect(() => (isAndroidApp() ? watchAndroidBack(() => !PHONE_SCREENS.has(useApp.getState().route.name)) : undefined), []);
  const tab = route.name === 'settings' ? 'settings' : PHONE_SCREENS.has(route.name) ? null : 'notes';

  let view: ReactNode;
  if (route.name === 'page') view = <PageView id={route.id} />;
  else if (route.name === 'settings') view = <SettingsPage section={route.section} />;
  else if (route.name === 'search') view = <SearchPage initial={route.q} />;
  else if (route.name === 'tasks') view = <TasksPage />;
  else if (route.name === 'favorites') view = <FavoritesPage />;
  else if (route.name === 'trash') view = <TrashPage />;
  else if (route.name === 'databases') view = <DatabasesPage />;
  else view = <MobileNotes />;
  const withBack = PHONE_SCREENS.has(route.name);

  return (
    <div className="flex h-full flex-col bg-bg pt-[env(safe-area-inset-top)]" data-testid="mobile-shell">
      {withBack ? (
        <header className="flex h-12 shrink-0 items-center border-b border-line px-2">
          <IconButton label={t('common.back')} onClick={back}>
            <ArrowLeft className="size-5" aria-hidden="true" />
          </IconButton>
        </header>
      ) : null}
      <main className="min-h-0 flex-1 overflow-y-auto" id="main-scroll">
        <Suspense
          fallback={
            <div className="flex h-40 items-center justify-center">
              <Spinner />
            </div>
          }
        >
          <ErrorBoundary key={route.name === 'page' ? `page-${route.id}` : route.name}>{view}</ErrorBoundary>
        </Suspense>
      </main>
      {/* While a note has the keyboard, formatting buttons take the tab bar's place. */}
      {editing ? (
        <KeyboardBar editor={editing} />
      ) : (
        <nav aria-label={t('mobile.tabs')} className="grid shrink-0 grid-cols-4 border-t border-line bg-elevated pb-[env(safe-area-inset-bottom)]">
          <TabButton icon={<FileText className="size-5" />} label={t('nav.notes')} active={tab === 'notes'} onClick={() => navigate({ name: 'notes' })} />
          <TabButton icon={<CalendarDays className="size-5" />} label={t('common.today')} onClick={() => void openDailyNote()} />
          <TabButton icon={<Zap className="size-5" />} label={t('capture.title')} onClick={openQuickCapture} />
          <TabButton icon={<Settings className="size-5" />} label={t('nav.settings')} active={tab === 'settings'} onClick={() => navigate({ name: 'settings' })} />
        </nav>
      )}
    </div>
  );
}

function TabButton({ icon, label, active, onClick }: { icon: ReactNode; label: string; active?: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-current={active ? 'page' : undefined}
      className={cx('flex min-h-14 flex-col items-center justify-center gap-0.5 text-[11px] font-medium', active ? 'text-accent' : 'text-muted')}
    >
      <span aria-hidden="true">{icon}</span>
      {label}
    </button>
  );
}

function MobileNotes() {
  const t = useT();
  const lang = useApp((s) => s.lang);
  const version = useApp((s) => s.version);
  const navigate = useApp((s) => s.navigate);
  const [q, setQ] = useState('');
  const { data } = useAsync(async () => repos().pages.listTree(wsId()), [version]);
  const list = useMemo(() => {
    const needle = q.trim().toLocaleLowerCase();
    return (data ?? []).filter((p) => (p.title || '').toLocaleLowerCase().includes(needle)).sort((a, b) => b.updated_at - a.updated_at);
  }, [data, q]);
  const searchInside = () => navigate({ name: 'search', q: q.trim() || undefined });
  // Pulling the list down syncs now when sync is on, and reloads the list either way.
  const refresh = async () => {
    const { syncNow } = await import('../../app/sync');
    await syncNow();
    useApp.getState().bump();
  };

  return (
    <div className="px-4 pb-24 pt-4">
      <PullToRefresh scrollId="main-scroll" onRefresh={refresh} />
      <div className="mb-3 flex items-center justify-between gap-2">
        <h1 className="font-display text-2xl font-bold">{t('nav.notes')}</h1>
        <Suspense fallback={null}>
          <SyncChip />
        </Suspense>
      </div>
      <form
        role="search"
        onSubmit={(e) => {
          e.preventDefault();
          searchInside();
        }}
      >
        <Input type="search" enterKeyHint="search" aria-label={t('common.search')} placeholder={t('common.search')} value={q} onChange={(e) => setQ(e.target.value)} />
      </form>
      <div className="-mx-4 mt-3 flex gap-2 overflow-x-auto px-4 pb-1" aria-label={t('mobile.more')} role="group">
        <Shortcut icon={<Search className="size-4" />} label={q.trim() ? t('mobile.searchInside') : t('nav.search')} onClick={searchInside} />
        <Shortcut icon={<Star className="size-4" />} label={t('nav.favorites')} onClick={() => navigate({ name: 'favorites' })} />
        <Shortcut icon={<CheckSquare className="size-4" />} label={t('nav.tasks')} onClick={() => navigate({ name: 'tasks' })} />
        <Shortcut icon={<Table2 className="size-4" />} label={t('nav.databases')} onClick={() => navigate({ name: 'databases' })} />
        <Shortcut icon={<Trash2 className="size-4" />} label={t('nav.trash')} onClick={() => navigate({ name: 'trash' })} />
      </div>
      {data && !list.length ? (
        <EmptyState icon={<FileText className="size-5" />} title={q.trim() ? t('mobile.noTitleMatch') : t('home.empty')} />
      ) : (
        <ul className="mt-2 divide-y divide-line" aria-label={t('nav.notes')}>
          {list.map((p) => (
            <li key={p.id}>
              <button type="button" className="flex w-full items-center gap-3 py-3 text-left" onClick={() => navigate({ name: 'page', id: p.id })}>
                <span className="w-6 shrink-0 text-center text-faint" aria-hidden="true">
                  {p.icon ?? (p.kind === 'database' ? <Table2 className="mx-auto size-4" /> : <FileText className="mx-auto size-4" />)}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium">{p.title || t('page.untitled')}</span>
                  <span className="block text-xs text-muted">
                    {p.kind === 'database' ? `${t('mobile.database')} · ` : ''}
                    {relativeTime(p.updated_at, lang)}
                  </span>
                </span>
                {p.is_favorite ? <Star className="size-4 shrink-0 fill-amber-400 text-amber-400" aria-label={t('nav.favorites')} /> : null}
              </button>
            </li>
          ))}
        </ul>
      )}
      <button
        type="button"
        aria-label={t('nav.newPage')}
        onClick={() => void createPage()}
        className="fixed right-4 bottom-[calc(4.5rem+env(safe-area-inset-bottom))] flex size-14 items-center justify-center rounded-full bg-accent text-white shadow-pop"
      >
        <Plus className="size-6" aria-hidden="true" />
      </button>
    </div>
  );
}

function Shortcut({ icon, label, onClick }: { icon: ReactNode; label: string; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} className="flex min-h-11 shrink-0 items-center gap-1.5 rounded-full border border-line bg-elevated px-3.5 text-sm font-medium">
      <span className="text-muted" aria-hidden="true">
        {icon}
      </span>
      {label}
    </button>
  );
}
