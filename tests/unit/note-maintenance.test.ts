// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Repos } from '../../src/core/store';
import { docFromParagraphs, PAGE_LINK_PREFIX, type DocNode } from '../../src/core/doc';
import {
  addTagToPages,
  analyzeMaintenance,
  buildMaintenanceReport,
  capPair,
  shapeLinkCheck,
  type MaintenancePageInput,
} from '../../src/core/note-maintenance';
import { handleMcp, toolList, type McpContext } from '../../src/mcp/server';
import { memoryStore } from '../helpers';

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 5, 1);
const LONG = 'A paragraph of ordinary note text that is long enough to be compared.';

function input(id: string, over: Partial<MaintenancePageInput> = {}): MaintenancePageInput {
  return {
    id,
    parent_id: null,
    kind: 'page',
    title: id,
    content_text: '',
    created_at: NOW - 400 * DAY,
    updated_at: NOW,
    deleted_at: null,
    is_template: 0,
    web_origin: null,
    archived_at: null,
    has_tags: false,
    is_daily: false,
    ...over,
  };
}
const ids = (list: { id: string }[]) => list.map((n) => n.id);
const opts = { now: NOW, staleDays: 180 };

function linkTo(targetId: string): DocNode {
  return {
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text: 'See', marks: [{ type: 'link', attrs: { href: PAGE_LINK_PREFIX + targetId } }] }] }],
  };
}

describe('analyzeMaintenance (pure)', () => {
  it('returns empty lists for an empty workspace', () => {
    const a = analyzeMaintenance([], [], opts);
    expect(a.unlinked).toEqual([]);
    expect(a.untagged).toEqual([]);
    expect(a.stale).toEqual([]);
    expect(a.duplicates).toEqual([]);
    expect(Object.values(a.excluded).every((n) => n === 0)).toBe(true);
  });

  it('marks a note stale only when it is older than the chosen number of days', () => {
    const pages = [
      input('old', { updated_at: NOW - 181 * DAY }),
      input('edge', { updated_at: NOW - 180 * DAY }),
      input('fresh', { updated_at: NOW - 10 * DAY }),
    ];
    expect(ids(analyzeMaintenance(pages, [], opts).stale)).toEqual(['old']);
    expect(ids(analyzeMaintenance(pages, [], { now: NOW, staleDays: 5 }).stale)).toEqual(['old', 'edge', 'fresh']);
    expect(ids(analyzeMaintenance(pages, [], { now: NOW, staleDays: 365 }).stale)).toEqual([]);
  });

  it('leaves templates, daily notes, archived pages, databases, web clips and containers out of the care lists', () => {
    const old = NOW - 400 * DAY;
    const pages = [
      input('note', { updated_at: old }),
      input('template', { is_template: 1, updated_at: old }),
      input('daily', { is_daily: true, updated_at: old }),
      input('archived', { archived_at: NOW - DAY, updated_at: old }),
      input('db', { kind: 'database', updated_at: old }),
      input('clip', { web_origin: 'https://example.com', updated_at: old }),
      input('root', { updated_at: old, content_text: LONG }),
      input('child', { parent_id: 'root', updated_at: old, has_tags: true, content_text: LONG }),
      input('empty-folder', { parent_id: 'child', updated_at: old }),
      input('leaf', { parent_id: 'empty-folder', updated_at: old, has_tags: true }),
    ];
    const a = analyzeMaintenance(pages, [], opts);
    // "root" is top level with a sub-page and "empty-folder" has a sub-page and no text: both are containers.
    expect(ids(a.untagged)).toEqual(['note']);
    expect(ids(a.stale).sort()).toEqual(['child', 'leaf', 'note']);
    expect(ids(a.unlinked).sort()).toEqual(['child', 'leaf', 'note']);
    expect(a.excluded).toEqual({ templates: 1, dailyNotes: 1, webClips: 1, containers: 2, databases: 1, archived: 1 });
  });

  it('treats pages with links to or from another live page as connected, and ignores self links and dead ends', () => {
    const pages = [input('a'), input('b'), input('c'), input('self'), input('toTrashed'), input('lonely')];
    const links: [string, string][] = [
      ['a', 'b'],
      ['c', 'c'],
      ['self', 'self'],
      ['toTrashed', 'gone'],
      ['other-workspace', 'lonely'],
    ];
    const a = analyzeMaintenance(pages, links, opts);
    expect(ids(a.unlinked).sort()).toEqual(['c', 'lonely', 'self', 'toTrashed']);
  });

  it('groups duplicates ignoring Turkish case differences, templates, daily notes and short text', () => {
    const pages = [
      input('i1', { title: 'Işık', content_text: 'IŞIK yansıması üzerine uzun bir not metni burada duruyor' }),
      input('i2', { title: 'ışık', content_text: 'ışık yansıması üzerine uzun bir not metni burada duruyor', created_at: 1 }),
      input('i3', { title: 'İş', content_text: 'İŞ listesi ve haftalık plan notları burada yazılı' }),
      input('i4', { title: 'iş', content_text: 'iş listesi ve haftalık plan notları burada yazılı' }),
      input('t1', { is_template: 1, content_text: LONG }),
      input('t2', { is_template: 1, content_text: LONG }),
      input('d1', { is_daily: true, content_text: LONG }),
      input('d2', { is_daily: true, content_text: LONG }),
      input('s1', { content_text: 'short' }),
      input('s2', { content_text: 'short' }),
    ];
    const groups = analyzeMaintenance(pages, [], opts).duplicates;
    expect(groups.map((g) => g.pages.map((p) => p.id))).toEqual([['i2', 'i1'], ['i3', 'i4']]);
    expect(groups.every((g) => g.sameTitle)).toBe(true);
  });

  it('survives hundreds of pages without a stack problem', () => {
    const pages = Array.from({ length: 800 }, (_, i) => input('p' + i, { content_text: 'unique text number ' + i + ' padding padding' }));
    const links = pages.slice(1).map((p, i) => [pages[i].id, p.id] as [string, string]);
    const a = analyzeMaintenance(pages, links, opts);
    expect(a.unlinked).toEqual([]);
    expect(a.duplicates).toEqual([]);
  });
});

