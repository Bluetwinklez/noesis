// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createInboxScanner, decodeUtf8, INBOX_PENDING_KEY, inboxPageKey, MAX_PER_SCAN, parseInboxNote, SETTLE_MS, type PendingMoves } from '../../src/import/inbox';
import { MemoryInboxFolder } from '../../src/lib/inbox-files';
import { inboxFolder, previewInboxFolder } from '../../src/lib/platform';
import { chooseInboxFolder, INBOX_FOLDER_KEY, refreshInboxFolderState, scanInboxFolder, scanInboxNow, stopInboxFolder, useInboxFolder } from '../../src/app/inbox-folder';
import { errorMessage } from '../../src/app/services';
import { useApp } from '../../src/app/state';
import { handleMcp } from '../../src/mcp/server';
import type { Repos } from '../../src/core/store';
import { memoryStore } from '../helpers';

/** A crash: everything after this point of the scan never happens. */
class Crash extends Error {}

async function setup() {
  const repos = await memoryStore();
  const ws = (await repos.workspaces.create('W')).id;
  const files = new MemoryInboxFolder();
  const clock = { t: 1_000_000 };
  const scanner = (over: Partial<Parameters<typeof createInboxScanner>[0]> = {}) =>
    createInboxScanner({ repos, files, root: 'C:\\Inbox', workspaceId: () => ws, inboxTitle: () => 'Inbox', now: () => clock.t, ...over });
  let current = scanner();
  /** Two scans with a pause between them, as the app does while nothing else happens. */
  const settle = async (s = current) => {
    await s.scan();
    clock.t += SETTLE_MS;
    return s.scan();
  };
  const restart = (over?: Parameters<typeof scanner>[0]) => (current = scanner(over));
  const notes = async () => {
    const id = await repos.settings.get<string | null>(inboxPageKey(ws), null);
    return (await repos.pages.listAllLive(ws)).filter((p) => p.parent_id === id);
  };
  const pending = async () => (await repos.settings.get<PendingMoves>(INBOX_PENDING_KEY, { root: '', files: {} })).files;
  return { repos, ws, files, clock, settle, restart, scanner, notes, pending };
}

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('parsing a dropped file', () => {
  it('takes the title from the front matter, else the first # heading, else the file name', () => {
    expect(parseInboxNote('file.md', '---\ntitle: "From: matter"\n---\n# Heading\n\nText').title).toBe('From: matter');
    expect(parseInboxNote('file.md', "---\ntitle: 'It''s' # note\n---\nText").title).toBe("It's");
    expect(parseInboxNote('file.md', '---\r\ntitle: Çay ve kahve\r\n---\r\nText').title).toBe('Çay ve kahve');
    expect(parseInboxNote('file.md', '---\nauthor: me\n---\nIntro\n\n## Two\n\n# One\n\nText').title).toBe('One');
    expect(parseInboxNote('My file.MD', '```\n# not a heading\n```').title).toBe('My file');
    expect(parseInboxNote('file.md', '---\ntitle: |\n  long\n---\nText').title).toBe('file');
  });

  it('leaves out a first heading that repeats the title, and keeps every other one', () => {
    expect(parseInboxNote('a.md', '# Trip\n\nPack').content!.content!.map((n) => n.type)).toEqual(['paragraph']);
    expect(parseInboxNote('a.md', '# Trip').content).toBeNull();
    expect(parseInboxNote('a.md', '---\ntitle: Other\n---\n# Trip\n\nPack').content!.content!.map((n) => n.type)).toEqual(['heading', 'paragraph']);
    expect(parseInboxNote('a.md', 'Before\n\n# Trip').content!.content!.map((n) => n.type)).toEqual(['paragraph', 'heading']);
    // A link in the heading would be lost with it.
    const linked = parseInboxNote('a.md', '# [Trip](https://example.org)\n\nPack');
    expect(linked.title).toBe('Trip');
    expect(JSON.stringify(linked.content)).toContain('https://example.org');
  });

  it('reads tags and keeps text between divider lines', () => {
    expect(parseInboxNote('a.md', '---\ntags: [work, "#two words", ""]\n---\nText').tags).toEqual(['work', 'two words']);
    expect(parseInboxNote('a.md', '---\ntags:\n  - one\n  - two\ntitle: T\n---\nText').tags).toEqual(['one', 'two']);
    expect(JSON.stringify(parseInboxNote('a.md', '---\nJust a paragraph.\n---\nMore').content)).toContain('Just a paragraph.');
  });

  it('claims a web origin only for an http(s) source in the front matter', () => {
    const origin = (front: string, body = 'Text') => parseInboxNote('a.md', `---\n${front}\n---\n${body}`).webOrigin;
    expect(origin('source: https://example.org/a?b=1#c')).toBe('https://example.org/a?b=1#c');
    expect(origin('url: "http://example.org"')).toBe('http://example.org');
    expect(origin('source: My notebook\nsource_url: https://example.org')).toBe('https://example.org');
    expect(origin('source: javascript:alert(1)')).toBeNull();
    expect(origin('source: file:///C:/x')).toBeNull();
    expect(origin('title: x', 'source: https://example.org')).toBeNull();
    expect(parseInboxNote('a.md', 'See https://example.org').webOrigin).toBeNull();
  });

  it('keeps private text private', () => {
    const note = parseInboxNote('a.md', '# Plan <private>pin 1234</private>\n\n<private>\n# Secret\n</private>\n\nOpen');
    expect(note.title).toBe('Plan');
    const json = JSON.stringify(note.content);
    expect(json).toContain('<private>pin 1234</private>');
    expect(json).toContain('Secret');
    expect(parseInboxNote('a.md', '<private>\n# Secret\n</private>\n\nOpen').title).toBe('a');
  });

  it('decodes UTF-8 with and without a byte order mark and refuses anything else', () => {
    expect(decodeUtf8(new Uint8Array([0xef, 0xbb, 0xbf, 0x23, 0x20, 0xc4, 0x9f]))).toBe('# ğ');
    expect(decodeUtf8(new Uint8Array([0xff, 0xfe, 0x23, 0x00]))).toBeNull();
    expect(decodeUtf8(new Uint8Array([0x23, 0x00, 0x20, 0x00]))).toBeNull();
    expect(decodeUtf8(new Uint8Array([0x67, 0xfc, 0x6e]))).toBeNull();
  });
});

