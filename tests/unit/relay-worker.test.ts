import type { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import worker, { Chain, Registry } from '../../relay/src/index';
import { createSyncFolder, openSyncFolder } from '../../src/core/sync/folder';
import { relayFolderIO, relayIdentity } from '../../src/core/sync/relay';
import { generateSyncCode } from '../../src/core/sync/syncCode';

const { DatabaseSync: Sqlite } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite');
type WorkerEnv = Parameters<typeof worker.fetch>[1];
type State = ConstructorParameters<typeof Chain>[0];

/** Storage that behaves as Cloudflare documents it: blobs come back as ArrayBuffer, no BEGIN in exec(). */
function objectState(): State & { alarm: number | null } {
  let db: DatabaseSync = new Sqlite(':memory:');
  const state = {
    alarm: null as number | null,
    storage: {
      sql: {
        exec(query: string, ...params: unknown[]) {
          const values = params.map((p) => (p instanceof ArrayBuffer ? new Uint8Array(p) : p)) as never[];
          const rows = db.prepare(query).all(...values) as Record<string, unknown>[];
          for (const r of rows) for (const k of Object.keys(r)) if (r[k] instanceof Uint8Array) r[k] = (r[k] as Uint8Array).slice().buffer;
          return { toArray: () => rows };
        },
      },
      transactionSync<T>(fn: () => T): T {
        db.exec('BEGIN');
        try {
          const out = fn();
          db.exec('COMMIT');
          return out;
        } catch (e) {
          db.exec('ROLLBACK');
          throw e;
        }
      },
      async setAlarm(at: number) {
        state.alarm = at;
      },
      async deleteAlarm() {
        state.alarm = null;
      },
      async deleteAll() {
        db = new Sqlite(':memory:');
      },
    },
  };
  return state;
}

function cloudflare(vars: Partial<WorkerEnv> = {}) {
  const states: ReturnType<typeof objectState>[] = [];
  const namespace = (make: (s: State) => { fetch(req: Request): Promise<Response> }) => {
    const objects = new Map<string, { fetch(req: Request): Promise<Response> }>();
    return {
      idFromName: (name: string) => name,
      get(id: unknown) {
        let o = objects.get(id as string);
        if (!o) {
          const s = objectState();
          states.push(s);
          objects.set(id as string, (o = make(s)));
        }
        return o;
      },
    };
  };
  const env: WorkerEnv = { ...vars, CHAINS: namespace((s) => new Chain(s, env)), REGISTRY: namespace((s) => new Registry(s, env)) };
  return { env, states };
}

async function client(env: WorkerEnv, code: string) {
  const { secret } = await relayIdentity(code);
  return relayFolderIO({ url: 'https://relay.example.test', secret, fetch: (url, init) => worker.fetch(new Request(url, init), env), sleep: async () => {} });
}

describe('sync relay on Cloudflare’s interfaces', () => {
  it('makes, reads and deletes a chain through the Worker and its objects', async () => {
    const { env, states } = cloudflare();
    const code = await generateSyncCode();
    const io = await client(env, code);
    await createSyncFolder(io, code);
    expect(states[0].alarm).toBeGreaterThan(Date.now());
    await expect(openSyncFolder(await client(env, code), { code })).resolves.toMatchObject({ kind: 'code' });
    const big = new Uint8Array(1024 * 1024 + 10).fill(5);
    big.set([0x4e, 0x53, 0x59, 0x32]);
    const path = 'devices/a/ops-000000000000-000000000001.bin';
    await io.write(path, big);
    expect(Buffer.compare((await io.read(path))!, big)).toBe(0);
    await io.deleteChain();
    expect(await io.read('workspace.json')).toBeNull();
    expect(states[0].alarm).toBeNull();
  });

  it('follows the owner’s settings: number of chains, new chains off, rate limits', async () => {
    const { env } = cloudflare({ MAX_CHAINS: '1' });
    const [a, b] = [await generateSyncCode(), await generateSyncCode()];
    await createSyncFolder(await client(env, a), a);
    await expect(createSyncFolder(await client(env, b), b)).rejects.toMatchObject({ code: 'relay_full' });
    env.NEW_CHAINS = 'off';
    await expect(createSyncFolder(await client(env, b), b)).rejects.toMatchObject({ code: 'closed' });
    await expect(openSyncFolder(await client(env, a), { code: a })).resolves.toBeTruthy();
    env.ADDRESS_LIMIT = { limit: async () => ({ success: false }) };
    await expect((await client(env, a)).refresh()).rejects.toMatchObject({ code: 'busy' });
  });
});
