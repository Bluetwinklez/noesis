import { actionFor, eventCombo, resolveHotkeys, type HotkeyAction } from '../core/hotkeys';
import { lazy, Suspense, useEffect } from 'react';
import { useApp } from './state';
import { Sidebar } from '../components/shell/Sidebar';
import { TopBar } from '../components/shell/TopBar';
import { CommandPalette } from '../components/shell/CommandPalette';
import { ToastHost, ConsentModal } from '../components/shell/Overlays';
import { DialogHost, Spinner } from '../components/ui';
import { useT } from '../i18n';
import { createPage, openDailyNote } from '../features/actions';
import { savePrefs } from './services';
import { HomePage } from '../features/home/HomePage';
import { AiPreviewHost } from '../features/ai/AiPreview';
import { UpdateBanner } from '../components/shell/UpdateBanner';
import { McpApprovalDialog } from '../features/mcp/McpApprovalDialog';
import { QuickCapture, openQuickCapture } from '../features/capture/QuickCapture';
import { ErrorBoundary } from '../components/ErrorBoundary';
import { MobileShell, useIsPhone } from '../components/shell/MobileShell';

// The editor (Tiptap/ProseMirror) and first-run flow are the heaviest modules; keep them out of the startup chunk.
const PageTabs = lazy(() => import('../features/pages/PageTabs').then((m) => ({ default: m.PageTabs })));
const Onboarding = lazy(() => import('../features/onboarding/Onboarding').then((m) => ({ default: m.Onboarding })));
const NotesPage = lazy(() => import('../features/pages/NotesPage'));
const WorkspacePage = lazy(() => import('../features/pages/WorkspacePage'));
const NotebooksPage = lazy(() => import('../features/notebooks/NotebooksPage'));
const NotebookView = lazy(() => import('../features/notebooks/NotebookView'));
const SourcesPage = lazy(() => import('../features/sources/SourcesPage'));
const DatabasesPage = lazy(() => import('../features/databases/DatabasesPage'));
const TasksPage = lazy(() => import('../features/tasks/TasksPage'));
const GraphPage = lazy(() => import('../features/graph/GraphPage'));
const SearchPage = lazy(() => import('../features/search/SearchPage'));
const FavoritesPage = lazy(() => import('../features/pages/FavoritesPage'));
const TrashPage = lazy(() => import('../features/pages/TrashPage'));
const NoteMaintenancePage = lazy(() => import('../features/maintenance/NoteMaintenancePage'));
const SettingsPage = lazy(() => import('../features/settings/SettingsPage'));

function RouteView() {
  const route = useApp((s) => s.route);
  switch (route.name) {
    case 'home':
      return <HomePage />;
    case 'workspace':
      return <WorkspacePage />;
    case 'notes':
      return <NotesPage />;
    case 'page':
      return <PageTabs id={route.id} />;
    case 'notebooks':
      return <NotebooksPage />;
    case 'notebook':
      return <NotebookView key={route.id} id={route.id} />;
    case 'sources':
      return <SourcesPage />;
    case 'databases':
      return <DatabasesPage />;
    case 'tasks':
      return <TasksPage />;
    case 'graph':
      return <GraphPage />;
    case 'search':
      return <SearchPage initial={route.q} />;
    case 'favorites':
      return <FavoritesPage />;
    case 'trash':
      return <TrashPage />;
    case 'maintenance':
      return <NoteMaintenancePage />;
    case 'settings':
      return <SettingsPage section={route.section} />;
  }
}

/** Runs an app-wide shortcut action (see src/core/hotkeys.ts). */
function runHotkey(action: HotkeyAction) {
  const st = useApp.getState();
  switch (action) {
    case 'palette':
      return st.setPaletteOpen(!st.paletteOpen);
    case 'newPage':
      return void createPage();
    case 'today':
      return void openDailyNote();
    case 'search':
      return st.navigate({ name: 'search' });
    case 'sidebar':
      return void savePrefs({ sidebarCollapsed: !st.prefs.sidebarCollapsed });
    case 'settings':
      return st.navigate({ name: 'settings' });
    case 'theme':
      return void savePrefs({ theme: document.documentElement.classList.contains('dark') ? 'light' : 'dark' });
    case 'back':
      return st.goBack();
    case 'forward':
      return st.goForward();
    case 'graph':
      return st.navigate({ name: 'graph' });
    case 'tasks':
      return st.navigate({ name: 'tasks' });
    case 'notes':
      return st.navigate({ name: 'notes' });
  }
}

function useGlobalShortcuts() {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const st = useApp.getState();
      const mod = e.ctrlKey || e.metaKey;
      if (mod && e.shiftKey && e.code === 'Space') {
        // In-app fallback for the system-wide shortcut (and the browser preview).
        e.preventDefault();
        openQuickCapture();
      } else {
        const combo = eventCombo(e);
        const action = combo ? actionFor(combo, resolveHotkeys(st.prefs.hotkeys)) : null;
        if (!action) return;
        e.preventDefault();
        runHotkey(action);
      }
    };
    const onMouse = (e: MouseEvent) => {
      if (e.button === 3) useApp.getState().goBack();
      if (e.button === 4) useApp.getState().goForward();
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('mouseup', onMouse);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('mouseup', onMouse);
    };
  }, []);
}

export function App() {
  const t = useT();
  const workspaceId = useApp((s) => s.workspaceId);
  const onboarded = useApp((s) => s.prefs.onboarded);
  const route = useApp((s) => s.route);
  const phone = useIsPhone();
  useGlobalShortcuts();

  if (!workspaceId || !onboarded)
    return (
      <>
        <Suspense fallback={null}>
          <Onboarding />
        </Suspense>
        <DialogHost labels={{ ok: t('common.ok'), cancel: t('common.cancel') }} />
      </>
    );

  if (phone)
    return (
      <>
        <MobileShell />
        <ToastHost />
        <QuickCapture />
        <ConsentModal />
        <AiPreviewHost />
        <DialogHost labels={{ ok: t('common.ok'), cancel: t('common.cancel') }} />
      </>
    );

  return (
    <div className="flex h-full">
      <Sidebar />
      <main className="flex min-w-0 flex-1 flex-col bg-bg">
        <TopBar />
        <div className="min-h-0 flex-1 overflow-y-auto" id="main-scroll">
          <Suspense
            fallback={
              <div className="flex h-40 items-center justify-center">
                <Spinner />
              </div>
            }
          >
            <ErrorBoundary key={route.name === 'page' ? 'page-workspace' : route.name === 'graph' ? 'graph' : JSON.stringify(route)}><RouteView /></ErrorBoundary>
          </Suspense>
        </div>
      </main>
      <CommandPalette />
      <ToastHost />
      <UpdateBanner />
      <McpApprovalDialog />
      <QuickCapture />
      <ConsentModal />
      <AiPreviewHost />
      <DialogHost labels={{ ok: t('common.ok'), cancel: t('common.cancel') }} />
    </div>
  );
}
