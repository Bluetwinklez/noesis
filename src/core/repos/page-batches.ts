import type { Database, Executor } from '../db/driver';
import type { Page, Tag } from '../types';
import { now, uid } from '../../lib/util';
import { applyTagPlan, changeString, pageParent, pageTitle, planTags, tagEdits, tagKey, validatePageMoves, writePageMetadata } from '../page-changes';
import { AgentActivityRepo } from './agent-activity';

export interface PageChange {
  page_id: string;
  title?: string;
  parent_id?: string | null;
  add_tags: string[];
  remove_tags: string[];
}
export interface BatchValues { title: string; parent_id: string | null; sort_order: number; tags: Tag[] }
export interface BatchChange { page_id: string; before: BatchValues; after: BatchValues; created_tag_ids: string[] }
export interface PageBatch {
  id: string;
  workspace_id: string;
  client: string;
  created_at: number;
  undone_at: number | null;
  changes_json: string;
}
export interface UndoSkip { page_id: string; field: 'page' | 'title' | 'parent_id' | 'sort_order' | 'tags'; reason: 'changed' | 'unavailable' | 'cycle' | 'tagConflict' | 'parentSkipped' }
export interface UndoResult { restored_pages: number; skipped: UndoSkip[] }

export function parsePageChanges(value: unknown): PageChange[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 100) throw new Error('"changes" must contain 1-100 items.');
  const seen = new Set<string>();
  return value.map((v: unknown, i) => {
    try {
      if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('Expected an object.');
      const a = v as Record<string, unknown>;
      const page_id = changeString(a.page_id, 'page_id');
      if (seen.has(page_id)) throw new Error('A page may appear only once.');
      seen.add(page_id);
      if (Object.keys(a).some((key) => !['page_id', 'title', 'parent_id', 'add_tags', 'remove_tags'].includes(key))) throw new Error('Unknown change field.');
      if (!['title', 'parent_id', 'add_tags', 'remove_tags'].some((key) => key in a)) throw new Error('At least one change is required.');
      const { add: add_tags, remove: remove_tags } = tagEdits(a.add_tags, a.remove_tags, 'add_tags', 'remove_tags');
      return { page_id, ...('title' in a ? { title: pageTitle(a.title) } : {}), ...('parent_id' in a ? { parent_id: pageParent(a.parent_id) } : {}), add_tags, remove_tags };
    } catch (e) {
      throw new Error(`Item ${i + 1}: ${e instanceof Error ? e.message : String(e)}`);
    }
  });
}

const ownTags = (ex: Executor, id: string) => ex.all<Tag>('SELECT t.* FROM tags t JOIN page_tags pt ON pt.tag_id = t.id WHERE pt.page_id = ? ORDER BY t.id', [id]);
const byNameThenId = (a: Tag, b: Tag) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const marks = (list: unknown[]) => list.map(() => '?').join(',');

/** Tags of many pages with one query: on the desktop every query is a round trip to the Rust core. */
async function tagsOf(ex: Executor, ids: string[]): Promise<Map<string, Tag[]>> {
  const found = new Map<string, Tag[]>(ids.map((id) => [id, []]));
  const rows = await ex.all<Tag & { page_ref: string }>(
    `SELECT t.*, pt.page_id AS page_ref FROM tags t JOIN page_tags pt ON pt.tag_id = t.id WHERE pt.page_id IN (${marks(ids)}) ORDER BY t.id`,
    ids,
  );
  for (const { page_ref, ...tag } of rows) found.get(page_ref)?.push(tag as Tag);
  return found;
}

async function pagesOf(ex: Executor, workspaceId: string, ids: string[]): Promise<Map<string, Page>> {
  const rows = await ex.all<Page>(`SELECT * FROM pages WHERE workspace_id = ? AND id IN (${marks(ids)})`, [workspaceId, ...ids]);
  return new Map(rows.map((p) => [p.id, p]));
}

const values = (p: Page, tags: Tag[]): BatchValues => ({ title: p.title, parent_id: p.parent_id, sort_order: p.sort_order, tags });
const tagIds = (tags: Tag[]) => JSON.stringify(tags.map((t) => t.id).sort());
const tagValues = (tags: Tag[]) => JSON.stringify([...tags].sort((a, b) => a.id.localeCompare(b.id)));

