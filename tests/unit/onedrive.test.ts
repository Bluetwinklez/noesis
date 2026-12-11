import { describe, expect, it } from 'vitest';
import type { Repos } from '../../src/core/store';
import { enableSync } from '../../src/core/sync/engine';
import { createSyncFolder, memoryFolder, openSyncFolder, syncWithFolder } from '../../src/core/sync/folder';
import {
  findSyncFolders,
  GRAPH,
  graphFolderIO,
  OneDriveAuthError,
  OneDriveSession,
  startDeviceCode,
  UPLOAD_CHUNK,
  waitForDeviceCode,
  type OneDriveConfig,
  type OneDriveTokens,
} from '../../src/core/sync/onedrive';
import { memoryStore } from '../helpers';

const CODE = 'hamster diagram private dutch cause delay private meat slide toddler razor book happy fancy gospel tennis maple dilemma loan word shrug inflict delay length';
const CONFIG: OneDriveConfig = { clientId: 'client-123', tenant: 'common' };
const FOLDER = 'folder-1';
const LOGIN = 'https://login.microsoftonline.com/common/oauth2/v2.0';

interface Call {
  method: string;
  url: string;
  auth: string | null;
}

/**
 * A small stand-in for Microsoft's sign-in and Graph endpoints. The sync folder's files are a
 * Map of relative path to bytes, the same shape `memoryFolder` uses, so a "PC" can share it.
 */