describe('one scan', () => {
  it('makes a note under the inbox page, then moves the file', async () => {
    const { repos, ws, files, settle, notes, pending } = await setup();
    files.drop('Tea.md', '\uFEFF---\ntags: [drinks]\nsource: https://example.org/tea\n---\n# About tea\n\nGreen **tea**.');
    files.drop('ignored.txt', 'x');
    expect(await settle()).toEqual({ imported: 1, waiting: 0, more: false, failed: [] });
    const [note, ...others] = await notes();
    expect(others).toEqual([]);
    expect(note).toMatchObject({ title: 'About tea', content_text: 'Green tea.', web_origin: 'https://example.org/tea' });
    expect((await repos.pages.pageTags(note.id)).map((x) => x.name)).toEqual(['drinks']);
    expect((await repos.pages.get(note.parent_id!))!.title).toBe('Inbox');
    expect([...files.inbox.keys()]).toEqual(['ignored.txt']);
    expect([...files.processed.keys()]).toEqual(['Tea.md']);
    expect(await pending()).toEqual({});

    // Assistants get the same notice as for a web clip.
    const res = await handleMcp(
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'read_page', arguments: { page_id: note.id } } },
      { repos, workspaceId: ws, client: 'Agent', approve: async () => true, notify: () => {} },
    );
    const seen = JSON.parse((res!.result as { content: { text: string }[] }).content[0].text) as Record<string, unknown>;
    expect(seen).toMatchObject({ origin: 'web' });
    expect(seen.notice).toBeTruthy();
  });

  it('waits for a file that is still being written', async () => {
    const { files, clock, restart, notes } = await setup();
    const s = restart();
    files.drop('big.md', 'Half of the', 1);
    expect(await s.scan()).toMatchObject({ imported: 0, waiting: 1 });
    // Two scans right after each other are not enough.
    expect(await s.scan()).toMatchObject({ imported: 0, waiting: 1 });
    clock.t += SETTLE_MS;
    files.drop('big.md', 'Half of the text', 2);
    expect(await s.scan()).toMatchObject({ imported: 0, waiting: 1 });
    // Same size, new time.
    clock.t += SETTLE_MS;
    files.drop('big.md', 'All of the texts', 3);
    expect(await s.scan()).toMatchObject({ imported: 0, waiting: 1 });
    clock.t += SETTLE_MS;
    expect(await s.scan()).toMatchObject({ imported: 1, waiting: 0 });
    expect((await notes()).map((n) => n.content_text)).toEqual(['All of the texts']);
  });

  it('does not use a file that changes while it is read or before it is moved', async () => {
    const { files, settle, notes, clock, restart } = await setup();
    files.drop('a.md', 'one', 1);
    const read = files.read.bind(files);
    const spy = vi.spyOn(files, 'read').mockImplementationOnce(async (name) => {
      files.drop('a.md', 'one two', 2);
      return read(name);
    });
    expect(await settle()).toMatchObject({ imported: 0, waiting: 1 });
    spy.mockImplementationOnce(async () => {
      throw new Error('inbox-file-changed');
    });
    const s = restart();
    expect(await settle(s)).toMatchObject({ imported: 0, waiting: 1, failed: [] });

    // Changed between reading and moving: the newer text is kept as a second note, never lost.
    const move = files.move.bind(files);
    vi.spyOn(files, 'move').mockImplementationOnce(async (...args) => {
      files.drop('a.md', 'one two three', 3);
      return move(...args);
    });
    expect(await settle(s)).toMatchObject({ imported: 1, waiting: 1 });
    expect(files.inbox.has('a.md')).toBe(true);
    expect(await settle(s)).toMatchObject({ imported: 1 });
    expect((await notes()).map((n) => n.content_text)).toEqual(['one two', 'one two three']);
    expect(files.inbox.size).toBe(0);
    expect(clock.t).toBeGreaterThan(0);
  });

  it('reports empty, non-UTF-8 and oversized files and leaves them alone', async () => {
    const { files, settle, notes } = await setup();
    files.drop('empty.md', ' \r\n', 1);
    files.drop('old.md', new Uint8Array([0x67, 0xfc, 0x6e]), 1);
    files.drop('huge.md', new Uint8Array(2 * 1024 * 1024 + 1), 1);
    files.drop('good.md', 'text', 1);
    const read = vi.spyOn(files, 'read');
    const r = await settle();
    expect(r.imported).toBe(1);
    expect(r.failed.map((f) => [f.name, f.reason]).sort()).toEqual([['empty.md', 'empty'], ['huge.md', 'size'], ['old.md', 'encoding']]);
    expect([...files.inbox.keys()].sort()).toEqual(['empty.md', 'huge.md', 'old.md']);
    // They are not read again until they change.
    read.mockClear();
    expect((await settle()).failed).toHaveLength(3);
    expect(read).not.toHaveBeenCalled();
    files.drop('empty.md', 'now with text', 2);
    expect((await settle()).imported).toBe(1);
    expect(await notes()).toHaveLength(2);
  });

  it('never changes an existing note, also with the same title', async () => {
    const { repos, ws, files, settle, notes } = await setup();
    const own = await repos.pages.create({ workspaceId: ws, title: 'Plan', content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'mine' }] }] } });
    const before = await repos.pages.get(own.id);
    files.drop('Plan.md', 'theirs');
    files.drop('plan copy.md', '# Plan\n\nother');
    await settle();
    expect(await repos.pages.get(own.id)).toEqual(before);
    expect((await notes()).map((n) => [n.title, n.content_text]).sort()).toEqual([['Plan', 'other'], ['Plan', 'theirs']]);
  });

  it('keeps using the inbox page after a rename or move and makes a new one when it is in the trash', async () => {
    const { repos, ws, files, settle } = await setup();
    files.drop('1.md', 'one');
    await settle();
    const first = (await repos.settings.get<string | null>(inboxPageKey(ws), null))!;
    const home = await repos.pages.create({ workspaceId: ws, title: 'Home' });
    await repos.pages.updateMeta(first, { title: 'Post' });
    await repos.pages.move(first, home.id);
    files.drop('2.md', 'two');
    await settle();
    const live = () => repos.pages.listAllLive(ws);
    expect((await live()).filter((p) => p.parent_id === first).map((p) => p.title)).toEqual(['1', '2']);
    await repos.pages.trash(first);
    files.drop('3.md', 'three');
    await settle();
    const second = (await repos.settings.get<string | null>(inboxPageKey(ws), null))!;
    expect(second).not.toBe(first);
    expect((await live()).find((p) => p.title === '3')!.parent_id).toBe(second);
    expect((await repos.pages.get(first))!.deleted_at).not.toBeNull();
  });

  it('takes a limited number of files per scan and the rest later', async () => {
    const { files, settle, restart, notes } = await setup();
    const s = restart();
    for (let i = 0; i < MAX_PER_SCAN + 5; i++) files.drop(`n${i}.md`, `note ${i}`, i + 1);
    expect(await settle(s)).toMatchObject({ imported: MAX_PER_SCAN, more: true });
    expect(await s.scan()).toMatchObject({ imported: 5, more: false });
    expect(await notes()).toHaveLength(MAX_PER_SCAN + 5);
    expect(files.inbox.size).toBe(0);
  });

  it('makes no half note when saving fails', async () => {
    const { repos, ws, files, settle, notes, pending } = await setup();
    files.drop('a.md', '---\ntags: [x]\n---\ntext');
    vi.spyOn(repos.pages, 'addTagIn').mockRejectedValueOnce(new Error('disk full'));
    expect((await settle()).failed).toMatchObject([{ name: 'a.md', reason: 'save' }]);
    expect(await repos.pages.listAllLive(ws)).toEqual([]);
    expect(await pending()).toEqual({});
    expect(files.inbox.has('a.md')).toBe(true);
    await settle();
    expect(await notes()).toHaveLength(1);
    expect(files.processed.has('a.md')).toBe(true);
  });
});

