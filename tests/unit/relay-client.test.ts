import { describe, expect, it } from 'vitest';
import type { Repos } from '../../src/core/store';
import { enableSync, exportBatch, syncStatus } from '../../src/core/sync/engine';
import { createSyncFolder, openSyncFolder, pullChanges, pushChanges, SyncFileExistsError, syncWithFolder, WrongSyncCodeError, type SyncFolderSession } from '../../src/core/sync/folder';
import type { FetchLike } from '../../src/core/sync/onedrive';
import { parseRelayUrl, relayBackoffMs, RelayError, relayFolderIO, relayIdentity } from '../../src/core/sync/relay';
import { generateSyncCode, syncCodeToBytes } from '../../src/core/sync/syncCode';
import { MAX_CHAIN_BYTES } from '../../relay/src/protocol';
import { memoryStore } from '../helpers';
import { RELAY_URL, testRelay } from '../relay-server';

const CODE = 'hamster diagram private dutch cause delay private meat slide toddler razor book happy fancy gospel tennis maple dilemma loan word shrug inflict delay length';
type Relay = ReturnType<typeof testRelay>;

async function folder(r: Relay, code = CODE, fetch: FetchLike = r.fetch, sleep = async () => {}) {
  return relayFolderIO({ url: RELAY_URL, secret: (await relayIdentity(code)).secret, fetch, sleep });
}
async function device(name: string): Promise<Repos> {
  const repos = await memoryStore();
  await enableSync(repos.db, { deviceName: name });
  return repos;
}
async function newPage(r: Repos, title: string) {
  const ws = (await r.db.get<{ id: string }>('SELECT id FROM workspaces LIMIT 1')) ?? (await r.workspaces.create('Main'));
  return r.pages.create({ workspaceId: ws.id, title });
}
const titles = async (r: Repos) => (await r.db.all<{ title: string }>('SELECT title FROM pages WHERE deleted_at IS NULL ORDER BY title')).map((x) => x.title);

/** One round as the app runs it: look for new files, then sync. */
async function round(r: Repos, s: SyncFolderSession) {
  await (s.io as Awaited<ReturnType<typeof folder>>).refresh();
  return syncWithFolder(r.db, s);
}
const codeOf = (p: Promise<unknown>) => p.then(() => 'ok', (e: unknown) => (e instanceof RelayError ? e.code : e));

