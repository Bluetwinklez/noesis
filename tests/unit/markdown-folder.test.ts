// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import JSZip from 'jszip';
import {
  contentHash,
  emptyManifest,
  frontMatter,
  layoutPaths,
  markdownTable,
  mirrorFile,
  planRun,
  safeSegment,
  MAX_DEPTH,
  type MirrorManifest,
  type MirrorPage,
} from '../../src/core/markdown-folder';
import { exportWorkspace } from '../../src/export/exporter';
import { htmlToDoc } from '../../src/editor/serialize';
import { markdownToHtml, privateMarkdownToHtml } from '../../src/editor/markdown';
import { PAGE_LINK_PREFIX } from '../../src/core/doc';
import { useApp } from '../../src/app/state';
import { MARKDOWN_FOLDER_KEY, chooseMarkdownFolder, stopMarkdownFolder, updateMarkdownFolder, useMarkdownFolder } from '../../src/app/markdown-folder';
import { markdownFolder, previewMarkdownFiles } from '../../src/lib/platform';
import { memoryBlobs, memoryStore } from '../helpers';

const page = (id: string, title: string, parent_id: string | null = null, stamp = '1', links?: string[]): MirrorPage => ({ id, title, parent_id, stamp, links });

/** Applies a plan like the app does (all writes succeed), returning the next manifest. */
function apply(pages: MirrorPage[], m: MirrorManifest, files: Map<string, string>) {
  const plan = planRun(pages, m);
  const next: MirrorManifest = { ...m, files: { ...m.files }, orphans: [] };
  for (const j of plan.render) {
    files.set(j.path, j.id);
    next.files[j.id] = { path: j.path, version: j.version, hash: contentHash(j.id) };
  }
  for (const p of plan.remove) files.delete(p);
  const ids = new Set(pages.map((p) => p.id));
  for (const id of Object.keys(next.files)) if (!ids.has(id)) delete next.files[id];
  return { plan, next };
}

describe('Windows-safe names', () => {
  it('replaces forbidden characters, trims dots and spaces and caps the length', () => {
    expect(safeSegment('a/b: c?*|"<>\\')).toBe('a b c');
    expect(safeSegment('Tab\tand\nnewline\u0001x\u007f')).toBe('Tab and newline x');
    expect(safeSegment('  ...hidden.  ')).toBe('hidden');
    expect(safeSegment('ends with dots...')).toBe('ends with dots');
    expect(safeSegment('   ')).toBe('Untitled');
    expect(safeSegment('...')).toBe('Untitled');
    expect(safeSegment('x'.repeat(300))).toHaveLength(100);
    expect(safeSegment('ş'.repeat(300))).toBe('ş'.repeat(100));
    expect(safeSegment('\uD83D')).toBe('Untitled');
    expect(safeSegment('Kahve ☕ ve çay')).toBe('Kahve ☕ ve çay');
  });

  it('avoids reserved device names, also with an extension', () => {
    for (const n of ['CON', 'prn', 'Aux', 'NUL', 'COM1', 'com9', 'LPT1', 'lpt9', 'con.txt', 'nul.tar.gz']) expect(safeSegment(n)).toBe(`_${n}`);
    for (const n of ['CONSOLE', 'COM10', 'Contact', 'LPT', 'aux-notes']) expect(safeSegment(n)).toBe(n);
  });
});

describe('layout', () => {
  it('puts sub-pages in a folder named like the page and numbers duplicate siblings', () => {
    const paths = layoutPaths([
      page('a', 'Project'),
      page('b', 'Notes', 'a'),
      page('c', 'notes', 'a'),
      page('d', 'Notes', 'a'),
      page('e', 'Deep', 'b'),
      page('f', 'Notes'),
      page('g', 'Project'),
      page('h', 'Orphan', 'missing-parent'),
    ]);
    expect(Object.fromEntries(paths)).toEqual({
      a: 'Project.md',
      b: 'Project/Notes.md',
      c: 'Project/notes (2).md',
      d: 'Project/Notes (3).md',
      e: 'Project/Notes/Deep.md',
      f: 'Notes.md',
      g: 'Project (2).md',
      h: 'Orphan.md',
    });
  });

  it('keeps a page called "X.md" from colliding with the folder of page "X"', () => {
    const paths = layoutPaths([page('a', 'X'), page('b', 'X.md'), page('c', 'Child', 'b'), page('d', 'Kid', 'a')]);
    expect(paths.get('a')).toBe('X.md');
    expect(paths.get('b')).toBe('X.md (2).md');
    expect(paths.get('c')).toBe('X.md (2)/Child.md');
    expect(paths.get('d')).toBe('X/Kid.md');
    const all = [...paths.values()].map((p) => p.toLowerCase());
    expect(new Set(all).size).toBe(all.length);
  });

  it('stays within the folder depth limit and survives parent cycles', () => {
    const chain = Array.from({ length: 30 }, (_, i) => page(`p${i}`, `L${i}`, i ? `p${i - 1}` : null));
    const paths = layoutPaths(chain);
    for (const p of paths.values()) expect(p.split('/').length).toBeLessThanOrEqual(MAX_DEPTH);
    expect(new Set(paths.values()).size).toBe(30);
    const cyc = layoutPaths([page('x', 'X', 'y'), page('y', 'Y', 'x'), page('s', 'Self', 's')]);
    expect(cyc.size).toBe(3);
    expect(cyc.get('s')).toBe('Self.md');
  });
});

