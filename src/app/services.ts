import { normalizeHotkeyPrefs } from '../core/hotkeys';
import { normalizeCustomPrompts } from '../ai/custom-prompts';
import { useApp, repos, wsId, DEFAULT_PREFS, normalizeMcpPermissions, type ConsentRequest, type Prefs } from './state';
import { legacyAutoApprove, resolveMcpApproval } from '../mcp/approval';
import { createProvider } from '../ai/providers';
import { AiError, DEFAULT_AI_CONFIG, PROVIDER_DEFAULTS, type AiConfig, type AiProvider, type ProviderId } from '../ai/types';
import { blobStore, fetchPublicUrl, notify, secrets } from '../lib/platform';
import { IngestionPipeline, mediaConsentKey } from '../ingestion/pipeline';
import { getPdfJsLoader } from '../ingestion/extractors';
import { requestMediaConsent } from '../features/sources/MediaConsent';
import { applyPalette } from './palettes';
import { relayErrorText } from './relay';
import { t } from '../i18n';
import type { Lang, MessageKey } from '../i18n';
import { applyVisualTheme, visualThemeById } from './visual-themes';

export const apiKeyName = (p: ProviderId) => `ai.${p}.apiKey`;

let prefsSaveQueue: Promise<void> = Promise.resolve();

export async function savePrefs(patch: Partial<Prefs>) {
  const prefs = { ...useApp.getState().prefs, ...patch };
  // Older sidecar builds read mcpAutoApprove from the database; keep it in step with the level.
  prefs.mcpAutoApprove = legacyAutoApprove(prefs.mcpApproval);
  useApp.setState({ prefs });
  applyTheme(prefs);
  // Fast consecutive controls (for example style then accent) must reach storage
  // in the same order in which the UI applied them.
  prefsSaveQueue = prefsSaveQueue.catch(() => undefined).then(() => repos().settings.set('prefs', prefs));
  await prefsSaveQueue;
}

export async function saveLang(lang: Lang) {
  useApp.setState({ lang });
  document.documentElement.lang = lang;
  await repos().settings.set('lang', lang);
}

export async function saveAiConfig(config: AiConfig) {
  useApp.setState({ ai: config });
  await repos().settings.set('ai', config);
  useApp.setState({ hasApiKey: config.provider === 'none' ? false : !!(await secrets.get(apiKeyName(config.provider))) });
}

export function configForProvider(id: ProviderId, current: AiConfig): AiConfig {
  if (id === 'none') return { ...current, provider: 'none' };
  return { ...DEFAULT_AI_CONFIG, ...PROVIDER_DEFAULTS[id], provider: id, temperature: current.temperature };
}

export async function loadSettings() {
  const r = repos();
  const stored = await r.settings.get<Partial<Prefs>>('prefs', {});
  const prefs = { ...DEFAULT_PREFS, ...stored };
  prefs.visualTheme = visualThemeById(stored.visualTheme).id;
  prefs.phoneNotesSort = stored.phoneNotesSort === 'title' ? 'title' : 'recent';
  prefs.dailyNoteTitleFormat = stored.dailyNoteTitleFormat === 'short' || stored.dailyNoteTitleFormat === 'long' ? stored.dailyNoteTitleFormat : 'iso';
  prefs.dailyNoteTemplateId = typeof stored.dailyNoteTemplateId === 'string' && stored.dailyNoteTemplateId ? stored.dailyNoteTemplateId : null;
  // Older versions only had the boolean mcpAutoApprove; true maps to 'none', everything else to 'all'.
  prefs.mcpApproval = resolveMcpApproval(stored);
  prefs.mcpAutoApprove = legacyAutoApprove(prefs.mcpApproval);
  prefs.mcpPermissions = normalizeMcpPermissions(stored.mcpPermissions);
  prefs.aiCustomPrompts = normalizeCustomPrompts(stored.aiCustomPrompts);
  prefs.hotkeys = normalizeHotkeyPrefs(stored.hotkeys);
  prefs.mediaCloudConsents = Array.isArray(stored.mediaCloudConsents) ? stored.mediaCloudConsents.filter((id) => typeof id === 'string') : [];
  prefs.backupBeforeAi = typeof stored.backupBeforeAi === 'boolean' ? stored.backupBeforeAi : DEFAULT_PREFS.backupBeforeAi;
  prefs.lastBeforeAiBackupAt = typeof stored.lastBeforeAiBackupAt === 'number' && Number.isFinite(stored.lastBeforeAiBackupAt) ? stored.lastBeforeAiBackupAt : null;
  // Older versions had a serif on/off switch.
  if (!stored.editorFont && stored.serif) prefs.editorFont = 'serif';
  delete prefs.serif;
  const lang = await r.settings.get<Lang>('lang', navigator.language?.startsWith('tr') ? 'tr' : 'en');
  const ai = { ...DEFAULT_AI_CONFIG, ...(await r.settings.get<Partial<AiConfig>>('ai', {})) };
  const workspaceId = await r.settings.get<string | null>('workspaceId', null);
  const hasApiKey = ai.provider !== 'none' && !!(await secrets.get(apiKeyName(ai.provider)).catch(() => null));
  useApp.setState({ prefs, lang, ai, hasApiKey, workspaceId });
  document.documentElement.lang = lang;
  applyTheme(prefs);
}