describe('crashes, failed moves and files dropped again', () => {
  it('makes no second note after a crash between saving the note and moving the file', async () => {
    const { files, settle, restart, notes, pending } = await setup();
    files.drop('a.md', 'text', 1);
    await expect(settle(restart({ persist: async () => Promise.reject(new Crash()) }))).rejects.toThrow(Crash);
    expect(await notes()).toHaveLength(1);
    expect(files.inbox.has('a.md')).toBe(true);
    expect(Object.keys(await pending())).toEqual(['a.md']);

    const s = restart();
    expect(await s.scan()).toMatchObject({ imported: 0, failed: [] });
    expect([...files.processed.keys()]).toEqual(['a.md']);
    expect(await settle(s)).toMatchObject({ imported: 0 });
    expect(await notes()).toHaveLength(1);
    expect(await pending()).toEqual({});
  });

  it('recognises the file after the crash when only its time changed', async () => {
    const { files, settle, restart, notes } = await setup();
    files.drop('a.md', 'text', 1);
    await expect(settle(restart({ persist: async () => Promise.reject(new Crash()) }))).rejects.toThrow(Crash);
    files.drop('a.md', 'text', 99);
    expect(await settle(restart())).toMatchObject({ imported: 0, failed: [] });
    expect(files.inbox.size).toBe(0);
    expect(await notes()).toHaveLength(1);
  });

  it('imports a file that was dropped again after a crash between the move and clearing the marker', async () => {
    const { repos, files, settle, restart, notes, pending } = await setup();
    files.drop('a.md', 'text', 1);
    const set = repos.settings.set.bind(repos.settings);
    // The marker is written inside the note's transaction (3 arguments) and cleared after the move.
    const spy = vi.spyOn(repos.settings, 'set').mockImplementation(async (key, value, ex) => {
      if (key === INBOX_PENDING_KEY && !ex) throw new Crash();
      return set(key, value, ex);
    });
    await settle();
    spy.mockRestore();
    expect(files.processed.has('a.md')).toBe(true);
    expect(Object.keys(await pending())).toEqual(['a.md']);

    // While the app was closed, the user copied the very same file in again.
    files.drop('a.md', 'text', 1);
    const s = restart();
    expect(await s.scan()).toMatchObject({ imported: 0, waiting: 1 });
    expect(await settle(s)).toMatchObject({ imported: 1 });
    expect(await notes()).toHaveLength(2);
    expect(files.processed.size).toBe(2);
    expect(files.inbox.size).toBe(0);
  });

  it('imports the same file again when the user drops it again later', async () => {
    const { files, settle, notes } = await setup();
    for (let i = 1; i <= 3; i++) {
      files.drop('a.md', 'text', 1);
      expect((await settle()).imported).toBe(1);
      expect(await notes()).toHaveLength(i);
    }
    expect(files.processed.size).toBe(3);
  });

  it('does not import again while a move keeps failing, and moves when it can', async () => {
    const { files, settle, restart, notes } = await setup();
    files.drop('a.md', 'text', 1);
    const move = vi.spyOn(files, 'move').mockRejectedValue(new Error('used by another process'));
    expect(await settle()).toMatchObject({ imported: 1, failed: [{ name: 'a.md', reason: 'move' }] });
    for (let i = 0; i < 3; i++) expect(await settle()).toMatchObject({ imported: 0, failed: [{ name: 'a.md', reason: 'move' }] });
    // Also after a restart.
    expect(await settle(restart())).toMatchObject({ imported: 0, failed: [{ reason: 'move' }] });
    expect(await notes()).toHaveLength(1);
    // The user edits the file that is stuck: that is new text, so it becomes a note of its own.
    files.drop('a.md', 'text, edited', 2);
    expect(await settle()).toMatchObject({ imported: 1 });
    move.mockRestore();
    expect(await settle()).toMatchObject({ imported: 0, failed: [] });
    expect(files.inbox.size).toBe(0);
    expect((await notes()).map((n) => n.content_text)).toEqual(['text', 'text, edited']);
  });

  it('plans another name when the target was taken after the file was read', async () => {
    const { files, settle, notes } = await setup();
    files.drop('a.md', 'mine', 1);
    const move = files.move.bind(files);
    vi.spyOn(files, 'move').mockImplementationOnce(async (...args) => {
      files.processed.set('a.md', new TextEncoder().encode('somebody else'));
      return move(...args);
    });
    expect(await settle()).toMatchObject({ imported: 1, failed: [] });
    expect(new TextDecoder().decode(files.processed.get('a.md'))).toBe('somebody else');
    expect(files.processed.size).toBe(2);
    expect(await settle()).toMatchObject({ imported: 0 });
    expect(await notes()).toHaveLength(1);
  });

  it('keeps markers while the folder cannot be listed completely, and drops them when the file is gone', async () => {
    const { files, settle, restart, pending } = await setup();
    files.drop('a.md', 'text', 1);
    vi.spyOn(files, 'move').mockRejectedValue(new Error('locked'));
    await settle();
    const s = restart();
    const list = vi.spyOn(files, 'list').mockResolvedValueOnce({ files: [], skipped: [], more: true });
    await s.scan();
    expect(Object.keys(await pending())).toEqual(['a.md']);
    list.mockRejectedValueOnce(new Error('inbox-unavailable'));
    await expect(s.scan()).rejects.toThrow('inbox-unavailable');
    expect(Object.keys(await pending())).toEqual(['a.md']);
    files.inbox.delete('a.md');
    await s.scan();
    expect(await pending()).toEqual({});
  });

  it('ignores markers of another folder', async () => {
    const { files, settle, restart, notes } = await setup();
    files.drop('a.md', 'text', 1);
    await expect(settle(restart({ persist: async () => Promise.reject(new Crash()) }))).rejects.toThrow(Crash);
    expect(await settle(restart({ root: 'D:\\Other' }))).toMatchObject({ imported: 1 });
    expect(await notes()).toHaveLength(2);
  });

  it('stops between two files when asked and continues next time', async () => {
    const { files, settle, restart, notes, clock } = await setup();
    files.drop('a.md', 'one', 1);
    files.drop('b.md', 'two', 2);
    const s = restart({ stopped: () => stop() });
    let stop = () => false;
    await s.scan();
    clock.t += SETTLE_MS;
    let asked = 0;
    stop = () => ++asked > 2;
    await s.scan();
    expect(await notes()).toHaveLength(1);
    expect(files.inbox.size).toBe(2);
    expect(await settle(restart())).toMatchObject({ imported: 1, failed: [] });
    expect((await notes()).map((n) => n.content_text)).toEqual(['one', 'two']);
    expect(files.inbox.size).toBe(0);
  });
});

