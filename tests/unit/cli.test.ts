// Runs in plain Node like the sidecar tests: the CLI has no DOM in production.
import '../../src/mcp/node/dom-shim'; // must stay first, as in the sidecar
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { NodeDriver } from '../../src/core/db/node-driver';
import { htmlToDoc } from '../../src/editor/serialize';
import { openStore } from '../../src/core/store';
import { localDayKey } from '../../src/features/daily-notes/daily';
import { runCli, type CliIo } from '../../src/mcp/node/cli';

let dir: string;
let dbPath: string;
let wsId: string;
let pageId: string;

async function seed(db: string) {
  const driver = new NodeDriver(db);
  const repos = await openStore(driver);
  wsId = (await repos.workspaces.create('Main')).id;
  const page = await repos.pages.create({ workspaceId: wsId, title: 'Işık ve Şeker', icon: null });
  pageId = page.id;
  await repos.pages.saveContent(page.id, htmlToDoc('<h1>Giriş</h1><p>Çağrı güneşli bir gün.</p><h2>Ayrıntı</h2><p>İkinci bölüm</p>'));
  await repos.pages.addTag(page.id, 'Öğrenme');
  await repos.pages.create({ workspaceId: wsId, title: 'Other', icon: null });
  await driver.close();
}

function io(stdin: string | null = null): CliIo & { out: string; err: string } {
  const o = {
    out: '', err: '',
    stdout: (t: string) => { o.out += t; },
    stderr: (t: string) => { o.err += t; },
    stdin: async () => stdin,
    env: {} as Record<string, string | undefined>,
  };
  return o;
}
const run = async (args: string[], stdin: string | null = null) => {
  const i = io(stdin);
  const code = await runCli(['--db', dbPath, ...args], i);
  return { code, out: i.out, err: i.err };
};
const snapshot = () => readdirSync(dir).sort().join(',');
const rows = async (sql: string) => {
  const d = new NodeDriver(dbPath, { readOnly: true });
  try { return (await d.exec(sql)).rows; } finally { await d.close(); }
};

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'noesis-cli-'));
  dbPath = path.join(dir, 'noesis.db');
  await seed(dbPath);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('read commands', () => {
  it('search finds Turkish text, honours --tag and --limit, and writes no file', async () => {
    const before = snapshot();
    const hit = await run(['search', 'güneşli']);
    expect(hit.code).toBe(0);
    expect(hit.out).toContain(pageId);
    expect(hit.out).toContain('Işık ve Şeker');
    expect((await run(['search', 'güneşli', '--tag', 'Öğrenme'])).out).toContain(pageId);
    expect((await run(['search', 'güneşli', '--tag', 'yok'])).out).toBe('No results.\n');
    const json = JSON.parse((await run(['search', 'güneşli', '--json', '--limit', '1'])).out);
    expect(json).toHaveLength(1);
    expect(snapshot()).toBe(before); // no backup folder, no extra file
  });

  it('read prints Markdown, an outline, or one section', async () => {
    const full = await run(['read', pageId]);
    expect(full.out).toContain('# Işık ve Şeker');
    expect(full.out).toContain('Çağrı güneşli bir gün.');
    expect(full.out).toContain('tags: Öğrenme');
    const outline = await run(['read', pageId, '--outline']);
    expect(outline.out).toContain('Ayrıntı');
    expect(outline.out).not.toContain('İkinci bölüm');
    const section = await run(['read', pageId, '--heading', 'ayrıntı', '--json']);
    expect(JSON.parse(section.out).markdown).toContain('İkinci bölüm');
    const missing = await run(['read', 'nope']);
    expect(missing.code).toBe(1);
    expect(missing.out).toBe('');
    expect(missing.err).toContain('Error:');
  });

  it('recent and tags list pages and counts', async () => {
    const recent = await run(['recent', '--limit', '1']);
    expect(recent.out.trim().split('\n')).toHaveLength(1);
    expect(JSON.parse((await run(['recent', '--json'])).out).pages.length).toBe(2);
    expect((await run(['tags'])).out).toContain('Öğrenme');
    expect(JSON.parse((await run(['tags', '--json'])).out).tags[0]).toMatchObject({ name: 'Öğrenme', page_count: 1 });
  });

  it('keeps terminal control codes in notes away from the terminal', async () => {
    const d = new NodeDriver(dbPath);
    const repos = await openStore(d);
    const clip = await repos.pages.create({ workspaceId: wsId, title: 'Clip \u001b[2Jx', icon: null });
    await repos.pages.saveContent(clip.id, htmlToDoc('<p>before\u001b]0;owned\u0007after</p>'));
    await d.close();
    const read = await run(['read', clip.id]);
    expect(read.code).toBe(0);
    expect(read.out).toContain('before');
    expect(read.out).not.toMatch(/[\u001b\u0007]/);
    expect((await run(['recent'])).out).not.toContain('\u001b');
  });

  it('lists every tag, beyond one page of results', async () => {
    const d = new NodeDriver(dbPath);
    await d.exec('BEGIN'); // one commit: 520 separate disk syncs time out on slow machines
    for (let i = 0; i < 520; i++) await d.exec('INSERT INTO tags(id, workspace_id, name, color) VALUES (?,?,?,?)', [`t${i}`, wsId, `tag-${i}`, 'gray']);
    await d.exec('COMMIT');
    await d.close();
    expect(JSON.parse((await run(['tags', '--json'])).out).tags).toHaveLength(521);
  });

  it('daily prints today\'s note only when it exists and never creates one', async () => {
    const none = await run(['daily']);
    expect(none.code).toBe(1);
    expect(none.err).toContain(localDayKey(new Date()));
    const d = new NodeDriver(dbPath);
    await d.exec('INSERT INTO daily_notes(workspace_id, day, page_id) VALUES (?,?,?)', [wsId, localDayKey(new Date()), pageId]);
    await d.close();
    const found = await run(['daily']);
    expect(found.code).toBe(0);
    expect(found.out).toContain('Çağrı güneşli');
    expect(await rows('SELECT COUNT(*) AS n FROM pages')).toEqual([{ n: 2 }]);
  });
});

