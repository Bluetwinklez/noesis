/**
 * OneDrive access through Microsoft Graph, for phones: they have no OneDrive client that keeps a
 * local folder in step, so the phone reads and writes the same `Noesis Sync` folder that the
 * PCs' OneDrive app syncs, over the web. The folder format is unchanged (folder.ts); this file
 * only moves bytes.
 *
 * Sign-in uses the OAuth 2.0 device code flow (no redirect back into the app is needed): Noesis
 * shows a short code, the user opens microsoft.com/devicelogin in a browser and types it, and
 * Noesis polls for the tokens. The app is a public client with a client ID from an app
 * registration (docs/mobile.md lists the settings); there is no client secret.
 *
 * Nothing here touches the platform: `fetch` and token storage are passed in, so tests run it
 * against a fake Graph.
 */
import type { SyncFolderIO } from './folder';

export const GRAPH = 'https://graph.microsoft.com/v1.0';
export const ONEDRIVE_SCOPES = 'Files.ReadWrite offline_access';
export const SYNC_FOLDER_NAME = 'Noesis Sync';
/** Files up to this size go up in one request; larger ones through an upload session. */
export const SIMPLE_UPLOAD_LIMIT = 4 * 1024 * 1024;
/** Upload session chunks must be a multiple of 320 KiB. */
export const UPLOAD_CHUNK = 320 * 1024 * 16;
const MAX_RETRIES = 3;

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface OneDriveConfig {
  clientId: string;
  /** "common" (work, school and personal accounts), "consumers" or a tenant id. */
  tenant: string;
}

export interface OneDriveTokens {
  accessToken: string;
  refreshToken: string;
  /** When the access token stops working (ms since epoch). */
  expiresAt: number;
}

export interface DeviceCodePrompt {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  /** Seconds between polls. */
  interval: number;
  /** When the code stops working (ms since epoch). */
  expiresAt: number;
  message: string;
}

/** Sign-in failed for good (declined, expired, or the app registration is wrong). */
/** fetch() rejects with a TypeError ("Failed to fetch", "Load failed", "NetworkError …") when there is no connection. */
export function isNetworkFailure(e: unknown): boolean {
  return e instanceof TypeError && /fetch|load failed|network/i.test(e.message);
}

export class OneDriveAuthError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'OneDriveAuthError';
    this.code = code;
  }
}

/** A Graph request failed. */
export class GraphError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'GraphError';
    this.status = status;
    this.code = code;
  }
}

const authority = (c: OneDriveConfig) => `https://login.microsoftonline.com/${encodeURIComponent(c.tenant)}/oauth2/v2.0`;

async function postForm(fetchFn: FetchLike, url: string, form: Record<string, string>): Promise<{ ok: boolean; body: Record<string, unknown> }> {
  const res = await fetchFn(url, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(form).toString(),
  });
  let body: Record<string, unknown> = {};
  try {
    body = (await res.json()) as Record<string, unknown>;
  } catch {
    // An empty or non-JSON answer is reported by its status below.
  }
  return { ok: res.ok, body };
}

function authError(body: Record<string, unknown>, fallback: string): OneDriveAuthError {
  const code = typeof body.error === 'string' ? body.error : 'unknown';
  const text = typeof body.error_description === 'string' ? body.error_description.split('\n')[0] : fallback;
  return new OneDriveAuthError(code, text);
}

function tokensFrom(body: Record<string, unknown>, now: number, previousRefresh?: string): OneDriveTokens {
  const access = body.access_token;
  if (typeof access !== 'string') throw new OneDriveAuthError('no_token', 'Microsoft did not return a sign-in token.');
  const refresh = typeof body.refresh_token === 'string' ? body.refresh_token : previousRefresh;
  if (!refresh) throw new OneDriveAuthError('no_refresh_token', 'Microsoft did not allow staying signed in (offline_access).');
  const expiresIn = typeof body.expires_in === 'number' ? body.expires_in : Number(body.expires_in ?? 3600);
  return { accessToken: access, refreshToken: refresh, expiresAt: now + Math.max(60, expiresIn - 120) * 1000 };
}

