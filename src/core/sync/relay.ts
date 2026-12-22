/**
 * The sync server ("relay") as a sync folder: devices that share a sync code meet there, with no
 * account and no cloud folder. The folder format and its encryption are the same as everywhere
 * (folder.ts); the server (relay/) only stores and returns sealed files. docs/sync-relay.md says what
 * it can and cannot see.
 *
 * Signing in needs only the sync code: HKDF of its 32 bytes, with a label of its own, gives a secret
 * that is sent with each request. It opens no notes: it and the key that unwraps the folder keys are
 * separate HKDF outputs, and neither can be worked out from the other. The server knows a chain by the
 * secret's SHA-256.
 *
 * Nothing here touches the platform: `fetch` is passed in, so tests run it against the relay's own
 * code in memory.
 */
import type { FetchLike } from './onedrive';
import { SyncFileExistsError, type SyncFolderIO } from './folder';
import { syncCodeToBytes } from './syncCode';

const AUTH_INFO = 'noesis-sync-relay sign-in v1';
const MAX_RETRIES = 3;
/** Paths per read request; the server takes up to 500. */
const READ_PATHS = 200;
/** Characters of changes per batch: 2-6 MB sealed, well under the server's 32 MB per file. */
const BATCH_CHARS = 2_000_000;
/** A request that takes longer than this is given up and tried again next round. */
const CHECK_TIMEOUT_MS = 30_000;
const TRANSFER_TIMEOUT_MS = 300_000;

const enc = (s: string) => new TextEncoder().encode(s);
const parseJson = <T>(b: Uint8Array): T => JSON.parse(new TextDecoder().decode(b)) as T;

/**
 * - `offline`: the server could not be reached; `busy`: it asked to wait, or a daily limit is used up
 * - `no_chain`: it has no chain for this code (never made, deleted, or unused for a year)
 * - `join_none`: the same, found while joining with a code from another device
 * - `chain_full`, `too_large`: a size limit; `relay_full`, `closed`: it takes no new chains
 */
export type RelayErrorCode = 'offline' | 'busy' | 'no_chain' | 'join_none' | 'chain_full' | 'too_large' | 'relay_full' | 'closed' | 'server';

const TEXT: Record<RelayErrorCode, string> = {
  offline: 'The sync server could not be reached.',
  busy: 'The sync server is busy. Try again later.',
  no_chain: 'The sync server has nothing for this sync code.',
  join_none: 'The sync server has nothing for this sync code.',
  chain_full: 'The space for this sync chain on the server is full.',
  too_large: 'One change is too large for the sync server.',
  relay_full: 'The sync server has no room for another sync chain.',
  closed: 'The sync server does not accept new sync chains.',
  server: 'The sync server gave an unexpected answer.',
};

export class RelayError extends Error {
  readonly code: RelayErrorCode;
  constructor(code: RelayErrorCode) {
    super(TEXT[code]);
    this.name = 'RelayError';
    this.code = code;
  }
}

/** The relay's address from the build, or null when it is missing or not a plain https address. */
export function parseRelayUrl(value: string | undefined): string | null {
  try {
    const u = new URL(value?.trim() ?? '');
    const local = u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1');
    if ((u.protocol !== 'https:' && !local) || u.username || u.password || u.pathname !== '/' || u.search || u.hash) return null;
    return u.origin;
  } catch {
    return null;
  }
}

export interface RelayIdentity {
  /** Sent with each request; as good as the sync code for deleting the chain, but it opens no notes. */
  secret: string;
  /** SHA-256 of the secret, in hex. */
  chain: string;
}

export async function relayIdentity(code: string): Promise<RelayIdentity> {
  const seed = await syncCodeToBytes(code);
  const base = await crypto.subtle.importKey('raw', new Uint8Array(seed), 'HKDF', false, ['deriveBits']);
  seed.fill(0);
  const secret = new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info: enc(AUTH_INFO) }, base, 256));
  const chain = new Uint8Array(await crypto.subtle.digest('SHA-256', secret));
  return {
    secret: btoa(String.fromCharCode(...secret)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''),
    chain: [...chain].map((b) => b.toString(16).padStart(2, '0')).join(''),
  };
}

export interface RelayFolder extends SyncFolderIO {
  /** Asks the server for new files (one small request). True when there are some since the last time. */
  refresh(): Promise<boolean>;
  /** Removes the chain from the server for every device. A chain that is already gone is fine. */
  deleteChain(): Promise<void>;
}

export interface RelayOptions {
  url: string;
  secret: string;
  fetch: FetchLike;
  sleep?: (ms: number) => Promise<void>;
}

