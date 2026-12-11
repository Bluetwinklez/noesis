import { lazy, Suspense, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react';
import { ArrowLeft, CalendarDays, FileText, Plus, Settings, Zap } from 'lucide-react';
import { repos, useApp, wsId } from '../../app/state';
import { useT } from '../../i18n';
import { EmptyState, IconButton, Input, Spinner, cx, useAsync } from '../ui';
import { ErrorBoundary } from '../ErrorBoundary';
import { createPage, openDailyNote } from '../../features/actions';
import { openQuickCapture } from '../../features/capture/QuickCapture';
import { relativeTime } from '../../lib/util';

const PageView = lazy(() => import('../../features/pages/PageView').then((m) => ({ default: m.PageView })));
const SettingsPage = lazy(() => import('../../features/settings/SettingsPage'));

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

export function useIsPhone(): boolean {
  return useSyncExternalStore(subscribePhone, () => window.matchMedia(PHONE_QUERY).matches, () => false);
}

/**
 * The phone layout: a list of notes, one open note at a time and a tab bar for today's note,
 * a quick note and settings. Everything else (databases, notebooks, graph) stays on the PC for now.
 */
export function MobileShell() {
  const t = useT();
  const route = useApp((s) => s.route);
  const navigate = useApp((s) => s.navigate);
  const goBack = useApp((s) => s.goBack);
  const back = () => (useApp.getState().back.length ? goBack() : navigate({ name: 'notes' }));
  const tab = route.name === 'settings' ? 'settings' : route.name === 'page' ? null : 'notes';

  let view: ReactNode;
  if (route.name === 'page') view = <PageView id={route.id} />;
  else if (route.name === 'settings') view = <SettingsPage section={route.section} />;
  else view = <MobileNotes />;

  return (
    <div className="flex h-full flex-col bg-bg pt-[env(safe-area-inset-top)]" data-testid="mobile-shell">
      {route.name === 'page' || route.name === 'settings' ? (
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
      <nav aria-label={t('mobile.tabs')} className="grid shrink-0 grid-cols-4 border-t border-line bg-elevated pb-[env(safe-area-inset-bottom)]">
        <TabButton icon={<FileText className="size-5" />} label={t('nav.notes')} active={tab === 'notes'} onClick={() => navigate({ name: 'notes' })} />
        <TabButton icon={<CalendarDays className="size-5" />} label={t('common.today')} onClick={() => void openDailyNote()} />
        <TabButton icon={<Zap className="size-5" />} label={t('capture.title')} onClick={openQuickCapture} />
        <TabButton icon={<Settings className="size-5" />} label={t('nav.settings')} active={tab === 'settings'} onClick={() => navigate({ name: 'settings' })} />
      </nav>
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
  const { data } = useAsync(async () => (await repos().pages.listTree(wsId())).filter((p) => p.kind === 'page'), [version]);
  const list = useMemo(() => {
    const needle = q.trim().toLocaleLowerCase();
    return (data ?? []).filter((p) => (p.title || '').toLocaleLowerCase().includes(needle)).sort((a, b) => b.updated_at - a.updated_at);
  }, [data, q]);

  return (
    <div className="px-4 pb-24 pt-4">
      <h1 className="mb-3 font-display text-2xl font-bold">{t('nav.notes')}</h1>
      <Input type="search" aria-label={t('common.search')} placeholder={t('common.search')} value={q} onChange={(e) => setQ(e.target.value)} />
      {data && !list.length ? (
        <EmptyState icon={<FileText className="size-5" />} title={t('home.empty')} />
      ) : (
        <ul className="mt-2 divide-y divide-line" aria-label={t('nav.notes')}>
          {list.map((p) => (
            <li key={p.id}>
              <button type="button" className="flex w-full items-center gap-3 py-3 text-left" onClick={() => navigate({ name: 'page', id: p.id })}>
                <span className="w-6 shrink-0 text-center text-faint" aria-hidden="true">
                  {p.icon ?? <FileText className="mx-auto size-4" />}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium">{p.title || t('page.untitled')}</span>
                  <span className="block text-xs text-muted">{relativeTime(p.updated_at, lang)}</span>
                </span>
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
