import { repos, useApp, wsId } from '../../app/state';
import { t } from '../../i18n';
import { DAY_MS } from '../../core/spaced-repetition';
import { DIGEST_DAYS, DIGEST_INSTRUCTION, buildDigestInput, isDigestEmpty } from '../../core/weekly-digest';
import { openAiPreview } from '../ai/AiPreview';
import { markdownToHtml } from '../../editor/markdown';
import { htmlToDoc } from '../../editor/serialize';
import { createPage } from '../actions';

/**
 * Gathers the last week's pages and tasks and opens the AI review dialog with a digest of them.
 * Nothing is saved unless the user chooses "Save as page".
 */
export async function openWeeklyDigest(now = Date.now()) {
  const ws = wsId();
  const since = now - DIGEST_DAYS * DAY_MS;
  const [pages, tasks] = await Promise.all([repos().pages.listAllLive(ws), repos().tasks.list(ws)]);
  const input = buildDigestInput(
    pages.filter((p) => p.kind === 'page' && !p.is_template),
    tasks,
    since,
    now,
  );
  if (isDigestEmpty(input)) {
    useApp.getState().toast(t('home.digest.empty'), 'info');
    return;
  }
  const date = new Date(now).toLocaleDateString(useApp.getState().lang, { day: 'numeric', month: 'long', year: 'numeric' });
  openAiPreview({
    action: 'custom',
    label: t('home.digest'),
    instruction: DIGEST_INSTRUCTION,
    original: input.text,
    insertLabel: t('home.digest.save'),
    onInsert: (md) => void createPage(null, t('home.digest.title', { date }), htmlToDoc(markdownToHtml(md))),
  });
}
