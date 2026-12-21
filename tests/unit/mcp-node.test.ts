// Runs in the plain Node environment on purpose: the sidecar has no DOM in production.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { LATEST_VERSION } from '../../src/core/db/migrations';
import { NodeDriver } from '../../src/core/db/node-driver';
import { openStore } from '../../src/core/store';
import { serveStdio } from '../../src/mcp/node/main';
import { maskDeep, maskSecrets } from '../../src/mcp/node/mask';
import { clientName, openSidecar, type Sidecar } from '../../src/mcp/node/sidecar';

let dir: string;
let dbPath: string;
let wsId: string;
const opened: Sidecar[] = [];

async function seed(extra?: (db: NodeDriver) => Promise<void>) {
  const driver = new NodeDriver(dbPath);
  const repos = await openStore(driver);
  wsId = (await repos.workspaces.create('Main')).id;
  await repos.pages.create({ workspaceId: wsId, title: 'Existing note', icon: null });
  if (extra) await extra(driver);
  await driver.close();
}

async function open(mode: 'readwrite' | 'readonly' = 'readwrite', proposals = true) {
  const s = await openSidecar({ dbPath, mode, backupDir: path.join(dir, 'backups'), proposalsDir: proposals ? path.join(dir, 'proposals') : null });
  opened.push(s);
  return s;
}

const rpc = (s: Sidecar, method: string, params?: Record<string, unknown>, id = 1) => s.handle({ jsonrpc: '2.0', id, method, params });
const call = async (s: Sidecar, name: string, args: Record<string, unknown> = {}) => {
  const res = await rpc(s, 'tools/call', { name, arguments: args });
  const r = res!.result as { content: { text: string }[]; isError?: boolean };
  return { isError: !!r.isError, text: r.content[0].text, json: () => JSON.parse(r.content[0].text) };
};
const rows = async (sql: string) => {
  const d = new NodeDriver(dbPath, { readOnly: true });
  try {
    return (await d.exec(sql)).rows;
  } finally {
    await d.close();
  }
};

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'noesis-mcp-'));
  dbPath = path.join(dir, 'noesis.db');
});

it('creates undoable page batches through the Node sidecar, with no write backup for dry runs', async () => {
  await seed();
  const s = await open();
  await s.repos.settings.set('prefs', { mcpApproval: 'none' });
  const page = (await s.repos.pages.listTree(wsId))[0];
  const tag = await s.repos.pages.addTag(page.id, 'Before', 'blue');
  const args = { changes: [{ page_id: page.id, title: 'Sidecar batch', add_tags: ['After'], remove_tags: ['Before'] }] };
  expect((await call(s, 'batch_update_pages', { ...args, dry_run: true })).isError).toBe(false);
  expect(s.info.backupPath).toBeNull();
  expect(await s.repos.db.all('SELECT * FROM page_batches')).toEqual([]);
  const readonly = await open('readonly', false);
  expect((await call(readonly, 'batch_update_pages', { ...args, dry_run: true })).isError).toBe(false);
  expect(readonly.info.backupPath).toBeNull();
  const result = await call(s, 'batch_update_pages', args);
  expect(result.isError).toBe(false);
  expect(s.info.backupPath).not.toBeNull();
  const batchId = result.json().batch_id;
  expect(await s.repos.pages.get(page.id)).toMatchObject({ title: 'Sidecar batch' });
  // Reopen through the same repository layer the app uses, rather than an MCP undo tool.
  const appDriver = new NodeDriver(dbPath);
  try {
    const app = await openStore(appDriver);
    expect(await app.pageBatches.undo(wsId, batchId)).toEqual({ restored_pages: 1, skipped: [] });
    expect(await app.pages.get(page.id)).toMatchObject({ title: page.title });
    expect(await app.pages.pageTags(page.id)).toEqual([tag]);
  } finally { await appDriver.close(); }
});

