import { Fragment, lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { ArrowLeft, CalendarDays, CheckSquare, ChevronLeft, ChevronRight, FileText, Plus, Search, Settings, Star, Table2, Trash2, Zap } from 'lucide-react';
import { repos, useApp, wsId, type Route } from '../../app/state';
import { useT } from '../../i18n';
import { Button, EmptyState, IconButton, Input, Spinner, cx, useAsync } from '../ui';
import { ErrorBoundary } from '../ErrorBoundary';
import { createPage, openDailyNote } from '../../features/actions';
import { openQuickCapture } from '../../features/capture/QuickCapture';
import { isAndroidApp, isIosApp } from '../../lib/platform';
import { currentState, phoneBack, watchAndroidBack } from '../../app/androidBack';
import { backAction } from '../../lib/backAction';
import { watchEdgeSwipe } from '../../app/edgeSwipe';
import { useActiveEditor } from '../../editor/activeEditor';
import { KeyboardBar } from './KeyboardBar';
import { PullToRefresh } from './PullToRefresh';
import { NoteRow } from './NoteRow';
import { groupByDay, sortNotes } from '../../lib/notesSort';
import { savePrefs } from '../../app/services';
import { restoreScroll, scrollKey } from '../../lib/scrollMemory';
import { snippetOf } from '../../lib/snippet';
import { dailyNoteDate, findDailyNoteId, shiftDay } from '../../features/daily-notes/daily';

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
  // iOS: swipe in from the left edge to go back to the previous screen, unless something is open on top.
  useEffect(() => {
    if (!isIosApp()) return undefined;
    const atRoot = () => !PHONE_SCREENS.has(useApp.getState().route.name);
    return watchEdgeSwipe(phoneBack, () => backAction(currentState(atRoot)) === 'previousScreen');
  }, []);
  // Today's tab lights up while today's note is the open page.
  const pageId = route.name === 'page' ? route.id : null;
  const [todayId, setTodayId] = useState<string | null>(null);
  useEffect(() => {
    if (!pageId) return undefined;
    let live = true;
    findDailyNoteId(repos(), wsId(), new Date())
      .then((id) => live && setTodayId(id))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [pageId]);
  const tab = route.name === 'settings' ? 'settings' : pageId && pageId === todayId ? 'today' : PHONE_SCREENS.has(route.name) ? null : 'notes';

  // Each screen opens at the top the first time, and where it was left when you come back to it,
  // so going back from a note returns to the same place in the list.
  const key = scrollKey(route);
  const positions = useRef(new Map<string, number>());
  useLayoutEffect(() => {
    const el = document.getElementById('main-scroll');
    if (!el || !key) return undefined;
    const map = positions.current;
    const stop = restoreScroll(el, map.get(key) ?? 0);
    // Saved as it changes: by the time this screen is replaced, the next one is already in place.
    const save = () => map.set(key, el.scrollTop);
    el.addEventListener('scroll', save, { passive: true });
    return () => {
      stop();
      el.removeEventListener('scroll', save);
    };
  }, [key]);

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
          <IconButton label={t('common.back')} onClick={back} className="size-11">
            <ArrowLeft className="size-5" aria-hidden="true" />
          </IconButton>
          {pageId ? <DailyNav pageId={pageId} /> : null}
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
          <TabButton
            icon={<FileText className="size-5" />}
            label={t('nav.notes')}
            active={tab === 'notes'}
            onClick={() => (tab === 'notes' ? scrollToTop() : navigate({ name: 'notes' }))}
          />
          <TabButton icon={<CalendarDays className="size-5" />} label={t('common.today')} active={tab === 'today'} onClick={() => void openDailyNote()} />
          <TabButton icon={<Zap className="size-5" />} label={t('capture.title')} onClick={openQuickCapture} />
          <TabButton icon={<Settings className="size-5" />} label={t('nav.settings')} active={tab === 'settings'} onClick={() => navigate({ name: 'settings' })} />
        </nav>
      )}
    </div>
  );
}