describe('sync over the relay', () => {
  it('derives a sign-in secret apart from the encryption key, the same on every device', async () => {
    const a = await relayIdentity(CODE);
    expect(await relayIdentity(CODE.toUpperCase())).toEqual(a);
    expect(a.secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(a.chain).toMatch(/^[0-9a-f]{64}$/);
    expect(a.chain).not.toBe((await relayIdentity(await generateSyncCode())).chain);
    const seed = Buffer.from(await syncCodeToBytes(CODE));
    expect(a.secret).not.toBe(seed.toString('base64url'));
  });

  it('refuses a workspace.json whose key label would turn the sign-in secret into the notes key', async () => {
    const r = testRelay();
    const io = await folder(r);
    await createSyncFolder(io, CODE);
    const { secret } = await relayIdentity(CODE);
    // A hostile server knows the secret. It wraps a data key of its own with it and names the secret's label.
    const wrap = await crypto.subtle.importKey('raw', Buffer.from(secret, 'base64url'), 'AES-GCM', false, ['encrypt']);
    const iv = new Uint8Array(12);
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: new TextEncoder().encode('workspace.json#data') }, wrap, new Uint8Array(32)));
    const data = Buffer.concat([Buffer.from('NSY2'), iv, ct]).toString('base64');
    const forged = { format: 'noesis-sync-folder', version: 2, kdf: { name: 'HKDF-SHA256', salt: Buffer.alloc(32).toString('base64'), info: 'noesis-sync-relay sign-in v1' }, keys: { data } };
    const hostile = { ...io, read: async () => new TextEncoder().encode(JSON.stringify(forged)) };
    await expect(openSyncFolder(hostile, { code: CODE })).rejects.toThrow(/damaged/);
    // With the right label the same wrapping does not open.
    forged.kdf.info = 'noesis-sync-folder code key v2';
    await expect(openSyncFolder(hostile, { code: CODE })).rejects.toBeInstanceOf(WrongSyncCodeError);
  });

  it('brings a phone and a PC together with nothing but the code', async () => {
    const r = testRelay();
    const pc = await device('Desk');
    const phone = await device('Phone');
    await newPage(pc, 'Secret recipe');
    const a = await createSyncFolder(await folder(r), CODE);
    await round(pc, a);
    const b = await openSyncFolder(await folder(r), { code: CODE });
    expect((await round(phone, b)).pull.unreadable).toEqual([]);
    expect(await titles(phone)).toContain('Secret recipe');
    // Both edit without seeing each other, then meet.
    await newPage(phone, 'From the phone');
    await newPage(pc, 'From the PC');
    for (let i = 0; i < 2; i++) {
      await round(phone, b);
      await round(pc, a);
    }
    await round(phone, b);
    expect(await titles(phone)).toEqual(await titles(pc));
    expect(await titles(pc)).toEqual(expect.arrayContaining(['From the PC', 'From the phone', 'Secret recipe']));
    expect((await syncStatus(pc.db)).peers.map((p) => p.name)).toEqual(['Phone']);

    // The server holds nothing readable, and the addresses it is called by name no file or secret.
    const { sql } = [...r.chains.values()][0];
    for (const { bytes } of sql.all<{ bytes: Uint8Array }>('SELECT bytes FROM chunks')) {
      const text = new TextDecoder().decode(bytes);
      for (const word of ['Secret recipe', 'Desk', 'hamster']) expect(text).not.toContain(word);
    }
    for (const q of r.requests) expect(q.url).toMatch(/^https:\/\/relay\.example\.test\/v1\/(file|read|chain|changes\?since=\d+)$/);
  });

  it('asks one small question when nothing is new', async () => {
    const r = testRelay();
    const pc = await device('Desk');
    const s = await createSyncFolder(await folder(r), CODE);
    await newPage(pc, 'One');
    await round(pc, s);
    await (s.io as Awaited<ReturnType<typeof folder>>).refresh();
    r.requests.length = 0;
    expect(await (s.io as Awaited<ReturnType<typeof folder>>).refresh()).toBe(false);
    await round(pc, s);
    expect(r.requests.map((q) => q.method)).toEqual(['GET', 'GET']);
  });

  it('finds nothing with another code, and makes no chain by looking', async () => {
    const r = testRelay();
    await createSyncFolder(await folder(r), CODE);
    const wrong = await generateSyncCode();
    const io = await folder(r, wrong);
    expect(await io.read('workspace.json')).toBeNull();
    await expect(openSyncFolder(io, { code: wrong })).rejects.toThrow(/no Noesis data/);
    expect(await codeOf(io.refresh())).toBe('no_chain');
    expect(r.registry.all('SELECT * FROM chains')).toHaveLength(1);
  });

  it('lets one of two devices make the chain when both try at once', async () => {
    const r = testRelay();
    const made = await Promise.allSettled([createSyncFolder(await folder(r), CODE), createSyncFolder(await folder(r), CODE)]);
    expect(made.map((m) => m.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect((made.find((m) => m.status === 'rejected') as PromiseRejectedResult).reason).toBeInstanceOf(SyncFileExistsError);
    // The one that lost joins, and both share one key.
    const winner = (made.find((m) => m.status === 'fulfilled') as PromiseFulfilledResult<SyncFolderSession>).value;
    const pc = await device('Desk');
    const phone = await device('Phone');
    await newPage(pc, 'Shared');
    await round(pc, winner);
    await round(phone, await openSyncFolder(await folder(r), { code: CODE }));
    expect(await titles(phone)).toContain('Shared');
  });

  it('skips a tampered file, keeps the notes, and merges once the real one is back', async () => {
    const r = testRelay();
    const pc = await device('Desk');
    const phone = await device('Phone');
    await newPage(phone, 'Mine');
    const a = await createSyncFolder(await folder(r), CODE);
    await newPage(pc, 'Real');
    await round(pc, a);
    const { sql } = [...r.chains.values()][0];
    const [row] = sql.all<{ id: number; bytes: Uint8Array }>('SELECT id, bytes FROM chunks WHERE id >= 2048 ORDER BY id LIMIT 1');
    const bad = row.bytes.slice();
    bad[bad.length - 1] ^= 1;
    sql.all('UPDATE chunks SET bytes = ? WHERE id = ?', bad, row.id);
    const b = await openSyncFolder(await folder(r), { code: CODE });
    const first = await round(phone, b);
    expect(first.pull.unreadable).toHaveLength(1);
    expect(first.pull.batches).toBe(0);
    expect(await titles(phone)).toEqual(['Mine']);
    sql.all('UPDATE chunks SET bytes = ? WHERE id = ?', row.bytes, row.id);
    expect((await round(phone, b)).pull.unreadable).toEqual([]);
    expect(await titles(phone)).toEqual(expect.arrayContaining(['Mine', 'Real']));
  });

  it('sends a change again after an upload broke off, before or after it arrived', async () => {
    const r = testRelay();
    let mode: 'ok' | 'lost' | 'answer-lost' = 'ok';
    const flaky: FetchLike = async (url, init) => {
      if (mode === 'lost' && init?.method === 'PUT') throw new TypeError('Failed to fetch');
      const res = await r.fetch(url, init);
      if (mode === 'answer-lost' && init?.method === 'PUT') throw new TypeError('Failed to fetch');
      return res;
    };
    const pc = await device('Desk');
    const s = await createSyncFolder(await folder(r, CODE, flaky), CODE);
    await newPage(pc, 'Kept');
    const batches = () => [...r.chains.values()][0].sql.all("SELECT path FROM files WHERE path LIKE '%/ops-%'").length;
    mode = 'lost';
    expect(await codeOf(pushChanges(pc.db, s))).toBe('offline');
    expect(batches()).toBe(0);
    mode = 'answer-lost';
    expect(await codeOf(pushChanges(pc.db, s))).toBe('offline');
    expect(batches()).toBe(1);
    expect((await syncStatus(pc.db)).pending).toBeGreaterThan(0);
    // The retry seals the same changes with other bytes; the server refuses them, and that is fine.
    mode = 'ok';
    expect(await pushChanges(pc.db, s)).toBe(1);
    expect(batches()).toBe(1);
    expect((await syncStatus(pc.db)).pending).toBe(0);
    const phone = await device('Phone');
    await round(phone, await openSyncFolder(await folder(r), { code: CODE }));
    expect(await titles(phone)).toContain('Kept');
  });

  it('does not take another device’s file for its own when both use one identity', async () => {
    const r = testRelay();
    const pc = await device('Desk');
    const s = await createSyncFolder(await folder(r), CODE);
    await newPage(pc, 'One');
    const copy = await device('Copy');
    const { device: id } = await syncStatus(pc.db);
    await copy.db.run("UPDATE sync_meta SET value = ? WHERE key = 'device'", [id]);
    await newPage(copy, 'Two');
    // Same number of changes, so both batches get the same name.
    const mine = await exportBatch(pc.db);
    const theirs = await exportBatch(copy.db);
    expect(theirs!.seqTo).toBe(mine!.seqTo);
    await pushChanges(pc.db, s);
    await expect(pushChanges(copy.db, await openSyncFolder(await folder(r), { code: CODE }))).rejects.toThrow(/same sync identity/);
    expect((await syncStatus(copy.db)).pending).toBeGreaterThan(0);
  });

  it('keeps changes on the device when the chain is full, and a new chain takes them', async () => {
    const r = testRelay();
    const pc = await device('Desk');
    const s = await createSyncFolder(await folder(r), CODE);
    [...r.chains.values()][0].sql.all("UPDATE meta SET value = ? WHERE key = 'bytes'", MAX_CHAIN_BYTES);
    await newPage(pc, 'No room');
    expect(await codeOf(pushChanges(pc.db, s))).toBe('chain_full');
    expect((await syncStatus(pc.db)).pending).toBeGreaterThan(0);
    const code2 = await generateSyncCode();
    await pushChanges(pc.db, await createSyncFolder(await folder(r, code2), code2));
    expect((await syncStatus(pc.db)).pending).toBe(0);
  });

  it('splits many changes over several batches', async () => {
    const pc = await device('Desk');
    for (let i = 0; i < 6; i++) await newPage(pc, `Page ${i} ${'x'.repeat(500)}`);
    const whole = await syncStatus(pc.db);
    const first = await exportBatch(pc.db, undefined, 1500);
    expect(first!.ops.length).toBeGreaterThan(0);
    expect(first!.ops.length).toBeLessThan(whole.pending);
    // Unconfirmed, the same batch comes back whatever the limit.
    expect(await exportBatch(pc.db)).toEqual(first);
    const tiny = await device('Tiny');
    await newPage(tiny, 'y'.repeat(5000));
    expect((await exportBatch(tiny.db, undefined, 1))!.ops).toHaveLength(1);

    const r = testRelay();
    const s = await createSyncFolder({ ...(await folder(r)), batchChars: 1500 }, CODE);
    expect(await pushChanges(pc.db, s)).toBeGreaterThan(2);
    const phone = await device('Phone');
    const b = await openSyncFolder(await folder(r), { code: CODE });
    expect((await pullChanges(phone.db, b)).unreadable).toEqual([]);
    expect(await titles(phone)).toEqual(await titles(pc));
  });

  it('waits when told to, gives up after three tries, and tells offline from trouble', async () => {
    const r = testRelay();
    await createSyncFolder(await folder(r), CODE);
    const waits: number[] = [];
    let answers: (() => Response)[] = [];
    const io = await folder(r, CODE, async (url, init) => answers.shift()?.() ?? r.fetch(url, init), async (ms?: number) => void waits.push(ms!));
    const slow = (after?: string) => () => new Response('{"error":"slow_down"}', { status: 429, headers: after ? { 'retry-after': after } : {} });
    answers = [slow('7'), slow()];
    expect(await io.refresh()).toBe(true);
    expect(waits).toEqual([7000, 2000]);
    answers = [slow('900'), slow('1'), slow('1'), slow('1')];
    expect(await codeOf(io.refresh())).toBe('busy');
    expect(waits.slice(2)).toEqual([30_000, 1000, 1000]);
    answers = [() => new Response('<html>Worker threw</html>', { status: 500 })];
    expect(await codeOf(io.refresh())).toBe('server');
    answers = [() => new Response('<html>hotel wifi</html>', { status: 200 })];
    expect(await codeOf(io.refresh())).toBe('server');
    // The Tauri plugin rejects with plain text that names the address; it does not reach the message.
    const down = await folder(r, CODE, () => Promise.reject('error sending request for url (https://relay.example.test/v1/changes)'));
    await expect(down.refresh()).rejects.toMatchObject({ code: 'offline', message: 'The sync server could not be reached.' });
  });

  it('deletes the chain for everyone, twice without complaint', async () => {
    const r = testRelay();
    const pc = await device('Desk');
    await newPage(pc, 'Stays here');
    const io = await folder(r);
    const s = await createSyncFolder(io, CODE);
    await round(pc, s);
    const other = await folder(r);
    await other.refresh();
    await io.deleteChain();
    await io.deleteChain();
    expect(await codeOf(other.refresh())).toBe('no_chain');
    expect(await codeOf(other.write('devices/x/ack.bin', new Uint8Array([0x4e, 0x53, 0x59, 0x32, ...new Uint8Array(40)])))).toBe('no_chain');
    expect(await titles(pc)).toContain('Stays here');
  });

  it('takes only a plain https address from the build', () => {
    expect(parseRelayUrl(' https://noesis-sync-relay.me.workers.dev/ ')).toBe('https://noesis-sync-relay.me.workers.dev');
    expect(parseRelayUrl('http://localhost:8787')).toBe('http://localhost:8787');
    for (const bad of [undefined, '', 'relay.example', 'http://relay.example', 'https://user:pw@relay.example', 'https://relay.example/path', 'https://relay.example/?x=1', 'javascript:alert(1)']) expect(parseRelayUrl(bad), String(bad)).toBeNull();
  });

  it('backs off after failures, up to half an hour', () => {
    expect([0, 1, 2, 3, 6, 50].map((n) => relayBackoffMs(n) / 60_000)).toEqual([0, 1, 2, 4, 30, 30]);
  });
});