describe('shapeLinkCheck / capPair', () => {
  it('keeps both lists represented when capping', () => {
    const a = Array.from({ length: 10 }, (_, i) => i);
    const b = Array.from({ length: 3 }, (_, i) => 'b' + i);
    expect(capPair(a, b, 6)).toEqual([[0, 1, 2], ['b0', 'b1', 'b2']]);
    expect(capPair(a, b, 20)).toEqual([a, b]);
  });

  it('shapes the report with cleaned titles and truncation', () => {
    const shaped = shapeLinkCheck(
      {
        brokenLinks: [{ source_id: 's', source_title: 'X', target_id: 't', target_title: null, reason: 'missing' }],
        orphans: [{ id: 'o', title: 'Y', parent_id: 'p', parent_title: 'Z', reason: 'trashed' }],
      },
      (t) => t.toLowerCase(),
      1,
    );
    expect(shaped).toEqual({
      broken_links: [],
      orphans: [{ id: 'o', title: 'y', parent_id: 'p', parent_title: 'z', reason: 'trashed' }],
      total_broken_links: 1,
      total_orphans: 1,
      total: 2,
      truncated: true,
    });
  });
});

describe('buildMaintenanceReport (database)', () => {
  let repos: Repos;
  let ws: string;
  const make = (title: string, extra: Partial<Parameters<Repos['pages']['create']>[0]> = {}) =>
    repos.pages.create({ workspaceId: ws, title, ...extra });
  const age = (id: string, days: number) => repos.db.run('UPDATE pages SET updated_at = ? WHERE id = ?', [Date.now() - days * DAY, id]);

  beforeEach(async () => {
    repos = await memoryStore();
    ws = (await repos.workspaces.create('Main')).id;
  });
  afterEach(async () => {
    await repos.db.driver.close?.();
  });

  it('reports an empty workspace as healthy', async () => {
    const r = await buildMaintenanceReport(repos, ws);
    expect(r.counts).toEqual({ brokenLinks: 0, orphans: 0, duplicateGroups: 0, duplicatePages: 0, untagged: 0, stale: 0, total: 0 });
    expect(r.staleDays).toBe(180);
  });

  it('finds broken links (missing and trashed targets), ignores self links and links to live pages', async () => {
    const live = await make('Live');
    const trashed = await make('Trashed target');
    const source = await make('Source');
    const self = await make('Self');
    const doc = docFromParagraphs(['a', 'b', 'c']);
    doc.content![0].content = [{ type: 'text', text: 'x', marks: [{ type: 'link', attrs: { href: PAGE_LINK_PREFIX + live.id } }] }];
    doc.content![1].content = [{ type: 'text', text: 'y', marks: [{ type: 'link', attrs: { href: PAGE_LINK_PREFIX + trashed.id } }] }];
    await repos.pages.saveContent(source.id, doc);
    await repos.pages.saveContent(self.id, linkTo(self.id));
    await repos.pages.trash(trashed.id);

    const r = await buildMaintenanceReport(repos, ws);
    expect(r.brokenLinks.map((b) => [b.source_id, b.target_id, b.reason])).toEqual([[source.id, trashed.id, 'trashed']]);
    // "Self" links only to itself, so it is not connected; "Source" and "Live" are.
    expect(r.orphans.filter((o) => o.reason === 'unlinked').map((o) => o.id)).toEqual([self.id]);
  });

  it('excludes trashed pages from every list, and counts a page whose only partner is trashed as unlinked', async () => {
    const a = await make('Alpha note');
    const b = await make('Beta note');
    await repos.pages.saveContent(a.id, linkTo(b.id));
    await repos.pages.trash(b.id);
    await age(b.id, 400);
    const r = await buildMaintenanceReport(repos, ws);
    expect(r.untagged.map((n) => n.id)).toEqual([a.id]);
    expect(r.stale).toEqual([]);
    expect(r.orphans.map((o) => o.id)).toEqual([a.id]);
    expect(r.brokenLinks).toHaveLength(1);
  });

  it('finds untagged, stale and duplicate notes with the right exclusions', async () => {
    const tagged = await make('Tagged');
    await repos.pages.addTag(tagged.id, 'İş');
    const oldNote = await make('Old note');
    await age(oldNote.id, 200);
    const template = await make('Template', { isTemplate: true });
    await age(template.id, 500);
    const clip = await make('Clip', { webOrigin: 'https://example.com' });
    await age(clip.id, 500);
    const day = await make('2026-01-01');
    await repos.db.run('INSERT INTO daily_notes(workspace_id, day, page_id) VALUES (?,?,?)', [ws, '2026-01-01', day.id]);
    await age(day.id, 500);
    const copyA = await make('Copy', { content: docFromParagraphs([LONG]) });
    const copyB = await make('Copy', { content: docFromParagraphs([LONG]) });

    const r = await buildMaintenanceReport(repos, ws);
    expect(r.untagged.map((n) => n.id).sort()).toEqual([copyA.id, copyB.id, oldNote.id].sort());
    expect(r.stale.map((n) => n.id)).toEqual([oldNote.id]);
    expect(r.duplicates).toHaveLength(1);
    expect(r.duplicates[0].pages.map((p) => p.id).sort()).toEqual([copyA.id, copyB.id].sort());
    expect(r.counts.untagged).toBe(3);
    expect(r.excluded).toMatchObject({ templates: 1, webClips: 1, dailyNotes: 1 });

    const wider = await buildMaintenanceReport(repos, ws, { staleDays: 30 });
    expect(wider.stale.map((n) => n.id)).toContain(oldNote.id);
    const narrower = await buildMaintenanceReport(repos, ws, { staleDays: 365 });
    expect(narrower.stale).toEqual([]);
  });

  it('leaves private text and titles out in public-only mode', async () => {
    const one = await make('Plan <private>secret one</private>', { content: docFromParagraphs(['Shared body <private>alpha secret</private> ' + LONG]) });
    const two = await make('Plan', { content: docFromParagraphs(['Shared body <private>another hidden bit</private> ' + LONG]) });
    const target = await make('Target');
    const source = await make('Source');
    const doc = docFromParagraphs(['<private>', '', '</private>']);
    doc.content![1].content = [{ type: 'pageMention', attrs: { id: target.id, label: 'hidden link' } }];
    await repos.pages.saveContent(source.id, doc);
    await repos.pages.trash(target.id);

    const open = await buildMaintenanceReport(repos, ws);
    expect(open.duplicates).toHaveLength(0);
    expect(open.brokenLinks).toHaveLength(1);

    const pub = await buildMaintenanceReport(repos, ws, { publicOnly: true });
    expect(pub.duplicates).toHaveLength(1);
    expect(pub.duplicates[0].sameTitle).toBe(true);
    expect(pub.duplicates[0].pages.map((p) => p.id).sort()).toEqual([one.id, two.id].sort());
    expect(pub.brokenLinks).toEqual([]);
    expect(JSON.stringify(pub)).not.toMatch(/secret|hidden/);
  });

  it('stays workspace-scoped', async () => {
    const other = await repos.workspaces.create('Other');
    await repos.pages.create({ workspaceId: other.id, title: 'Elsewhere' });
    const r = await buildMaintenanceReport(repos, ws);
    expect(r.counts.untagged).toBe(0);
  });
});

