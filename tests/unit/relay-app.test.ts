import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryStore } from '../helpers';
import { RELAY_URL, testRelay } from '../relay-server';

/** The app's side of the sync server (src/app/sync.ts, src/app/relay.ts), with fresh module state per test. */
let relay: ReturnType<typeof testRelay>;
let down = false;

async function boot() {
  vi.resetModules();
  const platform = await import('../../src/lib/platform');
  const { useApp } = await import('../../src/app/state');
  const sync = await import('../../src/app/sync');
  const app = await import('../../src/app/relay');
  const repos = await memoryStore();
  useApp.setState({ repos, lang: 'en' });
  return { ...sync, ...app, repos, secrets: platform.secrets };
}
const status = async (a: Awaited<ReturnType<typeof boot>>) => (await import('../../src/core/sync/engine')).syncStatus(a.repos.db);
const addPage = async (a: Awaited<ReturnType<typeof boot>>, title: string) => {
  const ws = (await a.repos.db.get<{ id: string }>('SELECT id FROM workspaces LIMIT 1')) ?? (await a.repos.workspaces.create('Main'));
  await a.repos.pages.create({ workspaceId: ws.id, title });
};

beforeEach(() => {
  relay = testRelay();
  down = false;
  const store = new Map<string, string>();
  vi.stubGlobal('localStorage', { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) });
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (down) throw new TypeError('Failed to fetch');
    return relay.fetch(url, init);
  });
  vi.stubEnv('VITE_SYNC_RELAY_URL', RELAY_URL);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('sync server in the app', () => {
  it('starts, remembers the chain, and goes on after a restart', async () => {
    const a = await boot();
    await addPage(a, 'One');
    await a.startRelaySync('Desk');
    expect((await status(a)).mode).toBe('on');
    expect((await status(a)).pending).toBe(0);
    expect((await a.currentSyncCode())!.split(' ')).toHaveLength(24);
    expect(await (await a.syncTarget()).current()).toBe('relay.example.test');
    // What is stored to know the chain by is its public id, not the secret.
    expect(await a.secrets.get(a.RELAY_CHAIN_KEY)).toBe([...relay.chains.keys()][0]);

    const b = await boot();
    await b.loadRelay();
    expect(b.usesRelay()).toBe(true);
    expect(await b.refreshRelay()).toBe(true);
  });

  it('changes nothing on the device when starting or joining fails', async () => {
    const a = await boot();
    down = true;
    await expect(a.startRelaySync('Desk')).rejects.toMatchObject({ code: 'offline' });
    down = false;
    const { generateSyncCode } = await import('../../src/core/sync/syncCode');
    await expect(a.joinRelaySync(await generateSyncCode(), 'Desk')).rejects.toMatchObject({ code: 'join_none' });
    expect(a.usesRelay()).toBe(false);
    expect((await status(a)).mode).not.toBe('on');
    expect(await a.currentSyncCode()).toBeNull();
    expect(relay.registry.all("SELECT name FROM sqlite_master WHERE name = 'chains'")).toEqual([]);
  });

  it('waits offline without an error, and refuses the words of another chain', async () => {
    const a = await boot();
    await a.startRelaySync('Desk');
    down = true;
    await addPage(a, 'On the train');
    await a.syncNow();
    expect(a.useSync.getState()).toMatchObject({ offline: true, lastError: null });
    expect((await status(a)).pending).toBeGreaterThan(0);
    down = false;
    await a.syncNow();
    expect(a.useSync.getState()).toMatchObject({ offline: false, lastError: null });
    expect((await status(a)).pending).toBe(0);
    const { generateSyncCode } = await import('../../src/core/sync/syncCode');
    await expect(a.unlockSync({ code: await generateSyncCode() })).rejects.toThrow(/does not belong/);
    await a.syncNow();
    expect(a.useSync.getState().lastError).toBeNull();
  });

  it('says when the chain is gone, and starts again with everything it has', async () => {
    const a = await boot();
    await addPage(a, 'Kept');
    await a.startRelaySync('Desk');
    await a.deleteSyncChain();
    expect(a.usesRelay()).toBe(false);
    expect((await status(a)).mode).toBe('off');
    await a.startRelaySync('Desk');
    // Deleted from another device this time.
    await [...relay.chains.values()][1].wipe();
    await expect(a.syncNow()).rejects.toMatchObject({ code: 'no_chain' });
    expect(a.useSync.getState().lastError).toContain('no longer has this chain');
    await a.leaveSync();
    await a.startRelaySync('Desk');
    const last = [...relay.chains.values()][2];
    expect(last.sql.all("SELECT path FROM files WHERE path LIKE '%/ops-%'").length).toBeGreaterThan(0);
    expect(await a.repos.db.all("SELECT title FROM pages WHERE title = 'Kept'")).toHaveLength(1);
  });

  it('looks for changes every 30 seconds with one request, sends new notes, and slows down after failures', async () => {
    vi.stubGlobal('document', { visibilityState: 'visible', addEventListener: () => {} });
    vi.stubGlobal('window', { addEventListener: () => {} });
    const a = await boot();
    await a.startRelaySync('Desk');
    vi.useFakeTimers({ toFake: ['setInterval', 'setTimeout', 'clearTimeout', 'Date'] });
    try {
      const rest = async () => {
        for (let i = 0; i < 60; i++) await new Promise((r) => setImmediate(r));
      };
      const pass = async (ms: number) => {
        await vi.advanceTimersByTimeAsync(ms);
        await rest();
      };
      a.startSyncLoop();
      await pass(29_000); // the first round, 15 seconds after the start
      relay.requests.length = 0;
      await pass(30_000);
      await pass(30_000);
      expect(relay.requests.map((q) => q.method)).toEqual(['GET', 'GET']);
      await addPage(a, 'New');
      await pass(30_000);
      await vi.waitFor(async () => expect((await status(a)).pending).toBe(0));
      expect(relay.requests.some((q) => q.method === 'PUT')).toBe(true);
      await rest();

      down = true;
      let tries = 0;
      vi.stubGlobal('fetch', async () => {
        tries++;
        throw new TypeError('Failed to fetch');
      });
      for (let i = 0; i < 40; i++) await pass(30_000);
      // 20 minutes: after 1, 2, 4 and 8 minutes, not every 30 seconds (40 times).
      expect(tries).toBeGreaterThan(2);
      expect(tries).toBeLessThan(10);
      expect(a.useSync.getState().offline).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('is off in a build without an address, and leaves a folder set up before alone', async () => {
    vi.stubEnv('VITE_SYNC_RELAY_URL', '');
    const a = await boot();
    await expect(a.startRelaySync('Desk')).rejects.toThrow(/not set up in this build/);
    const { syncFolder } = await import('../../src/lib/platform');
    await syncFolder.choose();
    const { generateSyncCode } = await import('../../src/core/sync/syncCode');
    await a.setupSync({ secret: { code: await generateSyncCode() }, deviceName: 'Desk', create: true });
    expect(await (await a.syncTarget()).current()).toBe('memory://Noesis Sync');
    expect((await status(a)).pending).toBe(0);
    expect(relay.requests).toEqual([]);
  });
});
