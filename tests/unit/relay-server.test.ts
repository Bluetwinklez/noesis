import { describe, expect, it } from 'vitest';
import { addressKey, handleChain } from '../../relay/src/handler';
import { CHAIN_REQUESTS_PER_MINUTE, CHAIN_TTL_MS, CHUNK_BYTES, EMPTY_CHAIN_TTL_MS, MAX_CHAIN_BYTES, MAX_FILE_BYTES, pathKind } from '../../relay/src/protocol';
import { changesSince, putFile, readFile } from '../../relay/src/store';
import { RELAY_URL, testRelay } from '../relay-server';

const SECRET = 'A'.repeat(43);
const OTHER = 'B'.repeat(42) + 'A';
const WORKSPACE = new TextEncoder().encode(JSON.stringify({ format: 'noesis-sync-folder', version: 2, kdf: {}, keys: {} }));
const batch = (n: number, device = 'pc-1') => `devices/${device}/ops-${String(n - 1).padStart(12, '0')}-${String(n).padStart(12, '0')}.bin`;
const DAY = 24 * 60 * 60 * 1000;

function sealed(size: number, fill = 7): Uint8Array {
  const b = new Uint8Array(size).fill(fill);
  b.set([0x4e, 0x53, 0x59, 0x32]);
  return b;
}

type Relay = ReturnType<typeof testRelay>;
const auth = (secret: string) => ({ authorization: `Bearer ${secret}` });

function put(r: Relay, path: string, bytes: Uint8Array, o: { secret?: string; size?: number; headers?: Record<string, string> } = {}) {
  return r.handle(
    new Request(`${RELAY_URL}/v1/file`, {
      method: 'PUT',
      headers: { ...auth(o.secret ?? SECRET), 'x-sync-path': path, 'x-sync-size': String(o.size ?? bytes.length), ...o.headers },
      body: bytes as BodyInit,
    }),
  );
}
const get = (r: Relay, path: string, headers: Record<string, string> = auth(SECRET)) => r.handle(new Request(RELAY_URL + path, { headers }));
const error = async (res: Response) => ({ status: res.status, error: ((await res.json()) as { error: string }).error });
const onlyChain = (r: Relay) => [...r.chains.values()][0];

async function withChain(opts?: Parameters<typeof testRelay>[0]) {
  const r = testRelay(opts);
  expect((await put(r, 'workspace.json', WORKSPACE)).status).toBe(201);
  return r;
}