describe('the app side (browser preview folder)', () => {
  let repos: Repos;
  let ws: string;
  beforeEach(async () => {
    repos = await memoryStore();
    ws = (await repos.workspaces.create('W')).id;
    useApp.setState({ repos, workspaceId: ws, toasts: [], lang: 'en' });
    previewInboxFolder.inbox.clear();
    previewInboxFolder.processed.clear();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await stopInboxFolder();
    useApp.setState({ repos: null, workspaceId: null, toasts: [] });
  });
  const toasts = () => useApp.getState().toasts.map((x) => x.message);

  it('is off until a folder is chosen, and asks before taking files that are already there', async () => {
    previewInboxFolder.drop('old.md', 'text');
    expect(await scanInboxFolder()).toBeNull();
    const confirm = vi.fn().mockResolvedValue(false);
    await chooseInboxFolder(confirm);
    expect(confirm).toHaveBeenCalledWith('memory://Inbox', 1);
    expect(useInboxFolder.getState().root).toBeNull();
    expect(await inboxFolder.current()).toBeNull();
    expect(previewInboxFolder.inbox.size).toBe(1);

    confirm.mockResolvedValue(true);
    await chooseInboxFolder(confirm);
    expect(previewInboxFolder.inbox.size).toBe(0);
    expect(useInboxFolder.getState()).toMatchObject({ root: 'memory://Inbox', last: { imported: 1 }, running: false, lastError: null });
    expect(toasts()).toEqual(['1 note added from the inbox folder']);

    // The last result survives a restart; another database (a restored backup) does not scan.
    await refreshInboxFolderState();
    expect(useInboxFolder.getState().last?.imported).toBe(1);
    await repos.settings.set(INBOX_FOLDER_KEY, { root: 'memory://Somewhere else', last: null });
    await refreshInboxFolderState();
    expect(useInboxFolder.getState().root).toBeNull();
  }, 15_000);

  it('never runs two scans at once and tells about each problem only once', async () => {
    await chooseInboxFolder(async () => true);
    previewInboxFolder.drop('bad.md', new Uint8Array([0xff]), 1);
    previewInboxFolder.drop('good.md', 'text', 1);
    const list = vi.spyOn(previewInboxFolder, 'list');
    const [a, b] = [scanInboxFolder(), scanInboxFolder()];
    expect(a).toBe(b);
    await a;
    expect(list).toHaveBeenCalledTimes(1);
    await scanInboxNow();
    await new Promise((r) => setTimeout(r, SETTLE_MS));
    await scanInboxFolder();
    expect(useInboxFolder.getState().failed).toMatchObject([{ name: 'bad.md', reason: 'encoding' }]);
    expect(toasts()).toEqual(['1 note added from the inbox folder', '1 file in the inbox folder could not be handled']);
    expect((await repos.pages.listAllLive(ws)).map((p) => p.title)).toEqual(['Inbox', 'good']);
  }, 15_000);

  it('shows a folder error, recovers, and forgets the folder on Stop', async () => {
    await chooseInboxFolder(async () => true);
    vi.spyOn(previewInboxFolder, 'list').mockRejectedValueOnce('inbox-overlap-markdown');
    await expect(scanInboxFolder()).rejects.toBe('inbox-overlap-markdown');
    expect(useInboxFolder.getState().lastError).toContain('Markdown folder overlap');
    await scanInboxFolder();
    expect(useInboxFolder.getState().lastError).toBeNull();
    previewInboxFolder.drop('kept.md', 'text');
    await stopInboxFolder();
    expect(await inboxFolder.current()).toBeNull();
    expect(await scanInboxFolder()).toBeNull();
    expect(previewInboxFolder.inbox.has('kept.md')).toBe(true);
    expect(errorMessage('something else')).toBe('something else');
  });
});
