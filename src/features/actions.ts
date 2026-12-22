import { repos, useApp, wsId } from '../app/state';
import { reportError } from '../app/services';
import { t } from '../i18n';
import type { DocNode } from '../core/doc';
import { ensureDailyNote } from './daily-notes/daily';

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
