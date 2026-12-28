/**
 * The relay's request logic, free of Cloudflare types so tests run it as is.
 *
 *   GET    /v1/health            is the relay up
 *   GET    /v1/changes?since=N   files written after change N, and the current change number
 *   PUT    /v1/file              stores one file (path in x-sync-path, length in x-sync-size)
 *   POST   /v1/read              {"paths": [...]} -> several files in one reply
 *   DELETE /v1/chain             removes the chain and everything in it
 *
 * Every request except health carries `Authorization: Bearer <secret>`. The secret comes from the
 * sync code (src/core/sync/relay.ts); its SHA-256 is the chain id. So there is nothing to look up and
 * nothing secret to store, and a wrong secret only reaches a chain that does not exist.
 *
 * File paths travel in a header or the body, never in the URL, because URLs are what request logs
 * keep. Nothing here writes a log.
 */
import {
  CHAIN_REQUESTS_PER_MINUTE,
  EMPTY_CHAIN_TTL_MS,
  fail,
  json,
  looksSealed,
  MAX_READ_PATHS,
  MAX_READ_REQUEST_BYTES,
  pathKind,
  READ_REPLY_BYTES,
  sizeLimit,
} from './protocol';
import { chainExists, chainExpiry, chainIdOf, changesSince, createChain, fileSize, putFile, readFile, touchChain, type Sql } from './store';

const CHAIN_HEADER = 'x-chain';
const PATH_HEADER = 'x-sync-path';
const SIZE_HEADER = 'x-sync-size';

// ---------------- the public side ----------------

export interface EdgeEnv {
  /** Hands a checked request to the object that holds this chain. */
  chain(id: string, req: Request): Promise<Response>;
  /** Origins of web views that may call the relay (requests without an Origin header are fine). */
  origins: readonly string[];
  /** False when this address made too many requests, or too many new chains. */
  allow?(address: string, kind: 'any' | 'create'): Promise<boolean>;
}

const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');

/** The chain id of an Authorization header, or null when it does not hold a 32-byte secret. */
async function chainIdFrom(authorization: string | null): Promise<string | null> {
  const m = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(authorization ?? '');
  if (!m) return null;
  const raw = Uint8Array.from(atob(`${m[1].replace(/-/g, '+').replace(/_/g, '/')}=`), (c) => c.charCodeAt(0));
  return hex(await crypto.subtle.digest('SHA-256', raw));
}

/** What requests are counted by: the IPv4 address, or the /64 network one IPv6 customer gets. */
export function addressKey(ip: string): string {
  if (!ip.includes(':')) return ip;
  const [head, tail] = ip.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const full = tail === undefined ? left : [...left, ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
  return full
    .slice(0, 4)
    .map((g) => g.toLowerCase().replace(/^0+(?=.)/, ''))
    .join(':');
}

function withCors(res: Response, origin: string | null): Response {
  const headers = new Headers(res.headers);
  headers.set('cache-control', 'no-store');
  headers.set('x-content-type-options', 'nosniff');
  headers.set('vary', 'Origin');
  if (origin) {
    headers.set('access-control-allow-origin', origin);
    headers.set('access-control-expose-headers', 'retry-after');
  }
  return new Response(res.body, { status: res.status, headers });
}

export async function handleRequest(req: Request, env: EdgeEnv): Promise<Response> {
  const origin = req.headers.get('origin');
  if (origin && !env.origins.includes(origin)) return withCors(fail('origin'), null);
  try {
    return withCors(await route(req, env), origin);
  } catch {
    // The reason stays unsaid here and unlogged: it could name a path.
    return withCors(fail('server'), origin);
  }
}

async function route(req: Request, env: EdgeEnv): Promise<Response> {
  const url = new URL(req.url);
  if (url.protocol !== 'https:' && url.hostname !== 'localhost' && url.hostname !== '127.0.0.1') return fail('bad_request');
  if (req.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: {
        'access-control-allow-methods': 'GET, PUT, POST, DELETE',
        'access-control-allow-headers': `authorization, content-type, ${PATH_HEADER}, ${SIZE_HEADER}`,
        'access-control-max-age': '86400',
      },
    });
  }
  const address = addressKey(req.headers.get('cf-connecting-ip') ?? '');
  if (env.allow && !(await env.allow(address, 'any'))) return fail('slow_down');
  const action = `${req.method} ${url.pathname}`;
  if (action === 'GET /v1/health') return json(200, { service: 'noesis-sync-relay', version: 1 });

  const chain = await chainIdFrom(req.headers.get('authorization'));
  if (!chain) return fail('unauthorized');
  const headers = new Headers({ [CHAIN_HEADER]: chain });
  if (action === 'PUT /v1/file') {
    const path = req.headers.get(PATH_HEADER);
    const size = Number(req.headers.get(SIZE_HEADER));
    const kind = pathKind(path);
    if (!kind || !Number.isInteger(size) || size <= 0) return fail('bad_request');
    if (size > sizeLimit(kind) || Number(req.headers.get('content-length') ?? 0) > sizeLimit(kind)) return fail('too_large');
    if (kind === 'workspace' && env.allow && !(await env.allow(address, 'create'))) return fail('slow_down');
    headers.set(PATH_HEADER, path!);
    headers.set(SIZE_HEADER, String(size));
  } else if (!['GET /v1/changes', 'POST /v1/read', 'DELETE /v1/chain'].includes(action)) return fail('not_found');
  // The chain's object gets the chain id only, not the secret it came from.
  return env.chain(chain, new Request(req.url, { method: req.method, headers, body: req.body, duplex: 'half' } as RequestInit));
}

// ---------------- one chain ----------------