describe('create', () => {
  it('writes through the sidecar: backup, masking, activity as "Noesis CLI"', async () => {
    const r = await run(['create', 'Yeni Not', '--parent', pageId], 'Merhaba dünya\n\nkey sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789ABCDEF');
    expect(r.code).toBe(0);
    const id = r.out.trim();
    expect(r.err).toContain('Created "Yeni Not"');
    const read = JSON.parse((await run(['read', id, '--json'])).out);
    expect(read.title).toBe('Yeni Not');
    expect(read.path).toEqual(['Işık ve Şeker', 'Yeni Not']);
    expect(read.markdown).toContain('Merhaba dünya');
    expect(read.markdown).not.toContain('abcdefghijklmnopqrstuvwxyz0123456789');
    expect(readdirSync(path.join(dir, 'backups')).length).toBe(1);
    expect(await rows("SELECT client, action FROM agent_activity WHERE action = 'create_page'")).toEqual([{ client: 'Noesis CLI', action: 'create_page' }]);
  });

  it('reads the body from --file (UTF-8, BOM stripped) and prints JSON on request', async () => {
    const file = path.join(dir, 'body.md');
    writeFileSync(file, '\uFEFFÇiçek bahçesi');
    const r = await run(['create', 'Dosyadan', '--file', file, '--json']);
    expect(r.code).toBe(0);
    const id = JSON.parse(r.out).id;
    expect(JSON.parse((await run(['read', id, '--json'])).out).markdown).toContain('Çiçek bahçesi');
    expect((await run(['create', 'X', '--file', path.join(dir, 'missing.md')])).code).toBe(1);
  });

  it('honours the create permission switch', async () => {
    const d = new NodeDriver(dbPath);
    await d.exec("INSERT INTO settings(key, value_json) VALUES ('prefs', ?)", [JSON.stringify({ mcpPermissions: { create: false, modify: true, trash: true } })]);
    await d.close();
    const r = await run(['create', 'Blocked']);
    expect(r.code).toBe(1);
    expect(await rows("SELECT id FROM pages WHERE title = 'Blocked'")).toEqual([]);
  });
});

