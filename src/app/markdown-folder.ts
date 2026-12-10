/**
 * Keeps a live Markdown copy of the current workspace in a folder the user chose
 * (Settings → Markdown folder). One-way: Noesis stays the source of truth. Runs every minute
 * and when the window loses focus; only pages whose content, place or link targets changed are
 * written again, and only files this app wrote (the manifest) are ever removed. Planning lives
 * in core/markdown-folder.ts, path checks in the Rust core (src-tauri/src/mdfolder.rs).
 */
import { create } from 'zustand';
import { useApp } from './state';
import { markdownFolder } from '../lib/platform';
import { contentHash, dirOf, emptyManifest, markdownTable, mirrorFile, planRun, type MirrorManifest, type MirrorPage } from '../core/markdown-folder';
import type { Repos } from '../core/store';
import type { Page } from '../core/types';

export const MARKDOWN_FOLDER_KEY = 'markdown-folder';
const ROUND_MS = 60_000;

export interface MarkdownFolderState {
  /** The `Noesis Markdown` folder, or null when none is chosen. */
  root: string | null;
  running: boolean;
  lastRunAt: number | null;
  files: number;
  lastError: string | null;
}

export const useMarkdownFolder = create<MarkdownFolderState>(() => ({ root: null, running: false, lastRunAt: null, files: 0, lastError: null }));

let inFlight: Promise<void> | null = null;

function repos(): Repos {
  const r = useApp.getState().repos;
  if (!r) throw new Error('Noesis is still starting.');
  return r;
}

async function loadManifest(r: Repos, root: string | null): Promise<MirrorManifest> {
  const m = await r.settings.get<MirrorManifest | null>(MARKDOWN_FOLDER_KEY, null);
  if (!m || m.root !== root || typeof m.files !== 'object' || !m.files) return emptyManifest(root);
  return { root, files: m.files, orphans: Array.isArray(m.orphans) ? m.orphans : [], lastRunAt: m.lastRunAt ?? null };
}

/** Reads the chosen folder and the last run from storage (for the Settings panel). */
export async function refreshMarkdownFolderState() {
  const r = useApp.getState().repos;
  const root = await markdownFolder.current();
  const m = r && root ? await loadManifest(r, root) : emptyManifest(root);
  useMarkdownFolder.setState({ root, lastRunAt: m.lastRunAt, files: Object.keys(m.files).length });
}

async function workspacePages(r: Repos, workspaceId: string) {
  // Metadata only (the same pages as listAllLive); bodies load just for pages being written.
  const pages = await r.db.all<Pick<Page, 'id' | 'parent_id' | 'kind' | 'title' | 'updated_at'>>(
    'SELECT id, parent_id, kind, title, updated_at FROM pages WHERE workspace_id = ? AND deleted_at IS NULL ORDER BY sort_order, created_at',
    [workspaceId],
  );
  const tags = new Map<string, string[]>();
  for (const t of await r.db.all<{ page_id: string; name: string }>(
    'SELECT pt.page_id, t.name FROM page_tags pt JOIN tags t ON t.id = pt.tag_id WHERE t.workspace_id = ? ORDER BY t.name',
    [workspaceId],
  ))
    tags.set(t.page_id, [...(tags.get(t.page_id) ?? []), t.name]);
  const links = new Map<string, string[]>();
  for (const l of await r.db.all<{ source_id: string; target_id: string }>(
    'SELECT l.source_id, l.target_id FROM page_links l JOIN pages p ON p.id = l.source_id WHERE p.workspace_id = ?',
    [workspaceId],
  ))
    links.set(l.source_id, [...(links.get(l.source_id) ?? []), l.target_id]);
  const rows = new Map<string, string>();
  for (const d of await r.db.all<{ database_id: string; m: number; n: number }>(
    'SELECT r.database_id, MAX(r.updated_at) AS m, COUNT(*) AS n FROM db_rows r JOIN pages p ON p.id = r.database_id WHERE p.workspace_id = ? GROUP BY r.database_id',
    [workspaceId],
  ))
    rows.set(d.database_id, `${d.m}:${d.n}`);
  const mirror: MirrorPage[] = pages.map((p) => ({
    id: p.id,
    title: p.title,
    parent_id: p.parent_id,
    stamp: [p.updated_at, p.title, (tags.get(p.id) ?? []).join(','), p.kind === 'database' ? (rows.get(p.id) ?? '0') : ''].join('\u0001'),
    links: links.get(p.id),
  }));
  return { pages, tags, mirror };
}