function fakeMicrosoft(opts: { pendingPolls?: number; declined?: boolean; autoParents?: boolean; pageSize?: number } = {}) {
  const files = new Map<string, Uint8Array>();
  const folders = new Set<string>();
  const calls: Call[] = [];
  const uploads = new Map<string, { path: string; parts: Uint8Array[] }>();
  let pending = opts.pendingPolls ?? 0;
  let issued = 0;
  let valid = new Set<string>();
  let refresh = '';
  let throttleNext = 0;
  const pageSize = opts.pageSize ?? 1000;

  const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
  const tokens = () => {
    issued++;
    const access = `access-${issued}`;
    refresh = `refresh-${issued}`;
    valid = new Set([access]);
    return json(200, { access_token: access, refresh_token: refresh, expires_in: 3600, token_type: 'Bearer' });
  };
  const hasParents = (path: string) => {
    const parts = path.split('/').slice(0, -1);
    return parts.every((_, i) => folders.has(parts.slice(0, i + 1).join('/')));
  };
  const addParents = (path: string) => {
    const parts = path.split('/').slice(0, -1);
    parts.forEach((_, i) => folders.add(parts.slice(0, i + 1).join('/')));
  };
  const children = (dir: string) => {
    const prefix = dir ? `${dir}/` : '';
    const names = new Set<string>();
    for (const p of [...files.keys(), ...folders]) if (p.startsWith(prefix) && p.length > prefix.length) names.add(p.slice(prefix.length).split('/')[0]);
    return [...names].sort();
  };
  const dirExists = (dir: string) => !dir || folders.has(dir) || [...files.keys()].some((p) => p.startsWith(`${dir}/`));

  async function fetch(url: string, init: RequestInit = {}): Promise<Response> {
    const method = (init.method ?? 'GET').toUpperCase();
    const auth = new Headers(init.headers).get('authorization');
    calls.push({ method, url, auth });
    const body = init.body;

    if (url === `${LOGIN}/devicecode`) {
      return json(200, {
        device_code: 'dev-code',
        user_code: 'ABCD-EFGH',
        verification_uri: 'https://microsoft.com/devicelogin',
        interval: 5,
        expires_in: 900,
        message: 'Go sign in',
      });
    }
    if (url === `${LOGIN}/token`) {
      const form = new URLSearchParams(String(body));
      if (form.get('grant_type') === 'refresh_token')
        return form.get('refresh_token') === refresh ? tokens() : json(400, { error: 'invalid_grant', error_description: 'The refresh token is no longer valid.' });
      if (opts.declined) return json(400, { error: 'authorization_declined', error_description: 'The user declined.' });
      if (pending > 0) {
        pending--;
        return json(400, { error: pending === 0 ? 'slow_down' : 'authorization_pending' });
      }
      return tokens();
    }

    if (url.startsWith('https://upload.example/')) {
      if (auth) return json(400, { error: { code: 'invalidRequest', message: 'No token on upload URLs' } });
      const u = uploads.get(url)!;
      const bytes = new Uint8Array(body as Uint8Array);
      u.parts.push(bytes);
      const range = new Headers(init.headers).get('content-range')!;
      const [, end, total] = /bytes \d+-(\d+)\/(\d+)/.exec(range)!.map(Number);
      if (end + 1 < total) return json(202, { nextExpectedRanges: [`${end + 1}-`] });
      const all = new Uint8Array(total);
      let at = 0;
      for (const p of u.parts) {
        all.set(p, at);
        at += p.length;
      }
      files.set(u.path, all);
      addParents(u.path);
      return json(201, { id: 'x', name: u.path.split('/').pop() });
    }

    if (!url.startsWith(GRAPH)) return json(404, {});
    if (!auth || !valid.has(auth.replace(/^Bearer /, ''))) return json(401, { error: { code: 'InvalidAuthenticationToken', message: 'Access token has expired.' } });
    if (throttleNext > 0) {
      throttleNext--;
      return json(429, { error: { code: 'activityLimitReached', message: 'Slow down' } }, { 'retry-after': '2' });
    }
    const rest = url.slice(GRAPH.length).split('?')[0];
    const query = new URL(url).searchParams;

    if (rest === `/me/drive/root:/${encodeURIComponent('Noesis Sync')}`)
      return json(200, { id: FOLDER, name: 'Noesis Sync', folder: {}, parentReference: { path: '/drive/root:' } });
    if (rest.startsWith(`/me/drive/root/search(`)) {
      const page = query.get('page');
      if (!page)
        return json(200, {
          value: [
            { id: 'folder-2', name: 'Noesis Sync', folder: {}, parentReference: { path: '/drive/root:/Documents/Old%20PC' } },
            { id: 'file-9', name: 'Noesis Sync', file: {}, parentReference: { path: '/drive/root:' } },
          ],
          '@odata.nextLink': `${GRAPH}/me/drive/root/search(q='x')?page=2`,
        });
      return json(200, {
        value: [
          { id: FOLDER, name: 'Noesis Sync', folder: {}, parentReference: { path: '/drive/root:' } },
          { id: 'n', name: 'Noesis Sync old', folder: {} },
        ],
      });
    }

    const base = `/me/drive/items/${FOLDER}`;
    if (!rest.startsWith(base)) return json(404, { error: { code: 'itemNotFound', message: 'Not found' } });
    const tail = rest.slice(base.length);
    let path = '';
    let action = tail;
    const m = /^:\/(.+):(\/.*)$/.exec(tail);
    if (m) {
      path = m[1].split('/').map(decodeURIComponent).join('/');
      action = m[2];
    }

    if (action === '/children' && method === 'GET') {
      if (!dirExists(path)) return json(404, { error: { code: 'itemNotFound', message: 'Not found' } });
      const names = children(path);
      const skip = Number(query.get('skip') ?? 0);
      const next = skip + pageSize < names.length ? `${GRAPH}${base}${m ? `:/${m[1]}:` : ''}/children?skip=${skip + pageSize}` : undefined;
      return json(200, { value: names.slice(skip, skip + pageSize).map((name) => ({ name })), ...(next ? { '@odata.nextLink': next } : {}) });
    }
    if (action === '/children' && method === 'POST') {
      const { name } = JSON.parse(String(body)) as { name: string };
      const full = path ? `${path}/${name}` : name;
      if (folders.has(full)) return json(409, { error: { code: 'nameAlreadyExists', message: 'Exists' } });
      if (path && !folders.has(path)) return json(404, { error: { code: 'itemNotFound', message: 'Not found' } });
      folders.add(full);
      return json(201, { id: `f-${full}`, name, folder: {} });
    }
    if (action === '/content' && method === 'GET') {
      const f = files.get(path);
      return f ? new Response(f.slice() as BodyInit, { status: 200 }) : json(404, { error: { code: 'itemNotFound', message: 'Not found' } });
    }
    if (action === '/content' && method === 'PUT') {
      if (!opts.autoParents && !hasParents(path)) return json(404, { error: { code: 'itemNotFound', message: 'Parent missing' } });
      addParents(path);
      files.set(path, new Uint8Array(body as Uint8Array));
      return json(201, { id: 'x', name: path.split('/').pop() });
    }
    if (action === '/createUploadSession' && method === 'POST') {
      if (!opts.autoParents && !hasParents(path)) return json(404, { error: { code: 'itemNotFound', message: 'Parent missing' } });
      const uploadUrl = `https://upload.example/${uploads.size + 1}`;
      uploads.set(uploadUrl, { path, parts: [] });
      return json(200, { uploadUrl });
    }
    return json(400, { error: { code: 'invalidRequest', message: `Unhandled ${method} ${rest}` } });
  }

  return {
    files,
    folders,
    calls,
    fetch,
    expireAccess: () => (valid = new Set()),
    throttle: (n: number) => (throttleNext = n),
    get refresh() {
      return refresh;
    },
  };
}

