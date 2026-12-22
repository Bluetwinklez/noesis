import { repos, useApp, wsId } from '../app/state';
import { reportError } from '../app/services';
import { t } from '../i18n';
import type { DocNode } from '../core/doc';
import { ensureDailyNote } from './daily-notes/daily';
import { confirmDialog } from '../components/ui';
import { flushAllWrites } from '../app/pendingWrites';
import type { PageMeta } from '../core/types';

export async function createPage(parentId: string | null = null, title = '', content: DocNode | null = null, webOrigin: string | null = null) {
  try {
    const page = await repos().pages.create({ workspaceId: wsId(), parentId, title, content, webOrigin });
    useApp.getState().bump();
    useApp.getState().navigate({ name: 'page', id: page.id });
    return page;
  } catch (e) {
    reportError(e);
    return null;
  }
}

export async function createDatabase(parentId: string | null = null, title = t('db.untitled')) {
  try {
    const page = await repos().databases.createDatabase(wsId(), title, parentId);
    useApp.getState().bump();
    useApp.getState().navigate({ name: 'page', id: page.id });
    return page;
  } catch (e) {
    reportError(e);
    return null;
  }
}

export async function createNotebook(title = '') {
  try {
    const nb = await repos().notebooks.create(wsId(), title);
    useApp.getState().bump();
    useApp.getState().navigate({ name: 'notebook', id: nb.id });
    return nb;
  } catch (e) {
    reportError(e);
    return null;
  }
}

export async function openDailyNote(date = new Date()) {
  try {
    const state = useApp.getState();
    const page = await ensureDailyNote(repos(), wsId(), date, {
      format: state.prefs.dailyNoteTitleFormat,
      templateId: state.prefs.dailyNoteTemplateId,
      lang: state.lang,
    });
    state.bump();
    state.navigate({ name: 'page', id: page.id });
    return page;
  } catch (error) {
    reportError(error);
    return null;
  }
}

export async function trashPage(id: string) {
  try {
    await repos().pages.trash(id);
    const st = useApp.getState();
    st.bump();
    if (st.route.name === 'page' && st.route.id === id) st.navigate({ name: 'home' }, { replace: true });
    st.toast(t('page.movedToTrash'), 'info', {
      label: t('shortcut.undo'),
      run: async () => {
        await repos().pages.restore(id);
        useApp.getState().bump();
      },
    });
  } catch (e) {
    reportError(e);
  }
}

export async function toggleFavorite(id: string, current: boolean) {
  await repos().pages.updateMeta(id, { is_favorite: current ? 0 : 1 });
  useApp.getState().bump();
}

export async function togglePinned(id: string, current: boolean) {
  await repos().pages.updateMeta(id, { is_pinned: current ? 0 : 1 });
  useApp.getState().bump();
}

/**
 * Asks, then merges `source` into `target` (the source goes to the trash and stays restorable, links
 * to it are redirected). Shared by the sidebar menu and the note maintenance view; `stay` keeps the
 * current screen instead of opening the target.
 */
export async function mergePageInto(source: PageMeta, target: PageMeta, opts: { stay?: boolean } = {}): Promise<boolean> {
  const workspaceId = useApp.getState().workspaceId;
  if (!workspaceId) return false;
  const sourceTitle = source.title || t('common.untitled');
  const targetTitle = target.title || t('common.untitled');
  const confirmed = await confirmDialog(
    t('page.mergeConfirmTitle'),
    t('page.mergeConfirmBody', { source: sourceTitle, target: targetTitle }),
    { danger: true, confirmLabel: t('page.mergeConfirm') },
  );
  if (!confirmed) return false;
  try {
    await flushAllWrites();
    const res = await repos().pages.mergePages(workspaceId, target.id, [source.id]);
    const st = useApp.getState();
    st.markPageReplaced(target.id);
    st.bump();
    const viewingSource = st.route.name === 'page' && st.route.id === source.id;
    if (!opts.stay || viewingSource) st.navigate({ name: 'page', id: target.id }, { replace: viewingSource });
    st.toast(
      res.redirectedPages > 0
        ? t('page.mergedWithLinks', { source: sourceTitle, target: targetTitle, links: res.redirectedPages })
        : t('page.merged', { source: sourceTitle, target: targetTitle }),
      'success',
    );
    return true;
  } catch (e) {
    reportError(e);
    return false;
  }
}