export function relayFolderIO(o: RelayOptions): RelayFolder {
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  /** Every file seen in the chain. Files are never removed one by one, so the list only grows. */
  const known = new Set<string>();
  let rev = 0;
  let listed = false;

  /** One request with its whole reply; retries when the server asks to wait. */
  async function request(method: string, path: string, init: { headers?: Record<string, string>; body?: Uint8Array | string } = {}): Promise<Uint8Array> {
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      let reply: Uint8Array;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), method === 'GET' ? CHECK_TIMEOUT_MS : TRANSFER_TIMEOUT_MS);
      try {
        const options: RequestInit & { maxRedirections: number } = {
          method,
          headers: { ...init.headers, authorization: `Bearer ${o.secret}` },
          body: init.body as BodyInit | undefined,
          signal: controller.signal,
          // The secret goes to this address only. `maxRedirections` is the Tauri plugin's name for it.
          redirect: 'error',
          maxRedirections: 0,
        };
        res = await o.fetch(`${o.url}${path}`, options);
        reply = new Uint8Array(await res.arrayBuffer());
      } catch {
        // No connection, a transfer that broke off, or a timeout. The original text can name the address.
        throw new RelayError('offline');
      } finally {
        clearTimeout(timer);
      }
      if (res.ok) return reply;
      if (res.status === 429 || res.status === 503) {
        if (attempt >= MAX_RETRIES) throw new RelayError('busy');
        const wait = Number(res.headers.get('retry-after') ?? '') || 2 ** attempt;
        await sleep(Math.min(wait, 30) * 1000);
        continue;
      }
      let error: unknown = null;
      try {
        error = parseJson<{ error?: unknown }>(reply).error;
      } catch {
        // Cloudflare's own error pages are HTML.
      }
      if (error === 'exists') throw new SyncFileExistsError();
      throw new RelayError(typeof error === 'string' && Object.hasOwn(TEXT, error) ? (error as RelayErrorCode) : 'server');
    }
  }

  async function refresh(): Promise<boolean> {
    let changed = false;
    for (let more = true; more; ) {
      let page: { files: { path: string; rev: number }[]; more: boolean };
      try {
        page = parseJson(await request('GET', `/v1/changes?since=${rev}`));
        if (!page.files.every((f) => typeof f.path === 'string' && Number.isSafeInteger(f.rev))) throw new Error('entry');
      } catch (e) {
        throw e instanceof RelayError ? e : new RelayError('server');
      }
      for (const f of page.files) {
        // This device's own files, and an ack.bin written again, are no news.
        if (!known.has(f.path)) changed = true;
        known.add(f.path);
      }
      const last = page.files.length ? page.files[page.files.length - 1].rev : rev;
      // A page that does not move on would loop forever.
      more = page.more === true && last > rev;
      rev = Math.max(rev, last);
    }
    listed = true;
    return changed;
  }

  async function readMany(paths: string[]): Promise<Map<string, Uint8Array>> {
    const out = new Map<string, Uint8Array>();
    let left = [...paths];
    while (left.length) {
      const asked = left.slice(0, READ_PATHS);
      const { files, rest } = unpackFiles(await request('POST', '/v1/read', { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ paths: asked }) }));
      for (const f of files) if (asked.includes(f.path)) out.set(f.path, f.bytes);
      const next = [...rest, ...left.slice(READ_PATHS)];
      if (next.length >= left.length) throw new RelayError('server');
      left = next;
    }
    return out;
  }

  return {
    batchChars: BATCH_CHARS,
    refresh,
    readMany,
    /** Answers from the list of the last `refresh`; each sync round starts with one. */
    async list(dir) {
      if (!listed) {
        try {
          await refresh();
        } catch (e) {
          if (e instanceof RelayError && e.code === 'no_chain') return [];
          throw e;
        }
      }
      const prefix = dir ? `${dir}/` : '';
      const names = new Set<string>();
      for (const p of known) if (p.startsWith(prefix)) names.add(p.slice(prefix.length).split('/')[0]);
      return [...names];
    },
    async read(path) {
      try {
        return (await readMany([path])).get(path) ?? null;
      } catch (e) {
        // No chain is to this transport what an empty folder is to the others.
        if (path === 'workspace.json' && e instanceof RelayError && e.code === 'no_chain') return null;
        throw e;
      }
    },
    async write(path, bytes) {
      await request('PUT', '/v1/file', {
        headers: { 'content-type': 'application/octet-stream', 'x-sync-path': path, 'x-sync-size': String(bytes.length) },
        body: bytes,
      });
      known.add(path);
    },
    async deleteChain() {
      try {
        await request('DELETE', '/v1/chain');
      } catch (e) {
        if (!(e instanceof RelayError && e.code === 'no_chain')) throw e;
      }
      known.clear();
      rev = 0;
      listed = false;
    },
  };
}

/** Takes a reply of `/v1/read` apart; see `readFiles` in relay/src/handler.ts. */
function unpackFiles(b: Uint8Array): { files: { path: string; bytes: Uint8Array }[]; rest: string[] } {
  try {
    const headerLength = new DataView(b.buffer, b.byteOffset).getUint32(0);
    const header = parseJson<{ files: { path: string; size: number }[]; rest: string[] }>(b.subarray(4, 4 + headerLength));
    let at = 4 + headerLength;
    const files = header.files.map((f) => {
      const bytes = b.slice(at, at + f.size);
      at += f.size;
      return { path: f.path, bytes };
    });
    if (at !== b.length || !header.rest.every((p) => typeof p === 'string')) throw new Error('length');
    return { files, rest: header.rest };
  } catch {
    throw new RelayError('server');
  }
}

/**
 * How long automatic rounds wait after `failures` failed ones in a row: 1, 2, 4 … up to 30 minutes.
 * "Sync now" and coming back online do not wait.
 */
export const relayBackoffMs = (failures: number): number => (failures <= 0 ? 0 : Math.min(2 ** (failures - 1), 30) * 60_000);