type Fake = ReturnType<typeof fakeMicrosoft>;

async function signedIn(fake: Fake, saved: OneDriveTokens[] = [], sleeps: number[] = []) {
  const prompt = await startDeviceCode(CONFIG, fake.fetch);
  const tokens = await waitForDeviceCode(CONFIG, prompt, fake.fetch, { sleep: async () => undefined });
  return new OneDriveSession({
    config: CONFIG,
    tokens,
    fetch: fake.fetch,
    save: async (t) => void saved.push(t),
    sleep: async (ms) => void sleeps.push(ms),
  });
}

async function device(name: string): Promise<Repos> {
  const repos = await memoryStore();
  await enableSync(repos.db, { deviceName: name });
  return repos;
}

async function titles(r: Repos) {
  return (await r.db.all<{ title: string }>('SELECT title FROM pages WHERE deleted_at IS NULL ORDER BY title')).map((x) => x.title);
}

async function newPage(r: Repos, title: string) {
  const ws = (await r.db.get<{ id: string }>('SELECT id FROM workspaces LIMIT 1')) ?? (await r.workspaces.create('Main'));
  return r.pages.create({ workspaceId: ws.id, title });
}

describe('OneDrive sign-in (device code)', () => {
  it('shows a code, polls while the user signs in and backs off when asked', async () => {
    const fake = fakeMicrosoft({ pendingPolls: 3 });
    const prompt = await startDeviceCode(CONFIG, fake.fetch, 1_000);
    expect(prompt).toMatchObject({ userCode: 'ABCD-EFGH', verificationUri: 'https://microsoft.com/devicelogin', interval: 5 });
    expect(prompt.expiresAt).toBe(1_000 + 900_000);
    const sleeps: number[] = [];
    const tokens = await waitForDeviceCode(CONFIG, prompt, fake.fetch, { sleep: async (ms) => void sleeps.push(ms), now: () => 2_000 });
    // Two "pending" polls, then "slow_down" adds five seconds before the poll that succeeds.
    expect(sleeps).toEqual([5_000, 5_000, 5_000, 10_000]);
    expect(tokens.accessToken).toBe('access-1');
    expect(tokens.refreshToken).toBe('refresh-1');
    const deviceCall = fake.calls[0];
    expect(deviceCall.url).toBe(`${LOGIN}/devicecode`);
  });

  it('reports a declined sign-in, an expired code and a cancel as errors', async () => {
    const declined = fakeMicrosoft({ declined: true });
    const prompt = await startDeviceCode(CONFIG, declined.fetch);
    await expect(waitForDeviceCode(CONFIG, prompt, declined.fetch, { sleep: async () => undefined })).rejects.toMatchObject({ code: 'authorization_declined' });

    const slow = fakeMicrosoft({ pendingPolls: 1000 });
    const p2 = await startDeviceCode(CONFIG, slow.fetch, 0);
    let clock = 0;
    await expect(
      waitForDeviceCode(CONFIG, p2, slow.fetch, {
        sleep: async (ms) => void (clock += ms),
        now: () => clock,
      }),
    ).rejects.toMatchObject({ code: 'expired_token' });

    const controller = new AbortController();
    controller.abort();
    await expect(waitForDeviceCode(CONFIG, p2, slow.fetch, { signal: controller.signal, sleep: async () => undefined })).rejects.toBeInstanceOf(OneDriveAuthError);
  });

  it('refreshes an expired access token once, saves the new tokens and asks for a new sign-in when the refresh token is gone', async () => {
    const fake = fakeMicrosoft();
    const saved: OneDriveTokens[] = [];
    const s = await signedIn(fake, saved);
    const io = graphFolderIO(s, FOLDER);
    await io.write('workspace.json', new TextEncoder().encode('{}'));
    fake.expireAccess();
    expect(await io.read('workspace.json')).not.toBeNull();
    expect(saved.map((t) => t.refreshToken)).toEqual(['refresh-2']);

    // Another device used the refresh token; this one can no longer refresh.
    const stale = new OneDriveSession({ config: CONFIG, tokens: { accessToken: 'old', refreshToken: 'refresh-1', expiresAt: 0 }, fetch: fake.fetch, save: async () => undefined });
    await expect(stale.accessToken()).rejects.toMatchObject({ code: 'invalid_grant' });
  });

  it('waits and retries when Graph throttles', async () => {
    const fake = fakeMicrosoft({ autoParents: true });
    const sleeps: number[] = [];
    const s = await signedIn(fake, [], sleeps);
    fake.throttle(2);
    await graphFolderIO(s, FOLDER).write('a.bin', new Uint8Array([1]));
    expect(sleeps).toEqual([2_000, 2_000]);
    expect(fake.files.get('a.bin')).toEqual(new Uint8Array([1]));
  });
});

