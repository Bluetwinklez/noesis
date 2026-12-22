/**
 * OneDrive for the phone apps: sign-in, the chosen "Noesis Sync" folder and the folder access
 * that sync.ts uses in place of a local folder. The Graph details live in core/sync/onedrive.ts.
 *
 * The app registration's client ID comes from the build (VITE_MS_CLIENT_ID); without it the
 * phone shows that OneDrive is not set up in this build.
 */
import { create } from 'zustand';
import { httpFetch, isMobileApp, openExternal, secrets } from '../lib/platform';
import type { SyncFolderIO } from '../core/sync/folder';
import { APP_NAME } from '../lib/brand';
import {
  createSyncFolderOnDrive,
  findSyncFolders,
  getDriveFolder,
  graphFolderIO,
  OneDriveSession,
  startDeviceCode,
  waitForDeviceCode,
  type DeviceCodePrompt,
  type DriveFolder,
  type OneDriveConfig,
  type OneDriveTokens,
} from '../core/sync/onedrive';

/** The refresh token; the short-lived access token stays in memory. */
export const ONEDRIVE_REFRESH_KEY = 'onedrive-refresh-token';
/** The chosen folder (id, name, where it sits); not secret, kept beside the token. */
export const ONEDRIVE_FOLDER_KEY = 'onedrive-folder';

export function oneDriveConfig(): OneDriveConfig | null {
  const clientId = import.meta.env.VITE_MS_CLIENT_ID?.trim();
  if (!clientId) return null;
  return { clientId, tenant: import.meta.env.VITE_MS_TENANT?.trim() || 'common' };
}

/** Phones sync through OneDrive's web API; PCs through a folder their cloud app keeps in step. */
export const usesOneDrive = (): boolean => isMobileApp();

export interface OneDriveUiState {
  loaded: boolean;
  signedIn: boolean;
  /** Shown while the user signs in on the Microsoft page. */
  prompt: DeviceCodePrompt | null;
  folder: DriveFolder | null;
}

export const useOneDrive = create<OneDriveUiState>(() => ({ loaded: false, signedIn: false, prompt: null, folder: null }));

let session: OneDriveSession | null = null;
let loading: Promise<void> | null = null;
let signIn: AbortController | null = null;

const fetchFn = (url: string, init?: RequestInit) => httpFetch(url, init);

function newSession(config: OneDriveConfig, tokens: OneDriveTokens): OneDriveSession {
  return new OneDriveSession({ config, tokens, fetch: fetchFn, save: (t) => secrets.set(ONEDRIVE_REFRESH_KEY, t.refreshToken) });
}

/** Reads the remembered sign-in and folder once; the access token is fetched on first use. */
export function loadOneDrive(): Promise<void> {
  loading ??= (async () => {
    const config = oneDriveConfig();
    const refresh = config ? await secrets.get(ONEDRIVE_REFRESH_KEY) : null;
    const folderJson = await secrets.get(ONEDRIVE_FOLDER_KEY);
    let folder: DriveFolder | null = null;
    try {
      folder = folderJson ? (JSON.parse(folderJson) as DriveFolder) : null;
    } catch {
      folder = null;
    }
    // An expired access token makes the first request refresh it.
    if (config && refresh) session = newSession(config, { accessToken: '', refreshToken: refresh, expiresAt: 0 });
    useOneDrive.setState({ loaded: true, signedIn: !!session, folder });
  })();
  return loading;
}

async function requireSession(): Promise<OneDriveSession> {
  await loadOneDrive();
  if (!session) throw new Error('Sign in to OneDrive first.');
  return session;
}

/**
 * Signs in with a device code: shows the code, opens Microsoft's page in the browser and waits
 * until the user has typed the code there and agreed.
 */
export async function signInToOneDrive(): Promise<void> {
  const config = oneDriveConfig();
  if (!config) throw new Error(`OneDrive is not set up in this build of ${APP_NAME}.`);
  signIn?.abort();
  const controller = new AbortController();
  signIn = controller;
  try {
    const prompt = await startDeviceCode(config, fetchFn);
    useOneDrive.setState({ prompt });
    void openExternal(prompt.verificationUri).catch(() => undefined);
    const tokens = await waitForDeviceCode(config, prompt, fetchFn, { signal: controller.signal });
    await secrets.set(ONEDRIVE_REFRESH_KEY, tokens.refreshToken);
    session = newSession(config, tokens);
    useOneDrive.setState({ signedIn: true });
  } finally {
    if (signIn === controller) signIn = null;
    useOneDrive.setState({ prompt: null });
  }
}

export function cancelOneDriveSignIn() {
  signIn?.abort();
}

/** Forgets the sign-in and the folder on this phone; the files in OneDrive stay. */
export async function signOutOfOneDrive(): Promise<void> {
  session = null;
  await secrets.remove(ONEDRIVE_REFRESH_KEY);
  await secrets.remove(ONEDRIVE_FOLDER_KEY);
  useOneDrive.setState({ signedIn: false, folder: null });
}

export async function listOneDriveSyncFolders(): Promise<DriveFolder[]> {
  return findSyncFolders(await requireSession());
}

export async function createOneDriveSyncFolder(): Promise<DriveFolder> {
  const folder = await createSyncFolderOnDrive(await requireSession());
  await chooseOneDriveFolder(folder);
  return folder;
}

/** Remembers the folder to sync with; null forgets it so another can be picked. */
export async function chooseOneDriveFolder(folder: DriveFolder | null): Promise<void> {
  if (folder) await secrets.set(ONEDRIVE_FOLDER_KEY, JSON.stringify(folder));
  else await secrets.remove(ONEDRIVE_FOLDER_KEY);
  useOneDrive.setState({ folder });
}

/** Checks the remembered folder still exists in OneDrive (it may have been deleted on a PC). */
export async function checkOneDriveFolder(): Promise<DriveFolder | null> {
  await loadOneDrive();
  const { folder } = useOneDrive.getState();
  if (!folder || !session) return folder;
  return getDriveFolder(session, folder.id);
}

/** How the folder is shown: "OneDrive › Documents › Noesis Sync". */
export function oneDriveFolderLabel(f: DriveFolder): string {
  return ['OneDrive', ...f.parentPath.split('/').filter(Boolean), f.name].join(' › ');
}

/** The OneDrive folder in the same shape as `syncFolder` (lib/platform.ts), for sync.ts. */
export const oneDriveSyncTarget = {
  async current(): Promise<string | null> {
    await loadOneDrive();
    const { folder } = useOneDrive.getState();
    return folder && session ? oneDriveFolderLabel(folder) : null;
  },
  async forget(): Promise<void> {
    await secrets.remove(ONEDRIVE_FOLDER_KEY);
    useOneDrive.setState({ folder: null });
  },
  files: {
    async list(dir: string) {
      return io().then((f) => f.list(dir));
    },
    async read(path: string) {
      return io().then((f) => f.read(path));
    },
    async write(path: string, bytes: Uint8Array) {
      return io().then((f) => f.write(path, bytes));
    },
  } satisfies SyncFolderIO,
};

async function io(): Promise<SyncFolderIO> {
  const s = await requireSession();
  const { folder } = useOneDrive.getState();
  if (!folder) throw new Error('No sync folder is chosen.');
  return graphFolderIO(s, folder.id);
}