/** Starts a device code sign-in; show `userCode` and `verificationUri` to the user. */
export async function startDeviceCode(config: OneDriveConfig, fetchFn: FetchLike, now = Date.now()): Promise<DeviceCodePrompt> {
  const { ok, body } = await postForm(fetchFn, `${authority(config)}/devicecode`, { client_id: config.clientId, scope: ONEDRIVE_SCOPES });
  if (!ok || typeof body.device_code !== 'string' || typeof body.user_code !== 'string') throw authError(body, 'Microsoft sign-in could not start.');
  return {
    deviceCode: body.device_code,
    userCode: body.user_code,
    verificationUri: typeof body.verification_uri === 'string' ? body.verification_uri : 'https://microsoft.com/devicelogin',
    interval: Math.max(1, Number(body.interval ?? 5)),
    expiresAt: now + Number(body.expires_in ?? 900) * 1000,
    message: typeof body.message === 'string' ? body.message : '',
  };
}

export type DevicePoll = { status: 'pending' } | { status: 'slow_down' } | { status: 'done'; tokens: OneDriveTokens };

/** One poll of the token endpoint while the user signs in. */
export async function pollDeviceCode(config: OneDriveConfig, deviceCode: string, fetchFn: FetchLike, now = Date.now()): Promise<DevicePoll> {
  const { ok, body } = await postForm(fetchFn, `${authority(config)}/token`, {
    grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
    client_id: config.clientId,
    device_code: deviceCode,
  });
  if (ok) return { status: 'done', tokens: tokensFrom(body, now) };
  if (body.error === 'authorization_pending') return { status: 'pending' };
  if (body.error === 'slow_down') return { status: 'slow_down' };
  throw authError(body, 'Microsoft sign-in did not finish.');
}

/**
 * Polls until the user finishes signing in, the code expires or `signal` aborts.
 * `sleep` is injectable for tests.
 */
export async function waitForDeviceCode(
  config: OneDriveConfig,
  prompt: DeviceCodePrompt,
  fetchFn: FetchLike,
  opts: { signal?: AbortSignal; sleep?: (ms: number) => Promise<void>; now?: () => number } = {},
): Promise<OneDriveTokens> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = opts.now ?? Date.now;
  let interval = prompt.interval;
  for (;;) {
    if (opts.signal?.aborted) throw new OneDriveAuthError('cancelled', 'Sign-in was cancelled.');
    if (now() >= prompt.expiresAt) throw new OneDriveAuthError('expired_token', 'The sign-in code expired. Start again.');
    await sleep(interval * 1000);
    if (opts.signal?.aborted) throw new OneDriveAuthError('cancelled', 'Sign-in was cancelled.');
    const r = await pollDeviceCode(config, prompt.deviceCode, fetchFn, now());
    if (r.status === 'done') return r.tokens;
    if (r.status === 'slow_down') interval += 5;
  }
}

/** New tokens from a refresh token; Microsoft may hand out a new refresh token too. */
export async function refreshTokens(config: OneDriveConfig, refreshToken: string, fetchFn: FetchLike, now = Date.now()): Promise<OneDriveTokens> {
  const { ok, body } = await postForm(fetchFn, `${authority(config)}/token`, {
    grant_type: 'refresh_token',
    client_id: config.clientId,
    refresh_token: refreshToken,
    scope: ONEDRIVE_SCOPES,
  });
  if (!ok) throw authError(body, 'Sign in to OneDrive again.');
  return tokensFrom(body, now, refreshToken);
}

export interface OneDriveSessionOptions {
  config: OneDriveConfig;
  tokens: OneDriveTokens;
  fetch: FetchLike;
  /** Saves tokens after a refresh, so the next start does not need a new sign-in. */
  save: (t: OneDriveTokens) => Promise<void>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** Keeps a valid access token, refreshing it when it runs out and saving new tokens. */
export class OneDriveSession {
  private tokens: OneDriveTokens;
  private refreshing: Promise<OneDriveTokens> | null = null;
  private readonly config: OneDriveConfig;
  private readonly fetchFn: FetchLike;
  private readonly save: (t: OneDriveTokens) => Promise<void>;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  constructor(o: OneDriveSessionOptions) {
    this.config = o.config;
    this.tokens = o.tokens;
    this.fetchFn = o.fetch;
    this.save = o.save;
    this.now = o.now ?? Date.now;
    this.sleep = o.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
  }