describe('OneDrive sync folder over Graph', () => {
  it('reads, writes and lists files, following pages and reporting missing ones as empty', async () => {
    const fake = fakeMicrosoft({ pageSize: 2 });
    const io = graphFolderIO(await signedIn(fake), FOLDER);
    expect(await io.list('')).toEqual([]);
    expect(await io.list('devices')).toEqual([]);
    expect(await io.read('workspace.json')).toBeNull();

    await io.write('workspace.json', new Uint8Array([1, 2, 3]));
    for (const id of ['pc-a', 'pc-b', 'phone']) await io.write(`devices/${id}/ops-1-2.bin`, new Uint8Array([9]));
    await io.write('devices/phone/ack.bin', new Uint8Array([7]));

    expect(await io.read('workspace.json')).toEqual(new Uint8Array([1, 2, 3]));
    expect((await io.list('')).sort()).toEqual(['devices', 'workspace.json']);
    expect((await io.list('devices')).sort()).toEqual(['pc-a', 'pc-b', 'phone']);
    expect((await io.list('devices/phone')).sort()).toEqual(['ack.bin', 'ops-1-2.bin']);
    // Graph did not make the parent folders by itself here, so they were made one by one.
    expect([...fake.folders].sort()).toEqual(['devices', 'devices/pc-a', 'devices/pc-b', 'devices/phone']);
  });

  it('uploads large files in chunks, without sending the access token to the upload URL', async () => {
    const fake = fakeMicrosoft({ autoParents: true });
    const io = graphFolderIO(await signedIn(fake), FOLDER);
    const big = new Uint8Array(UPLOAD_CHUNK * 2 + 1234).map((_, i) => i % 251);
    await io.write('devices/pc-a/ops-1-9.bin', big);
    expect(fake.files.get('devices/pc-a/ops-1-9.bin')).toEqual(big);
    const chunks = fake.calls.filter((c) => c.url.startsWith('https://upload.example/'));
    expect(chunks).toHaveLength(3);
    expect(chunks.every((c) => c.auth === null)).toBe(true);
    expect(await io.read('devices/pc-a/ops-1-9.bin')).toEqual(big);
  });

  it('refuses paths that could leave the sync folder', async () => {
    const io = graphFolderIO(await signedIn(fakeMicrosoft()), FOLDER);
    await expect(io.read('../secret.txt')).rejects.toThrow(/Not a sync folder path/);
    await expect(io.write('devices//x.bin', new Uint8Array())).rejects.toThrow(/Not a sync folder path/);
    await expect(io.list('devices/a b')).rejects.toThrow(/Not a sync folder path/);
  });

  it('finds the "Noesis Sync" folders, at the top of the drive and elsewhere, once each', async () => {
    const found = await findSyncFolders(await signedIn(fakeMicrosoft()));
    expect(found.map((f) => [f.id, f.parentPath]).sort()).toEqual([
      ['folder-1', ''],
      ['folder-2', '/Documents/Old PC'],
    ]);
  });

  it('keeps a PC (OneDrive app folder) and a phone (Graph) in step in the same encrypted format', async () => {
    const fake = fakeMicrosoft({ autoParents: true });
    // The PC sees the folder through the OneDrive app on disk; here, the same files directly.
    const pcIo = memoryFolder(fake.files);
    const phoneIo = graphFolderIO(await signedIn(fake), FOLDER);
    const pc = await device('Desk');
    const phone = await device('iPhone');

    const pcSession = await createSyncFolder(pcIo, CODE);
    await newPage(pc, 'Shopping list');
    await syncWithFolder(pc.db, pcSession);

    const phoneSession = await openSyncFolder(phoneIo, { code: CODE });
    const first = await syncWithFolder(phone.db, phoneSession);
    expect(first.pull.unreadable).toEqual([]);
    expect(await titles(phone)).toContain('Shopping list');

    await newPage(phone, 'Idea from the bus');
    await syncWithFolder(phone.db, phoneSession);
    for (const [path, bytes] of fake.files) if (path !== 'workspace.json') expect(new TextDecoder().decode(bytes)).not.toContain('Idea from the bus');

    await syncWithFolder(pc.db, pcSession);
    expect(await titles(pc)).toEqual(expect.arrayContaining(['Shopping list', 'Idea from the bus']));
    await expect(openSyncFolder(phoneIo, { code: CODE.replace('hamster', 'diagram') })).rejects.toThrow();
  });
});