describe('usage and errors', () => {
  it('returns exit code 2 for wrong usage and touches nothing', async () => {
    const before = snapshot();
    for (const args of [[], ['frobnicate'], ['search'], ['read'], ['read', 'a', 'b'], ['recent', '--limit', 'x'], ['tags', '--tag', 't'], ['create'], ['--nope'], ['read', 'a', '--outline', '--heading', 'h']]) {
      const r = await run(args);
      expect(r.code, args.join(' ')).toBe(2);
      expect(r.out).toBe('');
    }
    expect(snapshot()).toBe(before);
  });

  it('has no command that changes or deletes pages', async () => {
    for (const c of ['update', 'delete', 'append', 'trash', 'rename', 'move']) expect((await run([c, pageId])).code).toBe(2);
  });

  it('prints help and version on stdout with exit code 0', async () => {
    const h = io(); expect(await runCli(['--help'], h)).toBe(0); expect(h.out).toContain('search <words>');
    const v = io(); expect(await runCli(['--version'], v)).toBe(0); expect(v.out).toMatch(/^\S+\n$/);
  });

  it('reports a missing database, a non-Noesis file and a schema mismatch clearly', async () => {
    const missing = io();
    expect(await runCli(['--db', path.join(dir, 'none.db'), 'tags'], missing)).toBe(1);
    expect(missing.err).toContain('Database not found');
    expect(existsSync(path.join(dir, 'none.db'))).toBe(false);

    const junk = path.join(dir, 'junk.db');
    writeFileSync(junk, 'not a database');
    const j = io();
    expect(await runCli(['--db', junk, 'tags'], j)).toBe(1);
    expect(j.err).toContain('Error:');

    const d = new NodeDriver(dbPath);
    await d.exec('UPDATE schema_migrations SET version = version + 1000 WHERE version = (SELECT MAX(version) FROM schema_migrations)');
    await d.close();
    const s = await run(['tags']);
    expect(s.code).toBe(1);
    expect(s.err).toMatch(/schema v\d+ is newer/);
    expect((await run(['create', 'Nope'])).code).toBe(1);
  });
});

const bundle = path.resolve(import.meta.dirname, '..', '..', 'dist-mcp', 'noesis-cli.mjs');
describe.skipIf(!existsSync(bundle))('built bundle (dist-mcp/noesis-cli.mjs)', () => {
  it('runs as a process: UTF-8 stdout, stdin body, exit codes', () => {
    const exec = (args: string[], input?: string) => spawnSync(process.execPath, [bundle, '--db', dbPath, ...args], { input, encoding: 'utf8', windowsHide: true });
    const search = exec(['search', 'güneşli', '--json']);
    expect(search.status).toBe(0);
    expect(JSON.parse(search.stdout)[0].id).toBe(pageId);
    const created = exec(['create', 'Süreçten'], 'Gövde ğüşiöç');
    expect(created.status).toBe(0);
    expect(exec(['read', created.stdout.trim()]).stdout).toContain('Gövde ğüşiöç');
    expect(exec(['bogus']).status).toBe(2);
    expect(exec(['read', 'nope']).status).toBe(1);
    mkdirSync(path.join(dir, 'x'), { recursive: true });
    expect(spawnSync(process.execPath, [bundle, '--db', path.join(dir, 'x', 'no.db'), 'tags'], { encoding: 'utf8' }).status).toBe(1);
  });
});
