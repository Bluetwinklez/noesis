/**
 * Note maintenance report: broken links, orphan pages, duplicate pages, untagged pages and stale
 * pages of one workspace, in one place. Read-only. The app's "Note maintenance" view and the MCP
 * tools `check_links` and `get_maintenance_report` all use this module.
 *
 * Definitions (see docs/note-maintenance.md):
 * - Pages that are templates, daily notes, archived, databases, web clips or "containers" are not
 *   treated as notes that need care, so they never show up as untagged, unlinked or stale.
 *   A container is a top-level page with sub-pages, or any page with sub-pages and (almost) no text.
 * - Broken link: a link from a live page to a page that is missing or in the trash (`PageRepo.linkHealth`).
 * - Orphan: a page whose parent is missing or trashed, or a note without any link to or from another live page.
 * - Duplicate: live notes with the same normalised text (`findDuplicateGroups`, Turkish-aware).
 * - Untagged: a note without any tag.
 * - Stale: a note not edited for `staleDays` days (default 180).
 */
import type { Repos } from './store';
import { extractDoc, type DocNode } from './doc';
import {
  DEFAULT_MIN_DUPLICATE_CHARS,
  findDuplicateGroups,
  normalizeDuplicateText,
  type DuplicateGroup,
  type DuplicatePageInput,
} from './duplicates';
import { hasPrivateMarkers, redactDoc, redactPlainText } from './privacy';
import type { BrokenLink, LinkHealthReport, OrphanPage } from './repos/pages';
import { parsePageChanges } from './repos/page-batches';
import { tagName } from './page-changes';
import { parseJson } from '../lib/util';

export const DEFAULT_STALE_DAYS = 180;
/** Choices offered in the UI; any whole number of days from 1 to MAX_STALE_DAYS is accepted elsewhere. */
export const STALE_DAY_CHOICES = [30, 90, 180, 365] as const;
export const MAX_STALE_DAYS = 3650;
const DAY_MS = 86_400_000;

export const MAX_CHECK_LINKS_ENTRIES = 200;

/** Caps the combined length of two lists at `max` without starving the smaller list. */
export function capPair<A, B>(a: A[], b: B[], max: number): [A[], B[]] {
  if (a.length + b.length <= max) return [a, b];
  const half = Math.floor(max / 2);
  if (a.length <= half) return [a, b.slice(0, max - a.length)];
  if (b.length <= half) return [a.slice(0, max - b.length), b];
  return [a.slice(0, half), b.slice(0, max - half)];
}

/**
 * The output of the MCP tool `check_links`: broken links and parent-less pages, capped at
 * `MAX_CHECK_LINKS_ENTRIES` entries together, with titles passed through `cleanTitle`.
 */
export function shapeLinkCheck(
  report: LinkHealthReport,
  cleanTitle: (title: string) => string,
  max = MAX_CHECK_LINKS_ENTRIES,
) {
  const cleanOpt = (title: string | null) => (title === null ? null : cleanTitle(title));
  const totalBroken = report.brokenLinks.length;
  const totalOrphans = report.orphans.length;
  const total = totalBroken + totalOrphans;
  const [brokenSlice, orphanSlice] = capPair(report.brokenLinks, report.orphans, max);
  return {
    broken_links: brokenSlice.map((b) => ({
      source_id: b.source_id,
      source_title: cleanTitle(b.source_title),
      target_id: b.target_id,
      target_title: cleanOpt(b.target_title),
      reason: b.reason,
    })),
    orphans: orphanSlice.map((o) => ({
      id: o.id,
      title: cleanTitle(o.title),
      parent_id: o.parent_id,
      parent_title: cleanOpt(o.parent_title),
      reason: o.reason,
    })),
    total_broken_links: totalBroken,
    total_orphans: totalOrphans,
    total,
    truncated: brokenSlice.length + orphanSlice.length < total,
  };
}