describe('addTagToPages', () => {
  let repos: Repos;
  let ws: string;
  beforeEach(async () => {
    repos = await memoryStore();
    ws = (await repos.workspaces.create('Main')).id;
  });
  afterEach(async () => {
    await repos.db.driver.close?.();
  });

  it('tags and restores 100 pages with a few statements per page', async () => {
    const pages: string[] = [];
    for (let i = 0; i < 100; i++) pages.push((await repos.pages.create({ workspaceId: ws, title: `Note ${i}` })).id);
    const driver = repos.db.driver;
    const exec = driver.exec.bind(driver);
    let statements = 0;
    driver.exec = (sql, params) => {
      statements++;
      return exec(sql, params);
    };
    // Every statement is a round trip to the Rust core on the desktop; 21 per page took 12 seconds.
    const done = await addTagToPages(repos, ws, pages, 'bulk');
    expect(done.changedPages).toBe(100);
    expect(statements).toBeLessThan(400);
    statements = 0;
    expect(await repos.pageBatches.undo(ws, done.batchId!)).toEqual({ restored_pages: 100, skipped: [] });
    expect(statements).toBeLessThan(400);
    expect(await repos.pages.listTags(ws)).toEqual([]);
  });

  it('tags pages as one batch that can be undone, reuses a tag with Turkish case rules and records no agent activity', async () => {
    const a = await repos.pages.create({ workspaceId: ws, title: 'A' });
    const b = await repos.pages.create({ workspaceId: ws, title: 'B' });
    const c = await repos.pages.create({ workspaceId: ws, title: 'C' });
    const existing = await repos.pages.addTag(c.id, 'IŞIK', 'amber');

    const done = await addTagToPages(repos, ws, [a.id, b.id, c.id], 'ışık');
    expect(done.changedPages).toBe(2);
    expect((await repos.pages.pageTags(a.id)).map((t) => t.id)).toEqual([existing.id]);
    expect((await repos.pages.listTags(ws)).map((t) => t.name)).toEqual(['IŞIK']);
    expect(await repos.activity.list(ws)).toEqual([]);

    const undo = await repos.pageBatches.undo(ws, done.batchId!);
    expect(undo.restored_pages).toBe(2);
    expect(await repos.pages.pageTags(a.id)).toEqual([]);
    expect((await repos.pages.pageTags(c.id)).map((t) => t.id)).toEqual([existing.id]);
  });

  it('creates a new tag, does nothing when everything is tagged, and rejects bad input without changes', async () => {
    const a = await repos.pages.create({ workspaceId: ws, title: 'A' });
    const first = await addTagToPages(repos, ws, [a.id], '#Fresh');
    expect(first.changedPages).toBe(1);
    expect(await addTagToPages(repos, ws, [a.id], 'fresh')).toEqual({ batchId: null, changedPages: 0 });
    expect(await addTagToPages(repos, ws, [], 'x')).toEqual({ batchId: null, changedPages: 0 });
    await expect(addTagToPages(repos, ws, [a.id], '   ')).rejects.toThrow();
    await expect(addTagToPages(repos, ws, [a.id], '<private>x</private>')).rejects.toThrow();
    const ghost = await repos.pages.create({ workspaceId: ws, title: 'Ghost' });
    await repos.pages.trash(ghost.id);
    await expect(addTagToPages(repos, ws, [ghost.id], 'x')).rejects.toThrow();
    await expect(addTagToPages(repos, ws, Array.from({ length: 101 }, (_, i) => 'p' + i), 'x')).rejects.toThrow(/at most 100/);
  });
});