  async accessToken(force = false): Promise<string> {
    if (!force && this.now() < this.tokens.expiresAt) return this.tokens.accessToken;
    this.refreshing ??= (async () => {
      try {
        const next = await refreshTokens(this.config, this.tokens.refreshToken, this.fetchFn, this.now());
        this.tokens = next;
        await this.save(next);
        return next;
      } finally {
        this.refreshing = null;
      }
    })();
    return (await this.refreshing).accessToken;
  }

  /** A Graph request with the access token; retries once after a 401 and on throttling. */
  async request(url: string, init: RequestInit = {}, opts: { auth?: boolean } = {}): Promise<Response> {
    const auth = opts.auth ?? true;
    let forced = false;
    for (let attempt = 0; ; attempt++) {
      const headers = new Headers(init.headers);
      if (auth) headers.set('authorization', `Bearer ${await this.accessToken(forced)}`);
      const res = await this.fetchFn(url, { ...init, headers });
      if (res.status === 401 && auth && !forced) {
        forced = true;
        continue;
      }
      if ((res.status === 429 || res.status === 503) && attempt < MAX_RETRIES) {
        const wait = Number(res.headers.get('retry-after') ?? '') || 2 ** attempt;
        await this.sleep(Math.min(wait, 30) * 1000);
        continue;
      }
      return res;
    }
  }

  async json<T>(url: string, init: RequestInit = {}): Promise<T> {
    const res = await this.request(url, init);
    if (!res.ok) throw await graphError(res);
    return (await res.json()) as T;
  }
}

export async function graphError(res: Response): Promise<GraphError> {
  let code = 'unknown';
  let message = `OneDrive answered ${res.status}.`;
  try {
    const body = (await res.json()) as { error?: { code?: string; message?: string } };
    if (body.error?.code) code = body.error.code;
    if (body.error?.message) message = `OneDrive: ${body.error.message}`;
  } catch {
    // Keep the status message.
  }
  return new GraphError(res.status, code, message);
}

/** A folder in the user's OneDrive. */
export interface DriveFolder {
  id: string;
  name: string;
  /** Where it sits, like "/Documents" (empty for the top of the drive). */
  parentPath: string;
  modified: string | null;
}

interface DriveItem {
  id: string;
  name: string;
  folder?: unknown;
  file?: unknown;
  lastModifiedDateTime?: string;
  parentReference?: { path?: string };
}

function toFolder(item: DriveItem): DriveFolder {
  const raw = item.parentReference?.path ?? '';
  const parentPath = decodeURIComponent(raw.replace(/^\/drive\/root:?/, ''));
  return { id: item.id, name: item.name, parentPath, modified: item.lastModifiedDateTime ?? null };
}

/**
 * Folders named "Noesis Sync" in the user's OneDrive (search can take a little while to see a
 * folder that was just made; the top of the drive is checked directly too).
 */
export async function findSyncFolders(s: OneDriveSession): Promise<DriveFolder[]> {
  const found = new Map<string, DriveFolder>();
  const direct = await s.request(`${GRAPH}/me/drive/root:/${encodeURIComponent(SYNC_FOLDER_NAME)}`);
  if (direct.ok) {
    const item = (await direct.json()) as DriveItem;
    if (item.folder) found.set(item.id, toFolder(item));
  } else if (direct.status !== 404) throw await graphError(direct);
  let url: string | null = `${GRAPH}/me/drive/root/search(q='${encodeURIComponent(SYNC_FOLDER_NAME)}')?$select=id,name,folder,parentReference,lastModifiedDateTime&$top=200`;
  for (let page = 0; url && page < 10; page++) {
    const body: { value: DriveItem[]; '@odata.nextLink'?: string } = await s.json(url);
    for (const item of body.value) if (item.folder && item.name === SYNC_FOLDER_NAME) found.set(item.id, toFolder(item));
    url = body['@odata.nextLink'] ?? null;
  }
  return [...found.values()];
}

/** Makes "Noesis Sync" at the top of the user's OneDrive (for a phone that starts syncing first). */
export async function createSyncFolderOnDrive(s: OneDriveSession): Promise<DriveFolder> {
  const item = await s.json<DriveItem>(`${GRAPH}/me/drive/root/children`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: SYNC_FOLDER_NAME, folder: {}, '@microsoft.graph.conflictBehavior': 'fail' }),
  });
  return toFolder(item);
}