/** On a daily note, steps to the day before or after; that day's note is made if it doesn't exist yet, as from the calendar on the PC. */
function DailyNav({ pageId }: { pageId: string }) {
  const t = useT();
  const lang = useApp((s) => s.lang);
  const version = useApp((s) => s.version);
  const { data: day } = useAsync(async () => dailyNoteDate(repos(), pageId), [pageId, version]);
  if (!day) return null;
  const label = new Intl.DateTimeFormat(lang === 'tr' ? 'tr-TR' : 'en-US', { weekday: 'short', month: 'short', day: 'numeric' }).format(day);
  return (
    <div className="ml-auto flex items-center" data-testid="daily-nav">
      <IconButton label={t('daily.previousDay')} onClick={() => void openDailyNote(shiftDay(day, -1))} className="size-11">
        <ChevronLeft className="size-5" aria-hidden="true" />
      </IconButton>
      <span className="min-w-24 text-center text-sm font-medium">{label}</span>
      <IconButton label={t('daily.nextDay')} onClick={() => void openDailyNote(shiftDay(day, 1))} className="size-11">
        <ChevronRight className="size-5" aria-hidden="true" />
      </IconButton>
    </div>
  );
}

/** Tapping the tab you are already on goes back to the top of its list, as on iOS and Android. */
function scrollToTop() {
  const el = document.getElementById('main-scroll');
  if (!el) return;
  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  el.scrollTo({ top: 0, behavior: reduce ? 'auto' : 'smooth' });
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
  const version = useApp((s) => s.version);
  const navigate = useApp((s) => s.navigate);
  const [q, setQ] = useState('');
  const { data } = useAsync(async () => repos().pages.listTree(wsId()), [version]);
  const { data: snippets } = useAsync(async () => new Map((await repos().pages.listSnippets(wsId())).map((r): [string, string] => [r.id, snippetOf(r.snippet)])), [version]);
  const lang = useApp((s) => s.lang);
  const sort = useApp((s) => s.prefs.phoneNotesSort);
  const list = useMemo(() => sortNotes(data ?? [], q, sort, lang), [data, q, sort, lang]);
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
        q.trim() ? (
          <EmptyState icon={<Search className="size-5" />} title={t('mobile.empty.noMatch', { q: q.trim() })} body={t('mobile.noTitleMatch')} />
        ) : (
          <EmptyState
            icon={<FileText className="size-5" />}
            title={t('mobile.empty.title')}
            body={t('mobile.empty.body')}
            action={
              <div className="flex flex-wrap justify-center gap-2">
                <Button variant="primary" icon={<Plus className="size-4" />} onClick={() => void createPage()}>
                  {t('mobile.empty.newNote')}
                </Button>
                <Button icon={<CalendarDays className="size-4" />} onClick={() => void openDailyNote()}>
                  {t('mobile.empty.today')}
                </Button>
              </div>
            }
          />
        )
      ) : (
        <>
          <div className="mt-3 flex justify-end">
            <div role="group" aria-label={t('mobile.sort.label')} className="inline-flex rounded-lg bg-inset p-0.5 text-xs font-medium">
              {(['recent', 'title'] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  aria-pressed={sort === mode}
                  onClick={() => void savePrefs({ phoneNotesSort: mode })}
                  className={cx('min-h-8 rounded-md px-3', sort === mode ? 'bg-elevated text-fg shadow-sm' : 'text-muted')}
                >
                  {t(`mobile.sort.${mode}`)}
                </button>
              ))}
            </div>
          </div>
          <ul className="mt-1 divide-y divide-line" aria-label={t('nav.notes')}>
            {sort === 'recent' && !q.trim()
              ? groupByDay(list, Date.now()).map(({ group, pages }) => (
                  <Fragment key={group}>
                    {/* Presentational so the list still holds only notes; the heading stays a heading. */}
                    <li role="presentation" className="pt-4 pb-1">
                      <h2 className="text-xs font-semibold uppercase tracking-wide text-faint">{t(`mobile.day.${group}`)}</h2>
                    </li>
                    {pages.map((p) => (
                      <NoteRow key={p.id} page={p} snippet={snippets?.get(p.id)} />
                    ))}
                  </Fragment>
                ))
              : list.map((p) => <NoteRow key={p.id} page={p} snippet={snippets?.get(p.id)} />)}
          </ul>
        </>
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
