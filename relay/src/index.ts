/**
 * The Cloudflare side of the sync relay: a Worker that checks requests, one Durable Object per sync
 * chain, and one that keeps the list of chains. All decisions are in handler.ts and store.ts.
 *
 * The few Cloudflare types used are written out here, so the repository needs no extra package.
 */
import { chainAlarm, handleChain, handleRequest, type ChainContext } from './handler';
import { DEFAULT_MAX_CHAINS } from './protocol';
import { releaseChain, reserveChain, type Sql, type SqlParam } from './store';

interface SqlStorage {
  exec(query: string, ...params: unknown[]): { toArray(): Record<string, unknown>[] };
}
interface ObjectState {
  storage: {
    sql: SqlStorage;
    transactionSync<T>(fn: () => T): T;
    setAlarm(at: number): Promise<void>;
    deleteAlarm(): Promise<void>;
    deleteAll(): Promise<void>;
  };
}
interface ObjectNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(req: Request): Promise<Response> };
}
interface RateLimiter {
  limit(o: { key: string }): Promise<{ success: boolean }>;
}
interface Env {
  CHAINS: ObjectNamespace;
  REGISTRY: ObjectNamespace;
  ADDRESS_LIMIT?: RateLimiter;
  CREATE_LIMIT?: RateLimiter;
  /** Comma-separated origins allowed besides the app's own, for example a development server. */
  EXTRA_ORIGINS?: string;
  /** "off" refuses new chains; the ones that exist keep working. */
  NEW_CHAINS?: string;
  MAX_CHAINS?: string;
}

/** Where the app's pages come from: iOS and macOS, then Windows and Android. */
const APP_ORIGINS = ['tauri://localhost', 'http://tauri.localhost', 'https://tauri.localhost'];

function durableSql(storage: ObjectState['storage']): Sql {
  return {
    all<T>(query: string, ...params: SqlParam[]) {
      // A view on a larger buffer is copied, so exactly its own bytes are stored.
      const values = params.map((p) => (p instanceof Uint8Array ? p.slice().buffer : p));
      const rows = storage.sql.exec(query, ...values).toArray();
      for (const row of rows) for (const k of Object.keys(row)) if (row[k] instanceof ArrayBuffer) row[k] = new Uint8Array(row[k]);
      return rows as T[];
    },
    tx: (fn) => storage.transactionSync(fn),
  };
}

const registry = (env: Env) => env.REGISTRY.get(env.REGISTRY.idFromName('chains'));

export class Chain {
  private readonly ctx: ChainContext;

  constructor(state: ObjectState, env: Env) {
    const { storage } = state;
    this.ctx = {
      sql: durableSql(storage),
      now: () => Date.now(),
      setAlarm: (at) => storage.setAlarm(at),
      wipe: async () => {
        await storage.deleteAlarm();
        await storage.deleteAll();
      },
      reserve: async (id) => {
        const res = await registry(env).fetch(new Request(`https://registry/${id}`, { method: 'PUT' }));
        return res.status === 200 ? 'ok' : res.status === 403 ? 'closed' : 'relay_full';
      },
      release: async (id) => {
        await registry(env).fetch(new Request(`https://registry/${id}`, { method: 'DELETE' }));
      },
      rate: { minute: 0, count: 0 },
    };
  }

  async fetch(req: Request): Promise<Response> {
    return handleChain(req, this.ctx);
  }

  async alarm(): Promise<void> {
    await chainAlarm(this.ctx);
  }
}

export class Registry {
  private readonly sql: Sql;
  private readonly env: Env;

  constructor(state: ObjectState, env: Env) {
    this.sql = durableSql(state.storage);
    this.env = env;
  }

  async fetch(req: Request): Promise<Response> {
    const id = new URL(req.url).pathname.slice(1);
    if (req.method === 'DELETE') {
      releaseChain(this.sql, id);
      return new Response(null, { status: 200 });
    }
    if (this.env.NEW_CHAINS === 'off') return new Response(null, { status: 403 });
    const max = Number(this.env.MAX_CHAINS) || DEFAULT_MAX_CHAINS;
    return new Response(null, { status: reserveChain(this.sql, id, max, Date.now()) ? 200 : 507 });
  }
}

export default {
  fetch(req: Request, env: Env): Promise<Response> {
    return handleRequest(req, {
      chain: (id, r) => env.CHAINS.get(env.CHAINS.idFromName(id)).fetch(r),
      origins: [...APP_ORIGINS, ...(env.EXTRA_ORIGINS ?? '').split(',').map((o) => o.trim()).filter(Boolean)],
      allow: async (address, kind) => {
        const limiter = kind === 'create' ? env.CREATE_LIMIT : env.ADDRESS_LIMIT;
        return limiter ? (await limiter.limit({ key: address })).success : true;
      },
    });
  },
};