/** Checks that a remembered folder still exists; null when it was deleted. */
export async function getDriveFolder(s: OneDriveSession, id: string): Promise<DriveFolder | null> {
  const res = await s.request(`${GRAPH}/me/drive/items/${encodeURIComponent(id)}?$select=id,name,folder,parentReference,lastModifiedDateTime`);
  if (res.status === 404) return null;
  if (!res.ok) throw await graphError(res);
  const item = (await res.json()) as DriveItem;
  return item.folder ? toFolder(item) : null;
}

/** Sync folder paths only ever hold these names; anything else is refused before it reaches Graph. */
function checkedPath(path: string): string {
  const parts = path.split('/');
  if (!path || parts.some((p) => !p || p === '.' || p === '..' || !/^[A-Za-z0-9._-]+$/.test(p))) throw new Error(`Not a sync folder path: ${path}`);
  return parts.map(encodeURIComponent).join('/');
}

/**
 * The sync folder as `SyncFolderIO`, addressed by item id so renaming or moving the folder in
 * OneDrive does not break it.
 */
export function graphFolderIO(s: OneDriveSession, folderId: string): SyncFolderIO {
  const base = `${GRAPH}/me/drive/items/${encodeURIComponent(folderId)}`;
  const at = (path: string) => `${base}:/${checkedPath(path)}:`;

  async function putSmall(path: string, bytes: Uint8Array): Promise<Response> {
    return s.request(`${at(path)}/content?@microsoft.graph.conflictBehavior=replace`, {
      method: 'PUT',
      headers: { 'content-type': 'application/octet-stream' },
      body: bytes as BodyInit,
    });
  }

  /** Makes the folders above `path` one by one; a folder that already exists is fine. */
  async function makeParents(path: string): Promise<void> {
    const parts = path.split('/').slice(0, -1);
    for (let i = 0; i < parts.length; i++) {
      const parent = i === 0 ? `${base}/children` : `${at(parts.slice(0, i).join('/'))}/children`;
      const res = await s.request(parent, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: parts[i], folder: {}, '@microsoft.graph.conflictBehavior': 'fail' }),
      });
      if (!res.ok && res.status !== 409) throw await graphError(res);
    }
  }

  async function putLarge(path: string, bytes: Uint8Array): Promise<void> {
    const session = await s.json<{ uploadUrl: string }>(`${at(path)}/createUploadSession`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ item: { '@microsoft.graph.conflictBehavior': 'replace' } }),
    });
    for (let start = 0; start < bytes.length; start += UPLOAD_CHUNK) {
      const end = Math.min(start + UPLOAD_CHUNK, bytes.length);
      // The upload URL carries its own authorization; the access token must not be sent to it.
      const res = await s.request(
        session.uploadUrl,
        {
          method: 'PUT',
          headers: { 'content-range': `bytes ${start}-${end - 1}/${bytes.length}`, 'content-type': 'application/octet-stream' },
          body: bytes.slice(start, end) as BodyInit,
        },
        { auth: false },
      );
      if (!res.ok) throw await graphError(res);
    }
  }

  return {
    async list(dir: string): Promise<string[]> {
      const names: string[] = [];
      let url: string | null = `${dir ? `${at(dir)}/children` : `${base}/children`}?$select=name&$top=1000`;
      while (url) {
        const res = await s.request(url);
        if (res.status === 404) return [];
        if (!res.ok) throw await graphError(res);
        const body = (await res.json()) as { value: { name: string }[]; '@odata.nextLink'?: string };
        names.push(...body.value.map((v) => v.name));
        url = body['@odata.nextLink'] ?? null;
      }
      return names;
    },
    async read(path: string): Promise<Uint8Array | null> {
      const res = await s.request(`${at(path)}/content`);
      if (res.status === 404) return null;
      if (!res.ok) throw await graphError(res);
      return new Uint8Array(await res.arrayBuffer());
    },
    async write(path: string, bytes: Uint8Array): Promise<void> {
      if (bytes.length > SIMPLE_UPLOAD_LIMIT) {
        try {
          return await putLarge(path, bytes);
        } catch (e) {
          if (!(e instanceof GraphError && e.status === 404)) throw e;
          await makeParents(path);
          return await putLarge(path, bytes);
        }
      }
      let res = await putSmall(path, bytes);
      // OneDrive normally makes missing folders on upload; if it does not, make them and retry.
      if (res.status === 404) {
        await makeParents(path);
        res = await putSmall(path, bytes);
      }
      if (!res.ok) throw await graphError(res);
    },
  };
}