describe('MCP get_maintenance_report', () => {
  let repos: Repos;
  let ctx: McpContext;
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const res = await handleMcp({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, ctx);
    const r = res!.result as { content: { text: string }[]; isError?: boolean };
    return { isError: !!r.isError, text: r.content[0].text, json: () => JSON.parse(r.content[0].text) };
  };
  beforeEach(async () => {
    repos = await memoryStore();
    ctx = {
      repos,
      workspaceId: (await repos.workspaces.create('MCP')).id,
      client: 'Test',
      approve: async () => false,
      notify: () => {},
    };
  });
  afterEach(async () => {
    await repos.db.driver.close?.();
  });

  it('is a read-only tool that stays available when every write permission is off', () => {
    const tool = toolList({ create: false, modify: false, trash: false }).find((t) => t.name === 'get_maintenance_report');
    expect(tool?.annotations?.readOnlyHint).toBe(true);
    expect(tool?.description).not.toMatch(/^\[Disabled/);
  });

  it('returns counts and limited lists, hides private titles and marks web pages', async () => {
    const hidden = 'zzhidden';
    await repos.pages.create({ workspaceId: ctx.workspaceId, title: `Untagged <private>${hidden}</private>` });
    for (let i = 0; i < 4; i++) await repos.pages.create({ workspaceId: ctx.workspaceId, title: 'Note ' + i });
    const a = await repos.pages.create({ workspaceId: ctx.workspaceId, title: 'Web copy', webOrigin: 'https://example.com', content: docFromParagraphs([LONG]) });
    const b = await repos.pages.create({ workspaceId: ctx.workspaceId, title: 'Web copy', webOrigin: 'https://example.com', content: docFromParagraphs([LONG]) });

    const full = (await call('get_maintenance_report', { limit: 2 })).json();
    expect(full.counts).toMatchObject({ duplicate_groups: 1, duplicate_pages: 2, untagged: 5 });
    expect(full.untagged).toHaveLength(2);
    expect(full.truncated).toBe(true);
    expect(full.duplicates[0]).toMatchObject({ ids: expect.arrayContaining([a.id, b.id]), origin: 'web' });
    expect(full.notice).toMatch(/web pages/);
    expect(JSON.stringify(full)).not.toContain(hidden);
    expect(full.stale_days).toBe(180);

    const wide = (await call('get_maintenance_report', { stale_days: 7, limit: 50 })).json();
    expect(wide.stale_days).toBe(7);
    expect(wide.truncated).toBe(false);
  });

  it('adds no notice when no web page is involved, and is clean for an empty workspace', async () => {
    const empty = (await call('get_maintenance_report')).json();
    expect(empty).toMatchObject({ counts: { broken_links: 0, orphans: 0, duplicate_groups: 0, untagged: 0, stale: 0 }, truncated: false });
    expect(empty.notice).toBeUndefined();
  });
});