export function applyTheme(prefs: Prefs) {
  const root = document.documentElement;
  const dark = prefs.theme === 'dark' || (prefs.theme === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches);
  root.classList.toggle('dark', dark);
  // theme-early.js painted a plain colour before the styles loaded; the stylesheet takes over now.
  root.style.background = '';
  try {
    localStorage.setItem('noesis.earlyTheme', prefs.theme);
  } catch {
    // Storage may be unavailable (private mode); the first frame then follows the system.
  }
  applyVisualTheme(root, prefs.visualTheme);
  applyPalette(root, prefs.palette, dark);
  root.style.setProperty('--accent-h', String(prefs.accentHue));
  root.style.setProperty('--editor-font-size', `${prefs.editorFontSize}px`);
  root.style.fontSize = prefs.uiScale === 100 ? '' : `${prefs.uiScale}%`;
  root.style.setProperty('--editor-line-height', LINE_HEIGHTS[prefs.lineHeight] ?? LINE_HEIGHTS.normal);
  root.style.setProperty('--editor-font', `var(${EDITOR_FONTS[prefs.editorFont] ?? EDITOR_FONTS.sans})`);
  root.classList.toggle('reduce-motion', prefs.motion === 'reduce' || (prefs.motion === 'system' && window.matchMedia('(prefers-reduced-motion: reduce)').matches));
}

const LINE_HEIGHTS: Record<Prefs['lineHeight'], string> = { compact: '1.5', normal: '1.7', relaxed: '1.95' };
const EDITOR_FONTS: Record<Prefs['editorFont'], string> = { sans: '--font-sans', serif: '--font-serif', mono: '--font-mono' };

/** Builds the active provider, or null when AI is off. */
export async function activeProvider(): Promise<AiProvider | null> {
  const { ai } = useApp.getState();
  if (ai.provider === 'none') return null;
  const key = await secrets.get(apiKeyName(ai.provider)).catch(() => null);
  return createProvider(ai, key);
}

/**
 * Returns a provider that the user allowed to receive content.
 * Cloud providers need standing or one-time consent; local servers do not.
 */
export async function providerWithConsent(signal?: AbortSignal): Promise<AiProvider> {
  if (signal?.aborted) throw new AiError('cancelled', 'Cancelled');
  const provider = await activeProvider();
  if (signal?.aborted) throw new AiError('cancelled', 'Cancelled');
  if (!provider) throw new AiError('not_configured', t('ai.notConfigured'));
  if (!provider.isCloud) return provider;
  const { prefs } = useApp.getState();
  if (prefs.cloudConsents.includes(provider.id)) return provider;
  const ok = await new Promise<boolean>((resolve, reject) => {
    let settled = false;
    let req: ConsentRequest;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      if (useApp.getState().consent === req) useApp.setState({ consent: null });
      reject(new AiError('cancelled', 'Cancelled'));
    };
    req = {
      providerId: provider.id,
      providerLabel: provider.label,
      resolve: (allowed: boolean) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        if (useApp.getState().consent === req) useApp.setState({ consent: null });
        resolve(allowed);
      },
    };
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    useApp.setState({ consent: req });
  });
  if (signal?.aborted) throw new AiError('cancelled', 'Cancelled');
  if (!ok) throw new AiError('consent', t('ai.denied'));
  return provider;
}

