/**
 * What the sync relay accepts: paths, sizes and limits. The client keeps its own copy of the few
 * values it needs (src/core/sync/relay.ts), so the app bundle holds no server code.
 */

/** Largest single file. The desktop folder transport stops at 64 MB; batches are normally 2-3 MB. */
export const MAX_FILE_BYTES = 32 * 1024 * 1024;
/** Everything one chain may keep. With MAX_CHAINS chains this stays under the free plan's 5 GB. */
export const MAX_CHAIN_BYTES = 200 * 1024 * 1024;
export const MAX_CHAIN_FILES = 50_000;
/** Chains the whole relay may hold, unless the MAX_CHAINS setting says otherwise. */
export const DEFAULT_MAX_CHAINS = 20;
export const MAX_WORKSPACE_BYTES = 16 * 1024;
export const MAX_ACK_BYTES = 64 * 1024;
/** SQLite rows are limited to 8 MB (2 MB in earlier limits); 1 MiB pieces fit under both. */
export const CHUNK_BYTES = 1024 * 1024;
/** Entries per page of the change list. */
export const CHANGES_PAGE = 1000;
/** Paths per read request and the bytes after which a reply stops (it always holds at least one file). */
export const MAX_READ_PATHS = 500;
export const READ_REPLY_BYTES = 8 * 1024 * 1024;
export const MAX_READ_REQUEST_BYTES = 128 * 1024;

const DAY = 24 * 60 * 60 * 1000;
/** A chain nobody has used for this long is removed. Any request by any of its devices counts as use. */
export const CHAIN_TTL_MS = 365 * DAY;
/** A chain that never received a batch holds no notes, so an abandoned one goes sooner. */
export const EMPTY_CHAIN_TTL_MS = 7 * DAY;
/** The last-used time is written at most this often, to save row writes. */
export const TOUCH_MS = DAY;

/** Requests one chain may make per minute, counted in memory only. */
export const CHAIN_REQUESTS_PER_MINUTE = 600;

export const WORKSPACE_PATH = 'workspace.json';
const DEVICE = '[A-Za-z0-9_-]{1,64}';
const BATCH_PATH = new RegExp(`^devices/${DEVICE}/ops-(\\d{12})-(\\d{12})\\.bin$`);
const ACK_PATH = new RegExp(`^devices/${DEVICE}/ack\\.bin$`);

export type PathKind = 'workspace' | 'batch' | 'ack';

/** The kind of a sync folder path, or null for anything outside the layout in src/core/sync/folder.ts. */
export function pathKind(path: string | null): PathKind | null {
  if (!path || path.length > 128) return null;
  if (path === WORKSPACE_PATH) return 'workspace';
  if (ACK_PATH.test(path)) return 'ack';
  const m = BATCH_PATH.exec(path);
  return m && Number(m[2]) > Number(m[1]) ? 'batch' : null;
}

export const sizeLimit = (kind: PathKind): number => (kind === 'workspace' ? MAX_WORKSPACE_BYTES : kind === 'ack' ? MAX_ACK_BYTES : MAX_FILE_BYTES);

/**
 * A cheap sanity check on content: sealed files start with "NSY2", and workspace.json is the
 * sync-code format. It keeps a faulty client from ever storing readable notes here; it does not
 * prove that the rest is encrypted, which only the devices can check.
 */
export function looksSealed(kind: PathKind, bytes: Uint8Array): boolean {
  if (kind !== 'workspace') return bytes.length >= 32 && bytes[0] === 0x4e && bytes[1] === 0x53 && bytes[2] === 0x59 && bytes[3] === 0x32;
  try {
    const w = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as { format?: unknown; version?: unknown };
    return w?.format === 'noesis-sync-folder' && w.version === 2;
  } catch {
    return false;
  }
}

/** Machine-readable reasons; the app turns them into its own texts. */
export type RelayErrorCode =
  | 'bad_request'
  | 'unauthorized'
  | 'origin'
  | 'not_found'
  | 'no_chain'
  | 'exists'
  | 'too_large'
  | 'chain_full'
  | 'relay_full'
  | 'closed'
  | 'slow_down'
  | 'server';

const STATUS: Record<RelayErrorCode, number> = {
  bad_request: 400,
  unauthorized: 401,
  origin: 403,
  closed: 403,
  not_found: 404,
  no_chain: 404,
  exists: 409,
  too_large: 413,
  slow_down: 429,
  server: 500,
  chain_full: 507,
  relay_full: 507,
};

export function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

export function fail(error: RelayErrorCode): Response {
  return json(STATUS[error], { error }, error === 'slow_down' ? { 'retry-after': '20' } : {});
}