afterEach(async () => {
  while (opened.length) await opened.pop()!.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('Node MCP stdio framing', () => {
  it('bounds frame bytes and resumes at the next line after an oversized frame', async () => {
    const limit = 4 * 1024 * 1024;
    const exact = Buffer.from('{"id":1}' + ' '.repeat(limit - 8));
    const valid = Buffer.from('{"id":2,"text":"ışık"}');
    const split = valid.indexOf(Buffer.from('ı')) + 1;
    async function* input() {
      yield exact;
      yield Buffer.from('\r\n');
      yield exact;
      yield Buffer.from('X');
      yield Buffer.concat([Buffer.from('\n'), valid.subarray(0, split)]);
      yield valid.subarray(split);
    }
    const handle = vi.fn<Sidecar['handle']>().mockResolvedValue(null);
    const send = vi.fn<(message: unknown) => Promise<void>>().mockResolvedValue(undefined);
    await serveStdio(input(), handle, send);
    expect(handle.mock.calls).toEqual([[{ id: 1 }], [{ id: 2, text: 'ışık' }]]);
    expect(send.mock.calls).toEqual([[expect.objectContaining({ id: null, error: expect.objectContaining({ code: -32600 }) })]]);
  });

  it('waits for request processing and stdout before taking another frame', async () => {
    let pulled = 0;
    async function* input() {
      pulled++;
      yield Buffer.from('{"id":1}\n{"id":2}\n');
      pulled++;
      yield Buffer.from('{"id":3}\n');
    }
    function gate() {
      let resolve!: () => void;
      const promise = new Promise<void>((release) => { resolve = release; });
      return { promise, resolve };
    }
    const handling = gate();
    const entered = gate();
    const flushing = gate();
    const writing = gate();
    const handle = vi.fn<Sidecar['handle']>().mockImplementationOnce(async () => {
      entered.resolve();
      await handling.promise;
      return { jsonrpc: '2.0', id: 1, result: {} };
    }).mockResolvedValue(null);
    const done = serveStdio(input(), handle, async () => {
      writing.resolve();
      await flushing.promise;
    });
    await entered.promise;
    expect(handle).toHaveBeenCalledTimes(1);
    expect(pulled).toBe(1);
    handling.resolve();
    await writing.promise;
    expect(handle).toHaveBeenCalledTimes(1);
    expect(pulled).toBe(1);
    flushing.resolve();
    await done;
    expect(handle.mock.calls).toEqual([[{ id: 1 }], [{ id: 2 }], [{ id: 3 }]]);
  });
});

describe('client names', () => {
  it('maps agent names to the names already used in the activity log', () => {
    expect(clientName('claude-code')).toBe('Claude Code');
    expect(clientName('Codex CLI')).toBe('Codex');
    expect(clientName('cline')).toBe('Cline');
    expect(clientName('agy')).toBe('agy');
    expect(clientName('Antigravity CLI')).toBe('agy');
    expect(clientName('herdr-chat')).toBe('Herdr chat');
    expect(clientName('Something else')).toBe('Something else');
    expect(clientName(undefined)).toBe('Unknown client');
  });
});

describe('secret masking', () => {
  it('masks keys, tokens, bearer headers, URL credentials and wrapped sign-in links', () => {
    const fake = 'sk-' + 'a1B2c3D4e5F6g7H8i9J0k1L2';
    expect(maskSecrets(`OPENAI_API_KEY=${fake}`)).not.toContain('a1B2c3D4');
    expect(maskSecrets('password: hunter2hunter2')).not.toContain('hunter2');
    // Fake values are assembled at run time so the repository's secret scanner does not flag this file.
    const pass = 'p4ss' + 'w0rd';
    expect(maskSecrets(`git clone https://user:${pass}@github.com/x/y`)).not.toContain(pass);
    const bearer = 'abcdef' + '1234567890' + 'abcdef';
    expect(maskSecrets(`Authorization: ${'Bear' + 'er'} ${bearer}`)).not.toContain('abcdef1234567890');
    const wrapped = 'Paste:\nhttps://claude.com/cai/oauth/authorize?code=true&client_id=abc\nQVU3PUW82H0vmOtD0_u78rtJ0JdayKifmyBmgscs-p\nA&state=S-0i2Jucxx\n\nDone';
    const m = maskSecrets(wrapped);
    expect(m).not.toContain('QVU3PUW8');
    expect(m).not.toContain('state=');
    expect(m).toContain('Done');
  });
  it('leaves ordinary text untouched and masks nested strings', () => {
    expect(maskSecrets('Plain note about tide tables.')).toBe('Plain note about tide tables.');
    const out = maskDeep({ a: ['tok' + 'en=' + 'abcd1234' + 'efgh'], n: 3, b: { c: 'ok' } });
    expect(out.a[0]).toContain('[REDACTED]');
    expect(out.n).toBe(3);
    expect(out.b.c).toBe('ok');
  });
});

describe('Node MCP sidecar', () => {
  it('rejects non-string and unknown tool names before backup or dispatch', async () => {
    await seed();
    const s = await open();
    for (const name of [['list_pages'], 42, null, 'not_a_tool']) {
      const response = await rpc(s, 'tools/call', { name, arguments: { title: 'Never created' } });
      expect(response?.error?.code).toBe(-32602);
    }
    expect(s.info.backupPath).toBeNull();
    expect(existsSync(path.join(dir, 'backups'))).toBe(false);
    expect(await rows('SELECT title FROM pages')).toEqual([{ title: 'Existing note' }]);
  });

  it('backs up right before the first write, then creates pages as the announced client and finds them again', async () => {
    await seed();
    const before = await rows('SELECT COUNT(*) AS n FROM pages');
    const s = await open();
    expect(s.info.mode).toBe('readwrite');
    expect(s.info.schemaVersion).toBe(LATEST_VERSION);
    // Opening and reading never create a backup.
    expect(s.info.backupPath).toBeNull();
    expect(existsSync(path.join(dir, 'backups'))).toBe(false);

    const init = await rpc(s, 'initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'claude-code' } });
    expect((init!.result as { serverInfo: { name: string } }).serverInfo.name).toBe('noesis');
    await call(s, 'search_notes', { query: 'Existing' });
    expect(existsSync(path.join(dir, 'backups'))).toBe(false);

    const created = (await call(s, 'create_page', { title: 'Tide notes', markdown: '# Tides\n\nThe moon drives spring tides.' })).json();
    expect(s.info.backupPath).toBeTruthy();
    expect(readdirSync(path.join(dir, 'backups')).length).toBe(1);
    await call(s, 'create_page', { title: 'Second', markdown: 'again' });
    expect(readdirSync(path.join(dir, 'backups')).length).toBe(1); // one backup per session, not per write
    const hits = (await call(s, 'search_notes', { query: 'spring tides' })).json();
    expect(hits.some((h: { id: string }) => h.id === created.id)).toBe(true);

    const activity = await rows('SELECT client, action FROM agent_activity');
    expect(activity).toEqual([
      { client: 'Claude Code', action: 'create_page' },
      { client: 'Claude Code', action: 'create_page' },
    ]);
    expect(Number((await rows('SELECT COUNT(*) AS n FROM pages'))[0].n)).toBe(Number(before[0].n) + 2);

    // The backup is a complete, older copy: it does not contain the pages written afterwards.
    const backup = new NodeDriver(s.info.backupPath as string, { readOnly: true });
    expect(Number((await backup.exec("SELECT COUNT(*) AS n FROM pages WHERE title = 'Tide notes'")).rows[0].n)).toBe(0);
    await backup.close();
  });

  it('refuses to write when the backup cannot be made, and leaves no partial backup behind', async () => {
    await seed();
    const blocker = path.join(dir, 'not-a-folder');
    writeFileSync(blocker, 'x'); // a file where the backup folder should be
    const s = await openSidecar({ dbPath, backupDir: path.join(blocker, 'backups'), proposalsDir: null });
    opened.push(s);
    const r = await call(s, 'create_page', { title: 'Must not exist', markdown: 'nope' });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/read-only.*backup/i);
    expect(s.info.mode).toBe('readonly');
    await expect(s.repos.db.run("UPDATE pages SET title = 'Must not exist'")).rejects.toThrow(/readonly/i);
    expect((await rpc(s, 'tools/call', { name: ['list_pages'] }))?.error?.code).toBe(-32602);
    expect((await call(s, 'create_task', { title: 'Must not exist' })).text).toMatch(/read-only/i);
    expect((await call(s, 'search_notes', { query: 'Existing' })).json()).toHaveLength(1);
    expect((await rows("SELECT COUNT(*) AS n FROM pages WHERE title = 'Must not exist'"))[0].n).toBe(0);
    expect(readdirSync(dir).filter((f) => f.startsWith('noesis-mcp-before'))).toEqual([]);
  });

  it('masks secrets before they are written to the database', async () => {
    await seed();
    const s = await open();
    await rpc(s, 'initialize', { clientInfo: { name: 'codex' } });
    const fake = 'sk-' + 'a1B2c3D4e5F6g7H8i9J0k1L2';
    const created = (await call(s, 'create_page', { title: 'Setup log', markdown: `Run with OPENAI_API_KEY=${fake} done.` })).json();
    const page = (await call(s, 'read_page', { page_id: created.id })).text;
    expect(page).not.toContain('a1B2c3D4');
    expect(page).toContain('REDACTED');
  });

  it('read-only mode answers reads and refuses every write without touching the file', async () => {
    await seed();
    const s = await open('readonly');
    expect(s.info.mode).toBe('readonly');
    expect(s.info.backupPath).toBeNull();
    const found = (await call(s, 'search_notes', { query: 'Existing' })).json();
    expect(found.length).toBeGreaterThan(0);
    for (const [name, args] of [
      ['create_page', { title: 'x', markdown: 'y' }],
      ['create_task', { title: 'x' }],
      ['clip_web_page', { title: 'x', url: 'https://example.com' }],
      // Tools added to the server after the sidecar was written are covered through their tool group.
      ['update_page', { page_id: 'x', markdown: 'y' }],
      ['rename_page', { page_id: 'x', title: 'y' }],
      ['set_page_tags', { page_id: 'x', add: ['New'] }],
      ['move_page', { page_id: 'x' }],
      ['trash_page', { page_id: 'x' }],
      ['restore_page', { page_id: 'x' }],
      ['merge_pages', { source_id: 'x', target_id: 'y' }],
    ] as const) {
      const r = await call(s, name, args as Record<string, unknown>);
      expect(r.isError).toBe(true);
      expect(r.text).toMatch(/read-only/i);
    }
    expect(Number((await rows('SELECT COUNT(*) AS n FROM pages'))[0].n)).toBe(1);
    expect(Number((await rows('SELECT COUNT(*) AS n FROM agent_activity'))[0].n)).toBe(0);
  });

  it('serves tag reads and approved atomic tag changes in plain Node', async () => {
    await seed(async (db) => {
      await db.exec('INSERT INTO settings(key, value_json) VALUES (?, ?)', ['prefs', JSON.stringify({ mcpAutoApprove: true })]);
    });
    const s = await open();
    const [target] = await s.repos.pages.listTree(wsId);
    await s.repos.pages.addTag(target.id, 'Old');
    const reference = await s.repos.pages.create({ workspaceId: wsId, title: 'Orchard' });
    await s.repos.pages.addTag(reference.id, 'İŞ', 'blue');
    const result = await call(s, 'set_page_tags', { page_id: target.id, add: ['iş', 'New'], remove: ['Old'] });
    expect(result.isError).toBe(false);
    expect(result.json()).toMatchObject({ added: ['İŞ', 'New'], removed: ['Old'], created: ['New'] });
    expect((await call(s, 'read_page', { page_id: target.id })).json().tags).toEqual(['New', 'İŞ']);
    expect((await call(s, 'list_tags', { limit: 1 })).json()).toMatchObject({ tags: [{ name: 'New', page_count: 1 }], total: 2, has_more: true });
    expect((await call(s, 'list_pages', { tag: 'iş' })).json().total).toBe(2);
    expect((await call(s, 'suggest_tags', { page_id: target.id })).json()).toEqual([]);
    expect((await s.repos.activity.listFiltered(wsId)).items).toMatchObject([{ action: 'set_page_tags' }]);
    expect(existsSync(s.info.backupPath!)).toBe(true);
  });

  it('keeps tag proposals private and no-op calls out of the approval queue', async () => {
    await seed(async (db) => {
      await db.exec('UPDATE pages SET title = ?', ['Visible <private>hidden title</private>']);
    });
    const s = await open();
    const [target] = await s.repos.pages.listTree(wsId);
    expect((await call(s, 'set_page_tags', { page_id: target.id })).isError).toBe(false);
    expect(existsSync(path.join(dir, 'proposals'))).toBe(false);
    expect((await call(s, 'set_page_tags', { page_id: target.id, add: ['New'] })).text).toContain('declined');
    const files = readdirSync(path.join(dir, 'proposals'));
    expect(files).toHaveLength(1);
    const raw = readFileSync(path.join(dir, 'proposals', files[0]), 'utf8');
    expect(raw).not.toContain('hidden title');
    expect(JSON.parse(raw)).toMatchObject({ action: 'tags', target: 'Visible', detail: { added: ['New'], removed: [], created: ['New'] } });
    expect(await s.repos.pages.listTags(wsId)).toEqual([]);
    expect((await call(s, 'set_page_tags', { page_id: target.id, add: ['<private>secret</private>'] })).text).not.toContain('secret');
    expect(readdirSync(path.join(dir, 'proposals'))).toHaveLength(1);
  });

  it('falls back to read-only when the schema is newer or older than this build', async () => {
    await seed(async (d) => {
      await d.exec("INSERT INTO schema_migrations(version, name, applied_at) VALUES (999, 'future', 1)");
    });
    const newer = await open();
    expect(newer.info.mode).toBe('readonly');
    expect(newer.info.reason).toMatch(/newer/);
    await newer.close();
    opened.pop();

    const d = new NodeDriver(dbPath);
    await d.exec('DELETE FROM schema_migrations WHERE version = 999');
    await d.exec('DELETE FROM schema_migrations WHERE version = ?', [LATEST_VERSION]);
    await d.close();
    const older = await open();
    expect(older.info.mode).toBe('readonly');
    expect(older.info.reason).toMatch(/older/);
  });

  it('declines changes to existing pages unless "apply without asking" is on, and saves a proposal', async () => {
    await seed();
    const s = await open();
    await rpc(s, 'initialize', { clientInfo: { name: 'cline' } });
    const pageId = String((await rows("SELECT id FROM pages WHERE title = 'Existing note'"))[0].id);

    const declined = await call(s, 'append_to_page', { page_id: pageId, markdown: 'Extra line' });
    expect(declined.isError).toBe(true);
    const files = readdirSync(path.join(dir, 'proposals'));
    expect(files.length).toBe(1);
    expect(JSON.parse(readFileSync(path.join(dir, 'proposals', files[0]), 'utf8')).client).toBe('Cline');
    expect((await rows('SELECT COUNT(*) AS n FROM agent_activity'))[0].n).toBe(0);

    await s.repos.settings.set('prefs', { mcpAutoApprove: true });
    const allowed = await call(s, 'append_to_page', { page_id: pageId, markdown: 'Extra line' });
    expect(allowed.isError).toBe(false);
    expect(await rows("SELECT client, action FROM agent_activity")).toEqual([{ client: 'Cline', action: 'append_to_page' }]);
  });

  it('honours the three approval levels and databases that only have the old field', async () => {
    await seed();
    const s = await open();
    await rpc(s, 'initialize', { clientInfo: { name: 'cline' } });
    const pageId = String((await rows("SELECT id FROM pages WHERE title = 'Existing note'"))[0].id);
    const proposals = () => (existsSync(path.join(dir, 'proposals')) ? readdirSync(path.join(dir, 'proposals')).length : 0);

    await s.repos.settings.set('prefs', { mcpApproval: 'all' });
    expect((await call(s, 'rename_page', { page_id: pageId, title: 'Renamed 1' })).isError).toBe(true);
    expect(proposals()).toBe(1);

    await s.repos.settings.set('prefs', { mcpApproval: 'risky' });
    expect((await call(s, 'rename_page', { page_id: pageId, title: 'Renamed 2' })).isError).toBe(false);
    expect((await call(s, 'append_to_page', { page_id: pageId, markdown: 'Extra' })).isError).toBe(true);
    expect(proposals()).toBe(2);

    await s.repos.settings.set('prefs', { mcpApproval: 'none' });
    expect((await call(s, 'append_to_page', { page_id: pageId, markdown: 'Extra' })).isError).toBe(false);

    // Old database: only mcpAutoApprove exists.
    await s.repos.settings.set('prefs', { mcpAutoApprove: false });
    expect((await call(s, 'rename_page', { page_id: pageId, title: 'Renamed 3' })).isError).toBe(true);
    await s.repos.settings.set('prefs', { mcpAutoApprove: true });
    expect((await call(s, 'trash_page', { page_id: pageId })).isError).toBe(false);
  });

  it('refuses a file that is not a Noesis database', async () => {
    const d = new NodeDriver(dbPath);
    await d.exec('CREATE TABLE other(x)');
    await d.close();
    await expect(openSidecar({ dbPath, backupDir: null })).rejects.toThrow(/not a Noesis database/);
  });

  it('masks secrets in the entire declined proposal and keeps client input out of its filename', async () => {
    const titleValue = 'sk-' + 'a'.repeat(24);
    const clientValue = 'sk-' + 'b'.repeat(24);
    await seed(async (db) => {
      await db.exec('UPDATE pages SET title = ?', [`Existing ${titleValue}`]);
    });
    const s = await open();
    await rpc(s, 'initialize', { clientInfo: { name: `Agent ${clientValue}` } });
    const [page] = await rows('SELECT id FROM pages');
    for (const [name, args] of [
      ['rename_page', { page_id: page.id, title: 'New title' }],
      ['update_page', { page_id: page.id, title: 'Replacement', markdown: 'Draft' }],
    ] as const) {
      expect((await call(s, name, args)).isError).toBe(true);
    }
    const proposals = path.join(dir, 'proposals');
    const files = readdirSync(proposals);
    expect(files).toHaveLength(2);
    for (const file of files) {
      expect(file).not.toContain(clientValue);
      const raw = readFileSync(path.join(proposals, file), 'utf8');
      expect(raw).not.toContain(titleValue);
      expect(raw).not.toContain(clientValue);
      const proposal = JSON.parse(raw);
      expect(proposal.client).toContain('[REDACTED');
      expect(proposal.target).toContain('[REDACTED');
      expect(proposal.preview).toContain('[REDACTED');
      expect(proposal.detail.from ?? proposal.detail.titleFrom).toContain('[REDACTED');
    }
  });
});