/** One run: writes what changed and removes files of pages that are gone, moved or renamed. */
export function updateMarkdownFolder(): Promise<void> {
  inFlight ??= (async () => {
    useMarkdownFolder.setState({ running: true });
    let manifest: MirrorManifest | null = null;
    const r = useApp.getState().repos;
    try {
      if (!r) throw new Error('Noesis is still starting.');
      const root = await markdownFolder.current();
      useMarkdownFolder.setState({ root });
      const workspaceId = useApp.getState().workspaceId;
      if (!root || !workspaceId) return;
      manifest = await loadManifest(r, root);
      const { pages, tags, mirror } = await workspacePages(r, workspaceId);
      // The exporter (and JSZip with it) loads only when a copy is written.
      const { databaseTable, pageBodyMarkdown } = await import('../export/exporter');
      const byId = new Map(pages.map((p) => [p.id, p]));
      const plan = planRun(mirror, manifest);
      // Write first, then remove: a run that stops halfway leaves an extra file, never a missing one.
      for (const job of plan.render) {
        const page = byId.get(job.id)!;
        const body =
          page.kind === 'database'
            ? markdownTable(await databaseTable(r, page.id))
            : pageBodyMarkdown((await r.db.get<Pick<Page, 'content_json'>>('SELECT content_json FROM pages WHERE id = ?', [page.id])) ?? { content_json: null }, dirOf(job.path), plan.paths);
        const text = mirrorFile(page, body, tags.get(page.id));
        const hash = contentHash(text);
        const prev = manifest.files[job.id];
        if (!prev || prev.path !== job.path || prev.hash !== hash) await markdownFolder.write(job.path, text);
        manifest.files[job.id] = { path: job.path, version: job.version, hash };
      }
      const failed: string[] = [];
      for (const path of plan.remove) {
        try {
          await markdownFolder.remove(path);
        } catch {
          failed.push(path);
        }
      }
      for (const id of Object.keys(manifest.files)) if (!byId.has(id)) delete manifest.files[id];
      manifest.orphans = failed;
      manifest.lastRunAt = Date.now();
      useMarkdownFolder.setState({ lastError: null });
    } catch (e) {
      useMarkdownFolder.setState({ lastError: (e as Error).message });
      throw e;
    } finally {
      // Keep what was written even when the run stopped, so the next run does not redo it.
      if (manifest && r) {
        await r.settings.set(MARKDOWN_FOLDER_KEY, manifest).catch(() => undefined);
        useMarkdownFolder.setState({ lastRunAt: manifest.lastRunAt, files: Object.keys(manifest.files).length });
      }
      useMarkdownFolder.setState({ running: false });
      inFlight = null;
    }
  })();
  return inFlight;
}

/** Picks the folder in the native dialog and writes the first copy. */
export async function chooseMarkdownFolder() {
  const root = await markdownFolder.choose();
  if (!root) return;
  useMarkdownFolder.setState({ root, lastError: null });
  await updateMarkdownFolder();
}

/** Stops updating and forgets the folder; the files already written stay where they are. */
export async function stopMarkdownFolder() {
  await inFlight?.catch(() => undefined);
  await markdownFolder.forget();
  await repos().settings.set(MARKDOWN_FOLDER_KEY, emptyManifest());
  useMarkdownFolder.setState({ root: null, lastRunAt: null, files: 0, lastError: null });
}

let loopStarted = false;
/** Updates the copy every minute and when the window loses focus, while a folder is chosen. */
export function startMarkdownFolderLoop() {
  if (loopStarted || typeof window === 'undefined') return;
  loopStarted = true;
  const tick = () => {
    if (!useApp.getState().repos || !useMarkdownFolder.getState().root) return;
    void updateMarkdownFolder().catch((e) => console.warn('markdown folder', e));
  };
  void refreshMarkdownFolderState()
    .then(() => setTimeout(tick, 20_000))
    .catch(() => undefined);
  setInterval(tick, ROUND_MS);
  window.addEventListener('blur', tick);
}