describe('incremental plan', () => {
  it('writes everything once, then skips unchanged pages', () => {
    const files = new Map<string, string>();
    const pages = [page('a', 'A'), page('b', 'B', 'a')];
    const first = apply(pages, emptyManifest('root'), files);
    expect(first.plan.render.map((r) => r.path)).toEqual(['A.md', 'A/B.md']);
    const second = apply(pages, first.next, files);
    expect(second.plan.render).toEqual([]);
    expect(second.plan.unchanged).toEqual(['a', 'b']);
    expect(second.plan.remove).toEqual([]);
    const edited = apply([page('a', 'A', null, '2'), page('b', 'B', 'a')], second.next, files);
    expect(edited.plan.render.map((r) => r.id)).toEqual(['a']);
  });

  it('removes old files after a rename, move, trash or delete', () => {
    const files = new Map<string, string>();
    let m = apply([page('a', 'A'), page('b', 'B', 'a'), page('c', 'C'), page('d', 'D')], emptyManifest('root'), files).next;
    // Rename A → Alpha: its file and its child's file move.
    let r = apply([page('a', 'Alpha', null, '2'), page('b', 'B', 'a'), page('c', 'C'), page('d', 'D')], m, files);
    expect(r.plan.render.map((x) => x.path).sort()).toEqual(['Alpha.md', 'Alpha/B.md']);
    expect(r.plan.remove.sort()).toEqual(['A.md', 'A/B.md']);
    m = r.next;
    // Move C under D; trash/delete D's sibling B.
    r = apply([page('a', 'Alpha', null, '2'), page('c', 'C', 'd'), page('d', 'D')], m, files);
    expect(r.plan.render.map((x) => x.path)).toEqual(['D/C.md']);
    expect(r.plan.remove.sort()).toEqual(['Alpha/B.md', 'C.md']);
    expect([...files.keys()].sort()).toEqual(['Alpha.md', 'D.md', 'D/C.md']);
    expect(Object.keys(r.next.files).sort()).toEqual(['a', 'c', 'd']);
  });

  it('never removes a path that another page now uses, also by case', () => {
    const files = new Map<string, string>();
    const m = apply([page('a', 'A'), page('b', 'B')], emptyManifest('root'), files).next;
    // Swap names: both files are rewritten, none removed.
    const swap = apply([page('a', 'B', null, '2'), page('b', 'A', null, '2')], m, files);
    expect(swap.plan.remove).toEqual([]);
    expect(swap.plan.render).toHaveLength(2);
    // Case-only rename on a case-insensitive disk: overwrite, do not delete.
    const cased = apply([page('a', 'b', null, '3'), page('b', 'A', null, '2')], swap.next, files);
    expect(cased.plan.render.map((x) => x.path)).toEqual(['b.md']);
    expect(cased.plan.remove).toEqual([]);
  });

  it('removes only files listed in the manifest, retrying failed removals', () => {
    const m: MirrorManifest = { root: 'root', files: { a: { path: 'A.md', version: '1', hash: 'h' } }, orphans: ['Old.md'], lastRunAt: 1 };
    const plan = planRun([page('b', 'Mine')], m);
    expect(plan.remove.sort()).toEqual(['A.md', 'Old.md']);
    // Files the user put there (here "Mine.md" is the user's own name for a new page) are only written, never listed for removal.
    expect(planRun([], emptyManifest('root')).remove).toEqual([]);
  });

  it('rewrites pages whose link targets moved', () => {
    const files = new Map<string, string>();
    const m = apply([page('a', 'A', null, '1', ['b']), page('b', 'B')], emptyManifest('root'), files).next;
    const r = apply([page('a', 'A', null, '1', ['b']), page('b', 'Bee', null, '2')], m, files);
    expect(r.plan.render.map((x) => x.id).sort()).toEqual(['a', 'b']);
  });
});

