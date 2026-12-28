/** The relay's own code (relay/src) with an in-memory SQLite database per chain, for tests. */
import type { DatabaseSync } from 'node:sqlite';
import { chainAlarm, handleChain, handleRequest, type ChainContext } from '../relay/src/handler';
import { DEFAULT_MAX_CHAINS } from '../relay/src/protocol';
import { releaseChain, reserveChain, type Sql } from '../relay/src/store';
import type { FetchLike } from '../src/core/sync/onedrive';

export const RELAY_URL = 'https://relay.example.test';

const { DatabaseSync: Sqlite } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite');

function nodeSql(db: () => DatabaseSync): Sql {
  return {
    all: <T,>(query: string, ...params: (string | number | Uint8Array)[]) => db().prepare(query).all(...params) as T[],
    tx(fn) {
      db().exec('BEGIN');
      try {
        const out = fn();
        db().exec('COMMIT');
        return out;
      } catch (e) {
        db().exec('ROLLBACK');
        throw e;
      }
    },
  };
}

export interface TestChain extends ChainContext {
  alarm: number | null;
}

export function testRelay(opts: { maxChains?: number; closed?: boolean } = {}) {
  let registryDb = new Sqlite(':memory:');
  const registry = nodeSql(() => registryDb);
  const chains = new Map<string, TestChain>();
  /** What reached the server, as a log would see it. */
  const requests: { method: string; url: string }[] = [];
  const relay = {
    now: Date.UTC(2026, 11, 22),
    closed: opts.closed ?? false,
    chains,
    registry,
    requests,
    allow: undefined as ((address: string, kind: 'any' | 'create') => Promise<boolean>) | undefined,
    chain(id: string): TestChain {
      let c = chains.get(id);
      if (!c) {
        let db = new Sqlite(':memory:');
        c = {
          sql: nodeSql(() => db),
          now: () => relay.now,
          alarm: null,
          async setAlarm(at) {
            c!.alarm = at;
          },
          async wipe() {
            db.close();
            db = new Sqlite(':memory:');
            c!.alarm = null;
          },
          async reserve(chainId) {
            if (relay.closed) return 'closed';
            return reserveChain(registry, chainId, opts.maxChains ?? DEFAULT_MAX_CHAINS, relay.now) ? 'ok' : 'relay_full';
          },
          async release(chainId) {
            releaseChain(registry, chainId);
          },
          rate: { minute: 0, count: 0 },
        };
        chains.set(id, c);
      }
      return c;
    },
    handle(req: Request): Promise<Response> {
      requests.push({ method: req.method, url: req.url });
      return handleRequest(req, {
        chain: (id, r) => handleChain(r, relay.chain(id)),
        origins: ['tauri://localhost', 'http://tauri.localhost', 'http://localhost:1420'],
        allow: relay.allow,
      });
    },
    fetch: (async (url, init) => relay.handle(new Request(url, init))) as FetchLike,
    /** Moves the clock and runs the alarms that came due. */
    async passTime(ms: number) {
      relay.now += ms;
      for (const c of chains.values()) {
        while (c.alarm !== null && c.alarm <= relay.now) {
          c.alarm = null;
          await chainAlarm(c);
        }
      }
    },
  };
  return relay;
}