/** A page as the maintenance checks need it. `content_text` must already be the text that may be shown. */
export interface MaintenancePageInput extends DuplicatePageInput {
  is_template: number;
  web_origin: string | null;
  archived_at: number | null;
  updated_at: number;
  has_tags: boolean;
  is_daily: boolean;
}

export type OrphanReason = 'missing' | 'trashed' | 'unlinked';

export interface MaintenanceOrphan {
  id: string;
  title: string;
  parentId: string | null;
  parentTitle: string | null;
  reason: OrphanReason;
}

export interface MaintenanceNote {
  id: string;
  title: string;
  parentId: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface MaintenanceExcluded {
  templates: number;
  dailyNotes: number;
  webClips: number;
  containers: number;
  databases: number;
  archived: number;
}

export interface MaintenanceAnalysis {
  /** Notes without any link to or from another live page. */
  unlinked: MaintenanceNote[];
  duplicates: DuplicateGroup[];
  untagged: MaintenanceNote[];
  /** Oldest edit first. */
  stale: MaintenanceNote[];
  excluded: MaintenanceExcluded;
}

export interface AnalyzeOptions {
  now: number;
  staleDays: number;
  getTitle?: (page: MaintenancePageInput) => string;
  minDuplicateChars?: number;
}

const collator = new Intl.Collator('tr');
const byTitle = (a: MaintenanceNote, b: MaintenanceNote) => collator.compare(a.title, b.title) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * Pure analysis over live pages (`deleted_at` must be null) and `[source, target]` page links.
 * Links to or from pages that are not in `pages` (missing, trashed, other workspace) and self
 * links do not count as connections.
 */
export function analyzeMaintenance(
  pages: readonly MaintenancePageInput[],
  links: readonly (readonly [string, string])[],
  opts: AnalyzeOptions,
): MaintenanceAnalysis {
  const getTitle = opts.getTitle ?? ((p: MaintenancePageInput) => p.title || 'Untitled');
  const minChars = opts.minDuplicateChars ?? DEFAULT_MIN_DUPLICATE_CHARS;
  const staleDays = Number.isFinite(opts.staleDays) ? Math.max(1, Math.floor(opts.staleDays)) : DEFAULT_STALE_DAYS;
  const cutoff = opts.now - staleDays * DAY_MS;

  const live = pages.filter((p) => !p.deleted_at);
  const liveIds = new Set(live.map((p) => p.id));
  const hasChild = new Set<string>();
  for (const p of live) if (p.parent_id && liveIds.has(p.parent_id)) hasChild.add(p.parent_id);

  const connected = new Set<string>();
  for (const [source, target] of links) {
    if (source === target || !liveIds.has(source) || !liveIds.has(target)) continue;
    connected.add(source);
    connected.add(target);
  }

  const excluded: MaintenanceExcluded = { templates: 0, dailyNotes: 0, webClips: 0, containers: 0, databases: 0, archived: 0 };
  const unlinked: MaintenanceNote[] = [];
  const untagged: MaintenanceNote[] = [];
  const stale: MaintenanceNote[] = [];

  // Why a page is left out of the "needs care" lists; the first matching reason is counted.
  const isContainer = (p: MaintenancePageInput) =>
    hasChild.has(p.id) && (p.parent_id === null || normalizeDuplicateText(p.content_text).length < minChars);
  const skipReason = (p: MaintenancePageInput): keyof MaintenanceExcluded | null => {
    if (p.archived_at !== null) return 'archived';
    if (p.kind !== 'page') return 'databases';
    if (p.is_template) return 'templates';
    if (p.is_daily) return 'dailyNotes';
    if (p.web_origin !== null) return 'webClips';
    if (isContainer(p)) return 'containers';
    return null;
  };

  for (const p of live) {
    const reason = skipReason(p);
    if (reason) {
      excluded[reason]++;
      continue;
    }
    const note: MaintenanceNote = {
      id: p.id,
      title: getTitle(p) || 'Untitled',
      parentId: p.parent_id,
      createdAt: p.created_at,
      updatedAt: p.updated_at,
    };
    if (!connected.has(p.id)) unlinked.push(note);
    if (!p.has_tags) untagged.push(note);
    if (p.updated_at < cutoff) stale.push(note);
  }

  const duplicates = findDuplicateGroups(live, {
    minChars,
    getText: (p) => p.content_text,
    getTitle,
    // Copies of templates, daily notes and archived pages are expected; copies of web clips are not.
    exclude: (p) => {
      const reason = skipReason(p);
      return reason === 'templates' || reason === 'dailyNotes' || reason === 'archived';
    },
  });

  unlinked.sort(byTitle);
  untagged.sort(byTitle);
  stale.sort((a, b) => a.updatedAt - b.updatedAt || byTitle(a, b));
  return { unlinked, duplicates, untagged, stale, excluded };
}

export interface MaintenanceReport extends MaintenanceAnalysis {
  generatedAt: number;
  staleDays: number;
  brokenLinks: BrokenLink[];
  /** Pages with a missing or trashed parent first, then notes without any links. */
  orphans: MaintenanceOrphan[];
  /** Ids of pages that hold text from the web (they may appear as link sources or duplicates). */
  webPageIds: ReadonlySet<string>;
  counts: {
    brokenLinks: number;
    orphans: number;
    duplicateGroups: number;
    duplicatePages: number;
    untagged: number;
    stale: number;
    total: number;
  };
}

export interface MaintenanceOptions {
  staleDays?: number;
  now?: number;
  /** Leave out `<private>...</private>` text and titles (MCP). */
  publicOnly?: boolean;
}

type PageRow = Omit<MaintenancePageInput, 'has_tags' | 'is_daily'> & {
  has_tags: number;
  is_daily: number;
  /** Only selected when the page may hold private text (public-only mode). */
  maybe_json: string | null;
};

/** The text of a page without `<private>` parts; `json` is the stored document if it may hold private text. */
export function publicPageText(text: string, json: string | null): string {
  if (!hasPrivateMarkers(text) && (!json || !hasPrivateMarkers(json))) return text;
  const doc = parseJson<DocNode | null>(json, null);
  return doc ? extractDoc(redactDoc(doc)).text : redactPlainText(text);
}

const publicTitleOf = (title: string) => redactPlainText(title || 'Untitled') || 'Untitled';

/** Builds the whole report with a handful of queries (pages, links) and one link health query. */
export async function buildMaintenanceReport(
  repos: Repos,
  workspaceId: string,
  opts: MaintenanceOptions = {},
): Promise<MaintenanceReport> {
  const now = opts.now ?? Date.now();
  const staleDays = Math.min(MAX_STALE_DAYS, Math.max(1, Math.floor(opts.staleDays ?? DEFAULT_STALE_DAYS)));
  const publicOnly = !!opts.publicOnly;

  const rows = await repos.db.all<PageRow>(
    `SELECT p.id, p.parent_id, p.kind, p.title, p.content_text, p.created_at, p.updated_at, p.deleted_at,
            p.is_template, p.web_origin, p.archived_at,
            ${publicOnly ? "CASE WHEN p.content_json LIKE '%private%' THEN p.content_json END" : 'NULL'} AS maybe_json,
            EXISTS (SELECT 1 FROM page_tags pt WHERE pt.page_id = p.id) AS has_tags,
            EXISTS (SELECT 1 FROM daily_notes d WHERE d.page_id = p.id) AS is_daily
       FROM pages p WHERE p.workspace_id = ? AND p.deleted_at IS NULL`,
    [workspaceId],
  );
  const links = await repos.db.all<{ source_id: string; target_id: string }>(
    `SELECT l.source_id, l.target_id FROM page_links l JOIN pages s ON s.id = l.source_id
      WHERE s.workspace_id = ? AND s.deleted_at IS NULL`,
    [workspaceId],
  );

  const pages: MaintenancePageInput[] = rows.map(({ maybe_json, has_tags, is_daily, ...p }) => ({
    ...p,
    title: publicOnly ? publicTitleOf(p.title) : p.title,
    content_text: publicOnly ? publicPageText(p.content_text, maybe_json) : p.content_text,
    has_tags: !!has_tags,
    is_daily: !!is_daily,
  }));
  const analysis = analyzeMaintenance(pages, links.map((l) => [l.source_id, l.target_id] as const), {
    now,
    staleDays,
    getTitle: (p) => p.title || 'Untitled',
  });

  const health = await repos.pages.linkHealth(workspaceId, publicOnly);
  const clean = (title: string) => (publicOnly ? publicTitleOf(title) : title);
  const cleanOpt = (title: string | null) => (title === null ? null : clean(title));
  const brokenLinks: BrokenLink[] = health.brokenLinks.map((b) => ({
    ...b,
    source_title: clean(b.source_title),
    target_title: cleanOpt(b.target_title),
  }));
  const parentOrphans: MaintenanceOrphan[] = health.orphans.map((o: OrphanPage) => ({
    id: o.id,
    title: clean(o.title),
    parentId: o.parent_id,
    parentTitle: cleanOpt(o.parent_title),
    reason: o.reason,
  }));
  const orphanIds = new Set(parentOrphans.map((o) => o.id));
  const orphans: MaintenanceOrphan[] = [
    ...parentOrphans,
    ...analysis.unlinked
      .filter((n) => !orphanIds.has(n.id))
      .map((n) => ({ id: n.id, title: n.title, parentId: n.parentId, parentTitle: null, reason: 'unlinked' as const })),
  ];

  const duplicatePages = analysis.duplicates.reduce((sum, g) => sum + g.pages.length, 0);
  const counts = {
    brokenLinks: brokenLinks.length,
    orphans: orphans.length,
    duplicateGroups: analysis.duplicates.length,
    duplicatePages,
    untagged: analysis.untagged.length,
    stale: analysis.stale.length,
    total: 0,
  };
  counts.total = counts.brokenLinks + counts.orphans + counts.duplicateGroups + counts.untagged + counts.stale;

  return {
    ...analysis,
    generatedAt: now,
    staleDays,
    brokenLinks,
    orphans,
    webPageIds: new Set(pages.filter((p) => p.web_origin !== null).map((p) => p.id)),
    counts,
  };
}

/** Most pages one tagging action changes (one undoable batch; the batch limit of `parsePageChanges`). */
export const MAX_TAGGED_PAGES = 100;
/** Name recorded for batches made by the person in the app (the Undo button reads them back). */
export const MAINTENANCE_CLIENT = 'Noesis';

export interface TagPagesResult {
  /** Undo with `repos.pageBatches.undo`; null when every page already had the tag. */
  batchId: string | null;
  changedPages: number;
}

/**
 * The person's own action: adds one tag (an existing one, matched with Turkish-aware case rules,
 * or a new one) to up to `MAX_TAGGED_PAGES` pages as one batch that can be undone. Not recorded in
 * the AI activity timeline, because no assistant did it. Throws for an invalid name or a page that
 * is gone, trashed or in another workspace, and then changes nothing.
 */
export async function addTagToPages(
  repos: Repos,
  workspaceId: string,
  pageIds: readonly string[],
  tag: string,
): Promise<TagPagesResult> {
  const ids = [...new Set(pageIds)];
  if (!ids.length) return { batchId: null, changedPages: 0 };
  if (ids.length > MAX_TAGGED_PAGES) throw new Error(`Select at most ${MAX_TAGGED_PAGES} pages at a time.`);
  const name = tagName(tag, 'tag');
  const changes = parsePageChanges(ids.map((page_id) => ({ page_id, add_tags: [name] })));
  const plan = await repos.pageBatches.plan(workspaceId, changes);
  if (!plan.items.length) return { batchId: null, changedPages: 0 };
  const done = await repos.pageBatches.apply(workspaceId, MAINTENANCE_CLIENT, changes, plan, async () => {}, { activity: false });
  return { batchId: done.batch_id, changedPages: done.changed_pages };
}