describe('file content', () => {
  it('starts with front matter that names the page', () => {
    const fm = frontMatter({ id: 'p1', title: 'Say "hi": a', updated_at: Date.UTC(2026, 11, 10) }, ['x', 'y z']);
    expect(fm).toBe('---\nnoesis-id: p1\ntitle: "Say \\"hi\\": a"\nupdated: 2026-12-10T00:00:00.000Z\ntags: ["x", "y z"]\n---\n');
    expect(mirrorFile({ id: 'p1', title: '', updated_at: 0 }, '  ')).toBe('---\nnoesis-id: p1\ntitle: "Untitled"\nupdated: 1970-01-01T00:00:00.000Z\n---\n# Untitled\n');
    expect(contentHash('a')).not.toBe(contentHash('b'));
    expect(contentHash('same')).toBe(contentHash('same'));
  });

  it('renders database tables with escaped cells', () => {
    expect(markdownTable([['Name', 'Note'], ['a|b', 'line1\nline2'], ['c']])).toBe('| Name | Note |\n| --- | --- |\n| a\\|b | line1<br>line2 |\n| c |  |');
    expect(markdownTable([])).toBe('');
  });
});

describe('updating the folder (browser preview)', () => {
  beforeEach(() => {
    vi.useRealTimers();
  });
  afterEach(async () => {
    if (useApp.getState().repos) await stopMarkdownFolder();
    useApp.setState({ repos: null, workspaceId: null });
  });

  it('writes the same Markdown as the export, then follows renames, moves and trash', async () => {
    const r = await memoryStore();
    const ws = (await r.workspaces.create('W')).id;
    useApp.setState({ repos: r, workspaceId: ws });
    const parent = await r.pages.create({ workspaceId: ws, title: 'Plans' });
    const child = await r.pages.create({ workspaceId: ws, parentId: parent.id, title: 'Trip' });
    const other = await r.pages.create({ workspaceId: ws, title: 'Other' });
    await r.pages.saveContent(parent.id, htmlToDoc(privateMarkdownToHtml(`Public **text**.\n\nSecret: <private>pin 1234</private>\n\nSee [trip](${PAGE_LINK_PREFIX}${child.id}).`)));
    await r.pages.saveContent(child.id, htmlToDoc(markdownToHtml('- [ ] Pack')));
    const db = await r.databases.createDatabase(ws, 'Books', null);
    const title = (await r.databases.properties(db.id)).find((p) => p.type === 'title')!;
    await r.databases.addRow(db.id, { [title.id]: 'Dune | Herbert' });

    await chooseMarkdownFolder();
    let files = previewMarkdownFiles();
    expect(Object.keys(files).sort()).toEqual(['Books.md', 'Other.md', 'Plans.md', 'Plans/Trip.md']);
    expect(useMarkdownFolder.getState()).toMatchObject({ root: 'memory://Noesis Markdown', files: 4 });
    expect(files['Plans.md'].startsWith(`---\nnoesis-id: ${parent.id}\ntitle: "Plans"\nupdated: `)).toBe(true);
    // Body identical to the workspace Markdown export, <private> handling included.
    const zip = await JSZip.loadAsync((await exportWorkspace(r, ws, memoryBlobs())).bytes);
    const exported = await zip.file('Plans.md')!.async('string');
    expect(files['Plans.md'].endsWith(exported)).toBe(true);
    expect(files['Plans.md']).toContain('(Plans/Trip.md)');
    expect(files['Plans.md']).toContain('pin 1234');
    expect(files['Books.md']).toContain('Dune \\| Herbert');

    // Nothing changed: nothing is written again.
    const write = vi.spyOn(markdownFolder, 'write');
    await updateMarkdownFolder();
    expect(write).not.toHaveBeenCalled();

    // A file of the user's own in the folder is never removed.
    await markdownFolder.write('Mine.md', 'my own notes');
    await r.pages.updateMeta(parent.id, { title: 'Plans 2027' });
    await r.pages.move(other.id, child.id);
    await r.databases.addRow(db.id, { [title.id]: 'Solaris' });
    await updateMarkdownFolder();
    files = previewMarkdownFiles();
    expect(Object.keys(files).sort()).toEqual(['Books.md', 'Mine.md', 'Plans 2027.md', 'Plans 2027/Trip.md', 'Plans 2027/Trip/Other.md']);
    expect(files['Books.md']).toContain('Solaris');
    expect(write.mock.calls.map((c) => c[0]).sort()).toEqual(['Books.md', 'Mine.md', 'Plans 2027.md', 'Plans 2027/Trip.md', 'Plans 2027/Trip/Other.md']);
    write.mockRestore();

    await r.pages.trash(child.id);
    await updateMarkdownFolder();
    expect(Object.keys(previewMarkdownFiles()).sort()).toEqual(['Books.md', 'Mine.md', 'Plans 2027.md']);
    const saved = await r.settings.get<MirrorManifest>(MARKDOWN_FOLDER_KEY, emptyManifest());
    expect(Object.values(saved.files).map((f) => f.path).sort()).toEqual(['Books.md', 'Plans 2027.md']);
    expect(saved.lastRunAt).toBeGreaterThan(0);

    await stopMarkdownFolder();
    expect(useMarkdownFolder.getState()).toMatchObject({ root: null, files: 0 });
    expect(Object.keys(previewMarkdownFiles()).length).toBe(3);
  });
});