/** Local undo history, shared by the app and Node MCP sidecar. Page/tag writes retain normal sync triggers. */
export class PageBatchRepo {
  constructor(private db: Database) {}

  private async fingerprint(ex: Executor, workspaceId: string, changes: PageChange[]) {
    // Also guard tag identity/name/color, including names which would have been created.
    const tags = await ex.all<Tag>('SELECT * FROM tags WHERE workspace_id = ? ORDER BY id', [workspaceId]);
    const ids = changes.map((c) => c.page_id);
    const [pages, own] = [await pagesOf(ex, workspaceId, ids), await tagsOf(ex, ids)];
    const fingerprints: string[] = [];
    for (const c of changes) {
      const names = new Set([...c.add_tags, ...c.remove_tags].map(tagKey));
      fingerprints.push(JSON.stringify({
        page: pages.get(c.page_id),
        tags: own.get(c.page_id),
        matchingTags: tags.filter((t) => names.has(tagKey(t.name))),
      }));
    }
    return fingerprints;
  }

  plan(workspaceId: string, changes: PageChange[]) {
    return this.db.transaction((tx) => this.buildPlan(workspaceId, changes, tx), { readOnly: true });
  }

  private async buildPlan(workspaceId: string, changes: PageChange[], ex: Executor) {
    const items = [];
    const plannedTagNames = new Map<string, string>();
    const ids = changes.map((c) => c.page_id);
    const pages = await pagesOf(ex, workspaceId, ids);
    const own = await tagsOf(ex, ids);
    const allTags = await ex.all<Tag>('SELECT * FROM tags WHERE workspace_id = ? ORDER BY name, id', [workspaceId]);
    for (let i = 0; i < changes.length; i++) {
      const c = changes[i];
      try {
        const p = pages.get(c.page_id);
        if (!p || p.deleted_at) throw new Error('Page is missing, trashed or in another workspace.');
        const tags = own.get(p.id) ?? [];
        const tagPlan = planTags(allTags, tags.filter((t) => t.workspace_id === workspaceId).sort(byNameThenId), c.add_tags, c.remove_tags);
        tagPlan.created = tagPlan.created.map((name) => {
          const key = tagKey(name);
          if (!plannedTagNames.has(key)) plannedTagNames.set(key, name);
          return plannedTagNames.get(key)!;
        });
        const title = c.title ?? p.title;
        const parent = c.parent_id === undefined ? p.parent_id : c.parent_id;
        if (title !== p.title || parent !== p.parent_id || tagPlan.added.length || tagPlan.removed.length || tagPlan.created.length) {
          items.push({ index: i + 1, page_id: p.id, before: values(p, tags), title, parent_id: parent, tagPlan });
        }
      } catch (e) {
        throw new Error(`Item ${i + 1} (${c.page_id}): ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    try {
      // Only explicit moves have destination restrictions; renames/tags retain their own semantics.
      // Validate no-op moves too, for example when their destination has since been archived.
      await validatePageMoves(ex, workspaceId, changes.filter((c) => c.parent_id !== undefined).map((c) => ({ page_id: c.page_id, parent_id: c.parent_id! })));
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      const index = changes.findIndex((c) => message.includes(c.page_id));
      throw new Error(`Item ${index === -1 ? 1 : index + 1}: ${message}`);
    }
    const parentTitles: Record<string, string> = {};
    for (const c of items) for (const id of [c.before.parent_id, c.parent_id]) {
      if (id && !(id in parentTitles)) parentTitles[id] = (await ex.get<{ title: string }>('SELECT title FROM pages WHERE id = ? AND workspace_id = ?', [id, workspaceId]))?.title ?? '';
    }
    return { items, parentTitles, fingerprint: await this.fingerprint(ex, workspaceId, changes) };
  }

  async apply(workspaceId: string, client: string, changes: PageChange[], approved: Awaited<ReturnType<PageBatchRepo['plan']>>, checkWrite: (ex: Executor) => Promise<void>, opts: { activity?: boolean } = {}) {
    // `activity: false` is for the user's own changes in the app: they are not an AI client's work, so the agent timeline skips them (the batch itself, and its undo, are kept).
    const recordActivity = opts.activity !== false;
    return this.db.transaction(async (tx) => {
      await checkWrite(tx);
      const current = await this.fingerprint(tx, workspaceId, changes);
      const changedIndex = current.findIndex((value, i) => value !== approved.fingerprint[i]);
      if (changedIndex !== -1) throw new Error(`Item ${changedIndex + 1} (${changes[changedIndex].page_id}): Pages or tags changed while waiting for approval; retry for fresh approval.`);
      // Unaffected ancestors may have moved while the dialog was open.
      await this.buildPlan(workspaceId, changes, tx);
      const id = uid();
      const timestamp = now();
      const records: BatchChange[] = [];
      const positions = new Map<string, number>();
      // Add links before removing unused tags: another item may be about to reuse one.
      // A new tag is made for the first page that gets it; the other pages only need the link.
      const madeTags = new Map<string, Tag>();
      for (const c of approved.items) {
        try {
          const added = [...c.tagPlan.added];
          const created: string[] = [];
          for (const name of c.tagPlan.created) {
            const made = madeTags.get(tagKey(name));
            if (made) added.push(made);
            else created.push(name);
          }
          await applyTagPlan(tx, workspaceId, c.page_id, { added, created, removed: [] });
          if (created.length) {
            const keys = new Set(created.map(tagKey));
            for (const tag of await ownTags(tx, c.page_id)) if (keys.has(tagKey(tag.name))) madeTags.set(tagKey(tag.name), tag);
          }
        } catch (e) { throw new Error(`Item ${c.index} (${c.page_id}): ${e instanceof Error ? e.message : String(e)}`); }
      }
      for (const c of approved.items) {
        try {
          await applyTagPlan(tx, workspaceId, c.page_id, { added: [], created: [], removed: c.tagPlan.removed });
          // One step per item, so pages moved together keep the order of the request.
          const position = c.parent_id === c.before.parent_id ? c.before.sort_order : timestamp + c.index;
          await writePageMetadata(tx, c.page_id, c.title, c.parent_id, position, c.title !== c.before.title || c.parent_id !== c.before.parent_id);
          positions.set(c.page_id, position);
          if (recordActivity) await new AgentActivityRepo(this.db).record({ workspaceId, client, action: 'batch_update_pages', pageId: c.page_id, batchId: id, createdAt: timestamp }, tx);
        } catch (e) { throw new Error(`Item ${c.index} (${c.page_id}): ${e instanceof Error ? e.message : String(e)}`); }
      }
      const finalTags = await tagsOf(tx, approved.items.map((c) => c.page_id));
      for (const c of approved.items) {
          const tags = finalTags.get(c.page_id) ?? [];
          const position = positions.get(c.page_id)!;
          const created = new Set(c.tagPlan.created.map(tagKey));
          records.push({ page_id: c.page_id, before: c.before, after: { title: c.title, parent_id: c.parent_id, sort_order: position, tags }, created_tag_ids: tags.filter((t) => created.has(tagKey(t.name))).map((t) => t.id) });
      }
      await tx.run('INSERT INTO page_batches(id, workspace_id, client, created_at, changes_json) VALUES (?,?,?,?,?)', [id, workspaceId, client, timestamp, JSON.stringify(records)]);
      await tx.run('DELETE FROM page_batches WHERE id NOT IN (SELECT id FROM page_batches ORDER BY created_at DESC, rowid DESC LIMIT 50)');
      return { batch_id: id, changed_pages: records.length };
    });
  }

  async undo(workspaceId: string, id: string): Promise<UndoResult> {
    return this.db.transaction(async (tx) => {
      const batch = await tx.get<PageBatch>('SELECT * FROM page_batches WHERE id = ? AND workspace_id = ?', [id, workspaceId]);
      if (!batch) throw new Error('Batch is no longer available.');
      if (batch.undone_at !== null) throw new Error('This batch was already undone.');
      const changes = JSON.parse(batch.changes_json) as BatchChange[];
      const pages = new Map((await tx.all<Page>('SELECT * FROM pages WHERE workspace_id = ?', [workspaceId])).map((p) => [p.id, p]));
      const skipped: UndoSkip[] = [];
      const skip = (c: BatchChange, field: UndoSkip['field'], reason: UndoSkip['reason']) => skipped.push({ page_id: c.page_id, field, reason });
      const parents = new Map<string, string | null>();
      for (const c of changes) {
        const p = pages.get(c.page_id);
        if (!p || p.deleted_at || c.before.parent_id === c.after.parent_id) continue;
        if (p.parent_id !== c.after.parent_id) { skip(c, 'parent_id', 'changed'); continue; }
        const target = c.before.parent_id === null ? null : pages.get(c.before.parent_id);
        if (c.before.parent_id !== null && (!target || target.deleted_at || target.archived_at)) { skip(c, 'parent_id', 'unavailable'); continue; }
        parents.set(p.id, c.before.parent_id);
      }
      // Remove every candidate participating in a cycle, then check again with those moves skipped.
      let retry = true;
      while (retry) {
        retry = false;
        for (const id of parents.keys()) {
          const path: string[] = [];
          let cursor: string | null = id;
          while (cursor !== null && !path.includes(cursor)) {
            path.push(cursor);
            cursor = parents.has(cursor) ? parents.get(cursor)! : pages.get(cursor)?.parent_id ?? null;
          }
          if (cursor !== null) {
            for (const node of path.slice(path.indexOf(cursor))) {
              if (parents.delete(node)) { skip(changes.find((c) => c.page_id === node)!, 'parent_id', 'cycle'); retry = true; }
            }
          }
        }
      }
      const currentTags = await tagsOf(tx, changes.map((c) => c.page_id));
      let restored = 0;
      const cleanupTags = new Set<string>();
      for (const c of changes) {
        const p = pages.get(c.page_id);
        if (!p || p.deleted_at) { skip(c, 'page', 'unavailable'); continue; }
        let title = p.title;
        let position = p.sort_order;
        let changed = false;
        if (c.before.title !== c.after.title) {
          if (p.title === c.after.title) { title = c.before.title; changed = true; }
          else skip(c, 'title', 'changed');
        }
        const parent = parents.has(p.id) ? parents.get(p.id)! : p.parent_id;
        if (parents.has(p.id)) changed = true;
        if (c.before.sort_order !== c.after.sort_order) {
          if (p.sort_order === c.after.sort_order && parent === c.before.parent_id) { position = c.before.sort_order; changed = true; }
          else skip(c, 'sort_order', p.sort_order !== c.after.sort_order ? 'changed' : 'parentSkipped');
        }
        if (tagIds(c.before.tags) !== tagIds(c.after.tags)) {
          if (tagValues(currentTags.get(p.id) ?? []) !== tagValues(c.after.tags)) skip(c, 'tags', 'changed');
          else {
            let conflict = false;
            for (const tag of c.before.tags) {
              const existing = await tx.all<Tag>('SELECT * FROM tags WHERE id = ? OR (workspace_id = ? AND name = ?)', [tag.id, workspaceId, tag.name]);
              if (existing.some((t) => t.id !== tag.id || t.workspace_id !== workspaceId)) conflict = true;
            }
            if (conflict) skip(c, 'tags', 'tagConflict');
            else {
              for (const tag of c.before.tags) await tx.run('INSERT OR IGNORE INTO tags(id, workspace_id, name, color) VALUES (?,?,?,?)', [tag.id, workspaceId, tag.name, tag.color]);
              await tx.run('DELETE FROM page_tags WHERE page_id = ?', [p.id]);
              for (const tag of c.before.tags) await tx.run('INSERT INTO page_tags(page_id, tag_id) VALUES (?,?)', [p.id, tag.id]);
              for (const id of c.created_tag_ids) cleanupTags.add(id);
              changed = true;
            }
          }
        }
        if (changed) { await writePageMetadata(tx, p.id, title, parent, position, title !== p.title || parent !== p.parent_id); restored++; }
      }
      // Clean up only tags created by this batch and actually removed by this undo.
      for (const id of cleanupTags) await tx.run('DELETE FROM tags WHERE id = ? AND id NOT IN (SELECT tag_id FROM page_tags)', [id]);
      await tx.run('UPDATE page_batches SET undone_at = ? WHERE id = ?', [now(), id]);
      return { restored_pages: restored, skipped };
    });
  }
}