/** Variant for background jobs: never prompts, only uses standing consent. */
async function providerForBackground(): Promise<AiProvider | null> {
  const provider = await activeProvider();
  if (!provider) return null;
  if (!provider.isCloud) return provider;
  return useApp.getState().prefs.cloudConsents.includes(provider.id) ? provider : null;
}

let pipeline: IngestionPipeline | null = null;
export function ingestion(): IngestionPipeline {
  if (!pipeline) {
    const r = repos();
    pipeline = new IngestionPipeline({
      sources: r.sources,
      attachments: r.attachments,
      blobs: blobStore,
      getProvider: (purpose) => purpose === 'embeddings' ? providerForBackground() : activeProvider(),
      authorizeMedia: async (source, provider, signal) => {
        const key = mediaConsentKey(provider.config);
        if (key && useApp.getState().prefs.mediaCloudConsents.includes(key)) return true;
        return requestMediaConsent(source.origin, provider.label, signal);
      },
      fetchUrl: (url, signal) => fetchPublicUrl(url, { signal, headers: { Accept: 'text/html,application/xhtml+xml,application/pdf;q=0.9,*/*;q=0.5' } }),
      ocr: {
        image: async (bytes, mime, signal) => (await (await import('../ingestion/ocr')).ocrImage(new Blob([bytes as BlobPart], { type: mime }), signal)).text,
        pdf: async (bytes, signal) => {
          const loader = getPdfJsLoader();
          if (!loader) return [];
          const pages = await (await import('../ingestion/ocr')).ocrPdf(bytes, loader as never, signal);
          return pages.map((p) => ({ pageNumber: p.pageNumber ?? 0, text: p.text }));
        },
      },
      onProgress: () => useApp.getState().bump(),
    });
  }
  return pipeline;
}

/** Codes the Rust core returns for the inbox folder (src-tauri/src/inboxfolder.rs). */
const INBOX_ERRORS: Record<string, MessageKey> = {
  'inbox-overlap-data': 'inboxFolder.error.data',
  'inbox-overlap-markdown': 'inboxFolder.error.markdown',
  'inbox-overlap-sync': 'inboxFolder.error.sync',
  'inbox-overlap-other': 'inboxFolder.error.other',
  'inbox-unavailable': 'inboxFolder.error.unavailable',
  'inbox-none': 'inboxFolder.error.unavailable',
  'inbox-processed': 'inboxFolder.error.processed',
};

export function errorMessage(e: unknown): string {
  const relay = relayErrorText(e);
  if (relay) return relay;
  const message = e instanceof Error ? e.message : String(e);
  return message in INBOX_ERRORS ? t(INBOX_ERRORS[message]) : message;
}

export function reportError(e: unknown) {
  const msg = errorMessage(e);
  const ai = e instanceof AiError;
  console.error(e);
  useApp.getState().toast(
    msg,
    'error',
    ai && (e.code === 'auth' || e.code === 'not_configured')
      ? { label: t('ai.openSettings'), run: () => useApp.getState().navigate({ name: 'settings', section: 'ai' }) }
      : undefined,
  );
}

/** Polls due task reminders and shows OS notifications. */
export function startReminderLoop() {
  const tick = async () => {
    const st = useApp.getState();
    if (!st.repos || !st.prefs.notifyReminders) return;
    try {
      for (const task of await st.repos.tasks.dueReminders()) {
        await notify(t('task.reminderTitle'), task.title);
        await st.repos.tasks.markNotified(task.id);
      }
    } catch (e) {
      console.warn('reminder loop', e);
    }
  };
  void tick();
  return window.setInterval(tick, 30_000);
}

export async function setWorkspace(id: string) {
  useApp.setState({ workspaceId: id, route: { name: 'home' }, back: [], forward: [] });
  await repos().settings.set('workspaceId', id);
  useApp.getState().bump();
}

export { wsId };
