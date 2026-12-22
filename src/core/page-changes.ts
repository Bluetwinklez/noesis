import type { Executor } from './db/driver';
import type { Page, Tag } from './types';
import { now, uid } from '../lib/util';
import { indexRemove, indexUpsert } from './repos/search-index';
import { pageSearchTitle } from './aliases';

export function changeString(v: unknown, name: string, max = 100): string {
  if (typeof v !== 'string' || !v.trim()) throw new Error(`"${name}" must be a non-empty string.`);
  if (v.length > max) throw new Error(`"${name}" is longer than ${max} characters.`);
  return v;
}
export const pageTitle = (v: unknown) => changeString(v, 'title', 300).trim();
export const pageParent = (v: unknown) => v === null || v === undefined ? null : changeString(v, 'parent_id');

export const MAX_TAGS_PER_CHANGE = 50;
export const MAX_TAG_NAME = 60;
export const privateTag = (name: string) => /<\/?private>/i.test(name);
// Turkish casing first (İ -> i, I -> ı), then dotless ı counts as i, so API/api and IŞIK/ışık each match.
export const tagKey = (name: string) => name.normalize('NFC').toLocaleLowerCase('tr-TR').replace(/ı/g, 'i');
export const publicTagNames = (tags: Tag[]) => tags.filter((tag) => !privateTag(tag.name)).map((tag) => tag.name);

export function tagName(value: unknown, field: string): string {
  const name = changeString(value, field, MAX_TAG_NAME).trim().replace(/^#/, '').trim().normalize('NFC');
  if (!name || privateTag(name) || /[\u0000-\u001f\u007f]/.test(name)) {
    throw new Error(`"${field}" must be a tag name without private markers or control characters.`);
  }
  return name;
}

export function tagNames(value: unknown, field: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_TAGS_PER_CHANGE) {
    throw new Error(`"${field}" must be an array of at most ${MAX_TAGS_PER_CHANGE} tag names.`);
  }
  return [...new Map(value.map((v) => {
    const name = tagName(v, field);
    return [tagKey(name), name];
  })).values()];
}

export function tagEdits(addValue: unknown, removeValue: unknown, addField = 'add', removeField = 'remove') {
  const add = tagNames(addValue, addField);
  const remove = tagNames(removeValue, removeField);
  const removeKeys = new Set(remove.map(tagKey));
  if (add.some((name) => removeKeys.has(tagKey(name)))) throw new Error(`A tag cannot be in both "${addField}" and "${removeField}".`);
  return { add, remove };
}

export async function pageTagPlan(ex: Executor, workspaceId: string, pageId: string, add: string[], remove: string[]) {
  const tags = await ex.all<Tag>('SELECT * FROM tags WHERE workspace_id = ? ORDER BY name, id', [workspaceId]);
  const own = await ex.all<Tag>('SELECT t.* FROM page_tags pt JOIN tags t ON t.id = pt.tag_id WHERE pt.page_id = ? AND t.workspace_id = ? ORDER BY t.name, t.id', [pageId, workspaceId]);
  return planTags(tags, own, add, remove);
}

/** The same plan from tags that are already loaded: every tag of the workspace, and the page's own. */
export function planTags(tags: Tag[], own: Tag[], add: string[], remove: string[]) {
  const ownIds = new Set(own.map((t) => t.id));
  const added: Tag[] = [];
  const created: string[] = [];
  for (const name of add) {
    const matches = tags.filter((t) => !privateTag(t.name) && tagKey(t.name) === tagKey(name));
    if (matches.some((t) => ownIds.has(t.id))) continue;
    if (matches.length) added.push(matches[0]);
    else created.push(name);
  }
  const keys = new Set(remove.map(tagKey));
  const removed = own.filter((t) => !privateTag(t.name) && keys.has(tagKey(t.name)));
  return { added, removed, created };
}

export async function applyTagPlan(ex: Executor, workspaceId: string, pageId: string, plan: Awaited<ReturnType<typeof pageTagPlan>>) {
  for (const tag of plan.removed) await ex.run('DELETE FROM page_tags WHERE page_id = ? AND tag_id = ?', [pageId, tag.id]);
  for (const tag of plan.added) await ex.run('INSERT OR IGNORE INTO page_tags(page_id, tag_id) VALUES (?,?)', [pageId, tag.id]);
  for (const name of plan.created) {
    // A previous item in the same transaction may already have created this tag.
    const fresh = await pageTagPlan(ex, workspaceId, pageId, [name], []);
    if (!fresh.added.length && !fresh.created.length) continue;
    const id = fresh.added[0]?.id ?? uid();
    if (fresh.created.length) await ex.run('INSERT INTO tags(id, workspace_id, name, color) VALUES (?,?,?,?)', [id, workspaceId, name, 'gray']);
    await ex.run('INSERT OR IGNORE INTO page_tags(page_id, tag_id) VALUES (?,?)', [pageId, id]);
  }
  for (const tag of plan.removed) await ex.run('DELETE FROM tags WHERE id = ? AND id NOT IN (SELECT tag_id FROM page_tags)', [tag.id]);
}

export interface PageMove { page_id: string; parent_id: string | null }

/** Validate the final graph, allowing moves which only become valid together. */
export async function validatePageMoves(ex: Executor, workspaceId: string, moves: PageMove[]) {
  if (!moves.length) return;
  const pages = await ex.all<Pick<Page, 'id' | 'parent_id' | 'deleted_at' | 'archived_at'>>('SELECT id, parent_id, deleted_at, archived_at FROM pages WHERE workspace_id = ?', [workspaceId]);
  const tree = new Map(pages.map((p) => [p.id, p]));
  const parents = new Map(pages.map((p) => [p.id, p.parent_id]));
  for (const move of moves) {
    const page = tree.get(move.page_id);
    if (!page || page.deleted_at) throw new Error(`No page with id ${move.page_id}.`);
    if (move.parent_id !== null) {
      const parent = tree.get(move.parent_id);
      if (!parent || parent.deleted_at) throw new Error(`Page ${move.page_id}: parent is missing, trashed or in another workspace.`);
      if (parent.archived_at) throw new Error(`Page ${move.page_id}: cannot move a page under an archived page.`);
    }
    parents.set(move.page_id, move.parent_id);
  }
  for (const move of moves) {
    const seen = new Set<string>();
    let id: string | null = move.page_id;
    while (id !== null) {
      if (seen.has(id)) throw new Error(`Page ${move.page_id}: a page cannot be moved inside its own sub-page (cycle).`);
      seen.add(id);
      id = parents.get(id) ?? null;
    }
  }
}

export async function reindexChangedPage(ex: Executor, id: string) {
  const p = await ex.get<Page>('SELECT * FROM pages WHERE id = ?', [id]);
  if (!p) return;
  if (p.deleted_at || p.archived_at) await indexRemove(ex, 'page', id);
  else await indexUpsert(ex, 'page', id, p.workspace_id, p.parent_id, pageSearchTitle(p.title, p.aliases), p.content_text);
}

/** `reindex: false` only when title and parent stay the same: the search entry holds nothing else that changes here. */
export async function writePageMetadata(ex: Executor, id: string, title: string, parent: string | null, position: number, reindex = true) {
  await ex.run('UPDATE pages SET title = ?, parent_id = ?, sort_order = ?, updated_at = ? WHERE id = ?', [title, parent, position, now(), id]);
  if (reindex) await reindexChangedPage(ex, id);
}

