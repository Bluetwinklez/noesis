/**
 * The sync server on this device: whether it is used, the connection made from the sync code, and
 * the folder access that sync.ts uses in place of a local folder. The protocol lives in
 * core/sync/relay.ts and the server in relay/.
 *
 * The server's address comes from the build (VITE_SYNC_RELAY_URL); without it Settings says that
 * the sync server is not set up in this build.
 */
import { create } from 'zustand';
import { httpFetch, secrets } from '../lib/platform';
import { t } from '../i18n';
import { WrongSyncCodeError, type SyncFolderIO } from '../core/sync/folder';
import { parseRelayUrl, RelayError, relayFolderIO, relayIdentity, type RelayFolder } from '../core/sync/relay';

/** The chain this device belongs to (its public id, not a secret). Set only while it syncs through the server. */
export const RELAY_CHAIN_KEY = 'sync-relay-chain';
/** Where sync.ts keeps the 24 words. */
export const SYNC_CODE_KEY = 'sync-code';

export const relayUrl = (): string | null => parseRelayUrl(import.meta.env.VITE_SYNC_RELAY_URL);

export const useRelay = create<{ loaded: boolean; active: boolean }>(() => ({ loaded: false, active: false }));

let chain: string | null = null;
let folder: RelayFolder | null = null;
let loading: Promise<void> | null = null;

/** Reads once whether this device syncs through the server. */
export function loadRelay(): Promise<void> {
  loading ??= (async () => {
    chain = await secrets.get(RELAY_CHAIN_KEY);
    useRelay.setState({ loaded: true, active: !!chain });
  })();
  return loading;
}

/** True when this device syncs through the server. Call `loadRelay` first. */
export const usesRelay = (): boolean => useRelay.getState().active;

function connect(secret: string): RelayFolder {
  const url = relayUrl();
  if (!url) throw new Error(t('sync.relay.notConfigured'));
  return relayFolderIO({ url, secret, fetch: httpFetch });
}

/** Connects with a code for setting up sync; `keepRelay` makes it last, `dropRelay` undoes it. */
export async function beginRelay(code: string): Promise<void> {
  await loadRelay();
  const id = await relayIdentity(code);
  folder = connect(id.secret);
  chain = id.chain;
  useRelay.setState({ active: true });
}

export async function keepRelay(): Promise<void> {
  if (chain) await secrets.set(RELAY_CHAIN_KEY, chain);
}

export async function dropRelay(): Promise<void> {
  await loadRelay();
  chain = null;
  folder = null;
  useRelay.setState({ active: false });
  await secrets.remove(RELAY_CHAIN_KEY);
}

/**
 * Connects again with a code the user typed. Another chain's code is refused: the changes this device
 * has already sent are not in that chain.
 */
export async function reconnectRelay(code: string): Promise<void> {
  const id = await relayIdentity(code);
  if (id.chain !== chain) throw new WrongSyncCodeError();
  folder = connect(id.secret);
}

async function io(): Promise<RelayFolder> {
  await loadRelay();
  if (!folder) {
    const code = await secrets.get(SYNC_CODE_KEY);
    if (!code) throw new Error('Enter the sync code again to continue syncing.');
    await reconnectRelay(code);
  }
  return folder!;
}

/** Asks the server for new files; true when there are some. */
export const refreshRelay = async (): Promise<boolean> => (await io()).refresh();
/** Removes the chain from the server for all devices. */
export const deleteRelayChain = async (): Promise<void> => (await io()).deleteChain();

/** The server in the same shape as `syncFolder` (lib/platform.ts), for sync.ts. */
export const relaySyncTarget = {
  async current(): Promise<string | null> {
    await loadRelay();
    const url = relayUrl();
    return chain ? (url ? new URL(url).host : t('sync.relay.place')) : null;
  },
  forget: dropRelay,
  files: {
    list: async (dir: string) => (await io()).list(dir),
    read: async (path: string) => (await io()).read(path),
    readMany: async (paths: string[]) => (await io()).readMany!(paths),
    write: async (path: string, bytes: Uint8Array) => (await io()).write(path, bytes),
    get batchChars() {
      return folder?.batchChars;
    },
  } satisfies SyncFolderIO,
};

/** A relay problem in the user's language, or null for any other error. */
export const relayErrorText = (e: unknown): string | null => (e instanceof RelayError ? t(`sync.relay.err.${e.code}`) : null);