describe('sync relay', () => {
  it('accepts only the paths of a sync folder', () => {
    expect(pathKind('workspace.json')).toBe('workspace');
    expect(pathKind(batch(1))).toBe('batch');
    expect(pathKind('devices/pc-1/ack.bin')).toBe('ack');
    for (const bad of [
      null, '', 'x', '/workspace.json', 'workspace.json/', 'devices', 'devices/pc-1', 'devices/../workspace.json', 'devices/a/b/ack.bin', 'devices/a.b/ack.bin',
      'devices/pc-1/ops-1-2.bin', 'devices/pc-1/ops-000000000002-000000000002.bin', 'devices/pc-1/ops-000000000003-000000000002.bin',
      `devices/${'x'.repeat(65)}/ack.bin`, 'devices/pc-1/ack.bin\n', 'devices/pc%2f1/ack.bin', 'DEVICES/pc-1/ack.bin',
    ])
      expect(pathKind(bad), String(bad)).toBeNull();
  });

  it('needs a secret, and keeps chains with different secrets apart', async () => {
    const r = await withChain();
    for (const h of [{}, { authorization: 'Bearer short' }, { authorization: `Basic ${SECRET}` }, { authorization: `Bearer ${SECRET}=` }] as Record<string, string>[]) {
      expect(await error(await get(r, '/v1/changes', h))).toEqual({ status: 401, error: 'unauthorized' });
    }
    expect((await get(r, '/v1/changes')).status).toBe(200);
    expect(await error(await get(r, '/v1/changes', auth(OTHER)))).toEqual({ status: 404, error: 'no_chain' });
    expect(await error(await put(r, batch(1), sealed(40), { secret: OTHER }))).toEqual({ status: 404, error: 'no_chain' });
    expect(await error(await r.handle(new Request(`${RELAY_URL}/v1/chain`, { method: 'DELETE', headers: auth(OTHER) })))).toEqual({ status: 404, error: 'no_chain' });
    expect((await get(r, '/v1/changes')).status).toBe(200);
  });

  it('stores nothing for a guessed chain, and never the secret itself', async () => {
    const r = await withChain();
    await get(r, '/v1/changes', auth(OTHER));
    const tables = [...r.chains.values()].map((c) => c.sql.all("SELECT name FROM sqlite_master WHERE type = 'table'").length);
    expect(tables).toEqual([3, 0]);
    expect(JSON.stringify([...onlyChain(r).sql.all('SELECT * FROM meta'), ...r.registry.all('SELECT * FROM chains')])).not.toContain(SECRET);
  });

  it('writes a batch once: the same bytes are fine, others are refused', async () => {
    const r = await withChain();
    expect((await put(r, batch(1), sealed(100))).status).toBe(201);
    expect((await put(r, batch(1), sealed(100))).status).toBe(200);
    expect(await error(await put(r, batch(1), sealed(100, 8)))).toEqual({ status: 409, error: 'exists' });
    expect(await error(await put(r, batch(1), sealed(101)))).toEqual({ status: 409, error: 'exists' });
    expect(readFile(onlyChain(r).sql, batch(1))).toEqual(sealed(100));
    // A second write of the same bytes is not a change for the other devices.
    expect(changesSince(onlyChain(r).sql, 0).rev).toBe(2);
  });

  it('lets workspace.json be created once and ack.bin change', async () => {
    const r = await withChain();
    expect((await put(r, 'workspace.json', WORKSPACE)).status).toBe(200);
    const other = new TextEncoder().encode(JSON.stringify({ format: 'noesis-sync-folder', version: 2, kdf: {}, keys: { data: 'x' } }));
    expect(await error(await put(r, 'workspace.json', other))).toEqual({ status: 409, error: 'exists' });
    expect((await put(r, 'devices/pc-1/ack.bin', sealed(50))).status).toBe(201);
    expect((await put(r, 'devices/pc-1/ack.bin', sealed(60, 9))).status).toBe(201);
    const { sql } = onlyChain(r);
    expect(readFile(sql, 'devices/pc-1/ack.bin')).toEqual(sealed(60, 9));
    expect(sql.all('SELECT COUNT(*) AS n FROM chunks')).toMatchObject([{ n: 2 }]);
    expect(sql.all("SELECT value FROM meta WHERE key = 'bytes'")).toMatchObject([{ value: WORKSPACE.length + 60 }]);
  });

  it('keeps large files in pieces and returns them whole', async () => {
    const r = await withChain();
    const big = sealed(2 * CHUNK_BYTES + 123);
    for (let i = 4; i < big.length; i++) big[i] = (i * 31) % 251;
    await put(r, batch(1), big);
    const { sql } = onlyChain(r);
    expect(sql.all<{ n: number }>('SELECT length(bytes) AS n FROM chunks WHERE id >= 2048 ORDER BY id').map((x) => Number(x.n))).toEqual([CHUNK_BYTES, CHUNK_BYTES, 123]);
    expect(Buffer.compare(readFile(sql, batch(1))!, big)).toBe(0);
    expect((await put(r, batch(1), big)).status).toBe(200);
  });

  it('refuses half an upload, unsealed content and files over the limit', async () => {
    const r = await withChain();
    expect(await error(await put(r, batch(1), sealed(90), { size: 100 }))).toEqual({ status: 400, error: 'bad_request' });
    expect(await error(await put(r, batch(1), new TextEncoder().encode('{"ops":[{"value":"my readable note"}]}')))).toEqual({ status: 400, error: 'bad_request' });
    expect(await error(await put(r, batch(1), sealed(40), { size: MAX_FILE_BYTES + 1 }))).toEqual({ status: 413, error: 'too_large' });
    // A body longer than announced is not read to its end.
    expect(await error(await put(r, 'devices/pc-1/ack.bin', sealed(70 * 1024), { size: 100 }))).toEqual({ status: 413, error: 'too_large' });
    expect(await error(await put(r, 'devices/x/../ack.bin', sealed(40)))).toEqual({ status: 400, error: 'bad_request' });
    const broken = new ReadableStream({
      start(c) {
        c.enqueue(sealed(50));
        c.error(new Error('connection lost'));
      },
    });
    const res = await r.handle(
      new Request(`${RELAY_URL}/v1/file`, { method: 'PUT', headers: { ...auth(SECRET), 'x-sync-path': batch(1), 'x-sync-size': '100' }, body: broken, duplex: 'half' } as RequestInit),
    );
    expect(res.status).toBe(500);
    expect(changesSince(onlyChain(r).sql, 1).files).toEqual([]);
  });

  it('stops at the space of a chain without harming what is there', async () => {
    const r = await withChain();
    const { sql } = onlyChain(r);
    await put(r, batch(1), sealed(1000));
    sql.all("UPDATE meta SET value = ? WHERE key = 'bytes'", MAX_CHAIN_BYTES - 50);
    expect(putFile(sql, 'batch', batch(2), sealed(51))).toEqual({ error: 'chain_full' });
    expect(await error(await put(r, batch(2), sealed(51)))).toEqual({ status: 507, error: 'chain_full' });
    expect((await put(r, batch(2), sealed(50))).status).toBe(201);
    expect(readFile(sql, batch(1))).toEqual(sealed(1000));
  });

  it('takes a limited number of chains, or none when closed, and gives places back', async () => {
    const r = await withChain({ maxChains: 1 });
    expect(await error(await put(r, 'workspace.json', WORKSPACE, { secret: OTHER }))).toEqual({ status: 507, error: 'relay_full' });
    expect((await put(r, batch(1), sealed(40))).status).toBe(201);
    expect((await r.handle(new Request(`${RELAY_URL}/v1/chain`, { method: 'DELETE', headers: auth(SECRET) }))).status).toBe(200);
    expect(await error(await get(r, '/v1/changes'))).toEqual({ status: 404, error: 'no_chain' });
    expect((await put(r, 'workspace.json', WORKSPACE, { secret: OTHER })).status).toBe(201);
    r.closed = true;
    expect(await error(await put(r, 'workspace.json', WORKSPACE))).toEqual({ status: 403, error: 'closed' });
    expect((await put(r, batch(1), sealed(40), { secret: OTHER })).status).toBe(201);
  });

  it('lists changes by a counter, in pages, without using a clock', async () => {
    const r = await withChain();
    const { sql } = onlyChain(r);
    for (let i = 1; i <= 1005; i++) putFile(sql, 'batch', batch(i), sealed(32));
    r.now -= 400 * DAY; // a clock that jumps back changes nothing
    const first = (await (await get(r, '/v1/changes?since=1')).json()) as ReturnType<typeof changesSince>;
    expect(first).toMatchObject({ rev: 1006, more: true });
    expect(first.files).toHaveLength(1000);
    const second = (await (await get(r, `/v1/changes?since=${first.files[999].rev}`)).json()) as ReturnType<typeof changesSince>;
    expect(second.more).toBe(false);
    expect(second.files.map((f) => f.path)).toEqual([1001, 1002, 1003, 1004, 1005].map((n) => batch(n)));
    expect(await (await get(r, '/v1/changes?since=1006')).json()).toEqual({ rev: 1006, files: [], more: false });
    expect((await get(r, '/v1/changes?since=-1')).status).toBe(400);
  });

  it('removes a chain only after a year without any use, and an empty one after a week', async () => {
    const r = await withChain();
    await r.passTime(EMPTY_CHAIN_TTL_MS + 1);
    expect((await get(r, '/v1/changes')).status).toBe(404);
    expect(r.registry.all('SELECT * FROM chains')).toEqual([]);

    await put(r, 'workspace.json', WORKSPACE);
    await put(r, batch(1), sealed(40));
    await r.passTime(CHAIN_TTL_MS - DAY);
    expect((await get(r, '/v1/changes')).status).toBe(200); // reading counts as use
    await r.passTime(CHAIN_TTL_MS - DAY);
    expect((await get(r, '/v1/changes')).status).toBe(200);
    await r.passTime(CHAIN_TTL_MS + DAY);
    expect((await get(r, '/v1/changes')).status).toBe(404);
  });

  it('slows down one address, one chain, and the making of chains', async () => {
    const r = await withChain();
    const seen: string[] = [];
    r.allow = async (address, kind) => {
      seen.push(`${kind} ${address}`);
      return kind !== 'create';
    };
    const res = await put(r, 'workspace.json', WORKSPACE, { secret: OTHER, headers: { 'cf-connecting-ip': '203.0.113.9' } });
    expect(res.headers.get('retry-after')).toBe('20');
    expect(await error(res)).toEqual({ status: 429, error: 'slow_down' });
    expect(seen).toEqual(['any 203.0.113.9', 'create 203.0.113.9']);
    r.allow = undefined;
    const c = onlyChain(r);
    c.rate = { minute: Math.floor(r.now / 60_000), count: CHAIN_REQUESTS_PER_MINUTE };
    expect((await get(r, '/v1/changes')).status).toBe(429);
    r.now += 60_000;
    expect((await get(r, '/v1/changes')).status).toBe(200);
  });

  it('counts an IPv6 customer by network, not by single address', () => {
    expect(addressKey('203.0.113.9')).toBe('203.0.113.9');
    expect(addressKey('2001:db8:1:2:aaaa::1')).toBe('2001:db8:1:2');
    expect(addressKey('2001:0DB8:1:2::9')).toBe('2001:db8:1:2');
    expect(addressKey('2001:db8::1')).toBe('2001:db8:0:0');
    expect(addressKey('::1')).toBe('0:0:0:0');
  });

  it('answers the app’s web views and no other web page', async () => {
    const r = await withChain();
    for (const origin of ['tauri://localhost', 'http://tauri.localhost']) {
      const pre = await r.handle(new Request(`${RELAY_URL}/v1/file`, { method: 'OPTIONS', headers: { origin } }));
      expect(pre.status).toBe(204);
      expect(pre.headers.get('access-control-allow-origin')).toBe(origin);
      expect(pre.headers.get('access-control-allow-headers')).toContain('x-sync-path');
    }
    const res = await get(r, '/v1/changes', { ...auth(SECRET), origin: 'https://evil.example' });
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
    expect(await error(res)).toEqual({ status: 403, error: 'origin' });
    expect((await get(r, '/v1/changes')).headers.get('cache-control')).toBe('no-store');
    expect((await r.handle(new Request('http://relay.example.test/v1/changes', { headers: auth(SECRET) }))).status).toBe(400);
  });

  it('says it is up without a secret, and knows no other address', async () => {
    const r = testRelay();
    expect(await (await get(r, '/v1/health', {})).json()).toEqual({ service: 'noesis-sync-relay', version: 1 });
    expect((await get(r, '/v1/other')).status).toBe(404);
    expect((await get(r, '/')).status).toBe(404);
  });

  it('does not trust the path again inside the chain object', async () => {
    const r = await withChain();
    const direct = new Request(`${RELAY_URL}/v1/file`, { method: 'PUT', headers: { 'x-chain': 'x', 'x-sync-path': '../x', 'x-sync-size': '40' }, body: sealed(40) as BodyInit });
    expect((await handleChain(direct, onlyChain(r))).status).toBe(400);
  });
});