export interface ChainContext {
  sql: Sql;
  now(): number;
  /** Runs `chainAlarm` at that time. */
  setAlarm(at: number): Promise<void>;
  /** Removes everything this object stores. */
  wipe(): Promise<void>;
  /** The list of all chains: takes a place for a new chain, gives it back. */
  reserve(chainId: string): Promise<'ok' | 'relay_full' | 'closed'>;
  release(chainId: string): Promise<void>;
  /** Requests in the current minute; lives in memory. */
  rate: { minute: number; count: number };
}

/** The request body, or null when it is longer than `max`. A broken-off upload rejects. */
async function readBody(req: Request, max: number): Promise<Uint8Array | null> {
  if (!req.body) return new Uint8Array(0);
  const reader = req.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    parts.push(value);
  }
  if (parts.length === 1) return parts[0];
  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

export async function handleChain(req: Request, ctx: ChainContext): Promise<Response> {
  const { sql } = ctx;
  const minute = Math.floor(ctx.now() / 60_000);
  if (ctx.rate.minute !== minute) ctx.rate = { minute, count: 0 };
  if (++ctx.rate.count > CHAIN_REQUESTS_PER_MINUTE) return fail('slow_down');

  const url = new URL(req.url);
  const action = `${req.method} ${url.pathname}`;
  const id = req.headers.get(CHAIN_HEADER) ?? '';
  if (action === 'PUT /v1/file') return storeFile(req, ctx, id);

  // Looking at a chain that does not exist stores nothing, so guessing costs no space.
  if (!chainExists(sql)) return fail('no_chain');
  touchChain(sql, ctx.now());

  if (action === 'GET /v1/changes') {
    const since = url.searchParams.get('since') ?? '0';
    if (!/^\d{1,15}$/.test(since)) return fail('bad_request');
    return json(200, changesSince(sql, Number(since)));
  }
  if (action === 'POST /v1/read') return readFiles(req, sql);
  if (action === 'DELETE /v1/chain') {
    // The place is given back first: if this breaks off, the chain is still there and can be deleted again.
    await ctx.release(id);
    await ctx.wipe();
    return json(200, { deleted: true });
  }
  return fail('not_found');
}

async function storeFile(req: Request, ctx: ChainContext, chainId: string): Promise<Response> {
  const path = req.headers.get(PATH_HEADER)!;
  const kind = pathKind(path);
  if (!kind) return fail('bad_request');
  if (kind !== 'workspace' && !chainExists(ctx.sql)) return fail('no_chain');
  const bytes = await readBody(req, sizeLimit(kind));
  if (!bytes) return fail('too_large');
  // A file is written once, so half of one must never be kept: the length has to be the announced one.
  if (bytes.length !== Number(req.headers.get(SIZE_HEADER)) || !looksSealed(kind, bytes)) return fail('bad_request');
  if (kind === 'workspace' && !chainExists(ctx.sql)) {
    const place = await ctx.reserve(chainId);
    if (place !== 'ok') return fail(place);
    await ctx.setAlarm(ctx.now() + EMPTY_CHAIN_TTL_MS);
    // Another device may have made the chain while this one waited; then it is an ordinary write.
    if (!chainExists(ctx.sql)) {
      createChain(ctx.sql, chainId, bytes, ctx.now());
      return json(201, { rev: 1 });
    }
  }
  // The chain may have been deleted while the body arrived.
  if (!chainExists(ctx.sql)) return fail('no_chain');
  touchChain(ctx.sql, ctx.now());
  const res = putFile(ctx.sql, kind, path, bytes);
  return 'error' in res ? fail(res.error) : json(res.created ? 201 : 200, { rev: res.rev });
}

/**
 * Several files in one reply: a 4-byte big-endian length, a JSON header, then the files' bytes one
 * after another. `missing` are paths the chain does not have, `rest` those that did not fit.
 */
async function readFiles(req: Request, sql: Sql): Promise<Response> {
  const body = await readBody(req, MAX_READ_REQUEST_BYTES);
  if (!body) return fail('too_large');
  let paths: unknown;
  try {
    paths = (JSON.parse(new TextDecoder().decode(body)) as { paths?: unknown }).paths;
  } catch {
    return fail('bad_request');
  }
  if (!Array.isArray(paths) || !paths.length || paths.length > MAX_READ_PATHS || !paths.every((p) => typeof p === 'string' && pathKind(p))) return fail('bad_request');
  // The chain may have been deleted while the request body arrived.
  if (!chainExists(sql)) return fail('no_chain');
  const files: { path: string; size: number }[] = [];
  const missing: string[] = [];
  const parts: Uint8Array[] = [];
  let total = 0;
  let next = 0;
  for (; next < paths.length; next++) {
    const path = paths[next] as string;
    const size = fileSize(sql, path);
    if (size === null) {
      missing.push(path);
      continue;
    }
    if (files.length && total + size > READ_REPLY_BYTES) break;
    parts.push(readFile(sql, path)!);
    files.push({ path, size });
    total += size;
  }
  const header = new TextEncoder().encode(JSON.stringify({ files, missing, rest: paths.slice(next) }));
  const out = new Uint8Array(4 + header.length + total);
  new DataView(out.buffer).setUint32(0, header.length);
  out.set(header, 4);
  let at = 4 + header.length;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return new Response(out, { headers: { 'content-type': 'application/octet-stream' } });
}

/** Removes a chain nobody has used for its whole lifetime, or looks again when that could be the case. */
export async function chainAlarm(ctx: ChainContext): Promise<void> {
  if (!chainExists(ctx.sql)) return;
  const expiry = chainExpiry(ctx.sql);
  if (ctx.now() < expiry) return ctx.setAlarm(expiry);
  await ctx.release(chainIdOf(ctx.sql));
  await ctx.wipe();
}

