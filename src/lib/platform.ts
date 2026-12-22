/**
 * Platform services. In the desktop build these call the Rust core; in the
 * browser preview (used for e2e tests) they fall back to browser storage that
 * is clearly NOT secure secret storage (the UI says so).
 */
import { safeFileName } from './util';
import { MemoryInboxFolder, type InboxFolderFiles, type InboxListing, type InboxMove, type InboxRead } from './inbox-files';

export const isTauri = (): boolean =>
  typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

const MOBILE_PLATFORMS = ['ios', 'android'];

/** True in the iOS and Android apps. The Tauri CLI sets TAURI_ENV_PLATFORM at build time. */
export const isMobileApp = (): boolean => isTauri() && MOBILE_PLATFORMS.includes(import.meta.env.TAURI_ENV_PLATFORM ?? '');

/** True in the Android app, the one with a system back button. */
export const isAndroidApp = (): boolean => isTauri() && import.meta.env.TAURI_ENV_PLATFORM === 'android';

/** True in the iOS app, where people go back by swiping in from the left edge. */
export const isIosApp = (): boolean => isTauri() && import.meta.env.TAURI_ENV_PLATFORM === 'ios';

/** True in the Windows desktop app: tray, updater, close-to-tray and the global shortcut exist only there. */
export const isDesktopApp = (): boolean => isTauri() && !isMobileApp();

async function tauriInvoke<T>(cmd: string, args?: Record<string, unknown> | Uint8Array): Promise<T> {
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke<T>(cmd, args);
}

/**
 * File contents cross the IPC bridge as raw bytes: `u32 LE length` + JSON metadata
 * + payload (see `split_binary` in src-tauri/src/lib.rs). JSON number arrays would
 * cost ~4x the size and freeze the WebView for large files.
 */
export function packBinary(meta: unknown, payload: Uint8Array): Uint8Array {
  const head = new TextEncoder().encode(JSON.stringify(meta));
  const out = new Uint8Array(4 + head.length + payload.length);
  new DataView(out.buffer).setUint32(0, head.length, true);
  out.set(head, 4);
  out.set(payload, 4 + head.length);
  return out;
}

export function unpackBinary<T>(buf: ArrayBuffer | Uint8Array): { meta: T; payload: Uint8Array } {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  const len = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0, true);
  return { meta: JSON.parse(new TextDecoder().decode(bytes.subarray(4, 4 + len))) as T, payload: bytes.subarray(4 + len) };
}

/**
 * Downloads a user-supplied web page for import. In the desktop build Rust resolves
 * every hop and refuses local/private addresses (including after redirects).
 */
export async function fetchPublicUrl(url: string, init?: RequestInit): Promise<Response> {
  if (!isTauri()) return fetch(url, init);
  const { meta: r, payload } = unpackBinary<{ status: number; contentType: string; finalUrl: string }>(await tauriInvoke<ArrayBuffer>('fetch_public_url', { url }));
  const res = new Response(payload as BlobPart, { status: r.status, headers: { 'content-type': r.contentType } });
  Object.defineProperty(res, 'url', { value: r.finalUrl });
  return res;
}

/** fetch that bypasses webview CORS in the desktop build. */
export async function httpFetch(input: string, init?: RequestInit): Promise<Response> {
  if (isTauri()) {
    const { fetch } = await import('@tauri-apps/plugin-http');
    return fetch(input, init);
  }
  return fetch(input, init);
}

// ---------------- secrets ----------------
const memSecrets = new Map<string, string>();
const LS_PREFIX = 'noesis.preview-secret.';

export const secrets = {
  /** True when secrets go to Windows Credential Manager. */
  get secure() {
    return isTauri();
  },
  async get(key: string): Promise<string | null> {
    if (isTauri()) return tauriInvoke<string | null>('secret_get', { key });
    try {
      return localStorage.getItem(LS_PREFIX + key);
    } catch {
      return memSecrets.get(key) ?? null;
    }
  },
  async set(key: string, value: string): Promise<void> {
    if (isTauri()) return tauriInvoke('secret_set', { key, value });
    try {
      localStorage.setItem(LS_PREFIX + key, value);
    } catch {
      memSecrets.set(key, value);
    }
  },
  async remove(key: string): Promise<void> {
    if (isTauri()) return tauriInvoke('secret_delete', { key });
    try {
      localStorage.removeItem(LS_PREFIX + key);
    } catch {
      memSecrets.delete(key);
    }
  },
};

// ---------------- attachment blob storage ----------------
const blobMem = new Map<string, Uint8Array>();
let blobDb: Promise<IDBDatabase> | null = null;
function blobIdb(): Promise<IDBDatabase> | null {
  if (typeof indexedDB === 'undefined') return null;
  blobDb ??= new Promise((resolve, reject) => {
    const req = indexedDB.open('noesis-blobs', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('blobs');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return blobDb;
}

/** Large files live outside SQLite; rows hold the stable storage key. */
export const blobStore = {
  async put(fileName: string, bytes: Uint8Array): Promise<string> {
    if (isTauri())
      return tauriInvoke<string>('attachment_write', packBinary({ fileName: safeFileName(fileName) }, bytes));
    const key = `${crypto.randomUUID()}-${safeFileName(fileName)}`;
    const d = blobIdb();
    if (!d) {
      blobMem.set(key, bytes);
      return key;
    }
    const db = await d;
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('blobs', 'readwrite');
      tx.objectStore('blobs').put(bytes, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    return key;
  },
  async get(key: string): Promise<Uint8Array> {
    if (isTauri()) return new Uint8Array(await tauriInvoke<ArrayBuffer>('attachment_read', { key }));
    const d = blobIdb();
    if (!d) {
      const v = blobMem.get(key);
      if (!v) throw new Error('Attachment not found');
      return v;
    }
    const db = await d;
    const v = await new Promise<Uint8Array | undefined>((resolve, reject) => {
      const req = db.transaction('blobs').objectStore('blobs').get(key);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    if (!v) throw new Error('Attachment not found');
    return v;
  },
  async remove(key: string): Promise<void> {
    if (isTauri()) return tauriInvoke('attachment_delete', { key });
    blobMem.delete(key);
    const d = blobIdb();
    if (!d) return;
    const db = await d;
    db.transaction('blobs', 'readwrite').objectStore('blobs').delete(key);
  },
};

// ---------------- file save / open ----------------
export async function saveFile(
  defaultName: string,
  data: Uint8Array | string,
  filters: { name: string; extensions: string[] }[] = [],
): Promise<string | null> {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  if (isTauri()) {
    // The Rust side owns the save dialog and the write, so the target path never comes from page script.
    return tauriInvoke<string | null>('export_save', packBinary({ defaultName: safeFileName(defaultName), filters: filters ?? [] }, bytes));
  }
  const blob = new Blob([bytes as BlobPart]);
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = safeFileName(defaultName);
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  return defaultName;
}

export interface PickedFile {
  name: string;
  bytes: Uint8Array;
  mime: string;
}

/** Opens a file picker and returns file contents. */
export function pickFiles(accept: string, multiple = true): Promise<PickedFile[]> {
  return new Promise((resolve) => {
    // The input stays attached until it reports a result: detached inputs can be
    // garbage-collected before `change` fires.
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = accept;
    input.multiple = multiple;
    input.style.display = 'none';
    document.body.appendChild(input);
    const done = (files: PickedFile[]) => {
      input.remove();
      resolve(files);
    };
    input.addEventListener('change', async () => done(await readFiles(Array.from(input.files ?? []))));
    input.addEventListener('cancel', () => done([]));
    input.click();
  });
}

export async function readFiles(files: File[]): Promise<PickedFile[]> {
  return Promise.all(
    files.map(async (f) => ({ name: f.name, mime: f.type, bytes: new Uint8Array(await f.arrayBuffer()) })),
  );
}

export async function openExternal(url: string) {
  if (!/^https?:\/\//i.test(url)) return;
  if (isTauri()) {
    const { openUrl } = await import('@tauri-apps/plugin-opener');
    return openUrl(url);
  }
  window.open(url, '_blank', 'noopener,noreferrer');
}

export async function notify(title: string, body: string): Promise<boolean> {
  if (isTauri()) {
    const n = await import('@tauri-apps/plugin-notification');
    let granted = await n.isPermissionGranted();
    if (!granted) granted = (await n.requestPermission()) === 'granted';
    if (granted) n.sendNotification({ title, body });
    return granted;
  }
  if (typeof Notification === 'undefined') return false;
  if (Notification.permission === 'default') await Notification.requestPermission();
  if (Notification.permission === 'granted') new Notification(title, { body });
  return Notification.permission === 'granted';
}

export interface AppInfo {
  dataDir: string;
  version: string;
  dbPath: string;
  dbBytes: number;
  attachmentsBytes: number;
  startupError?: string | null;
}

export async function appInfo(): Promise<AppInfo | null> {
  if (!isTauri()) return null;
  return tauriInvoke<AppInfo>('app_info');
}

export async function revealDataDir() {
  if (!isTauri()) return;
  const info = await appInfo();
  if (!info) return;
  const { revealItemInDir } = await import('@tauri-apps/plugin-opener');
  await revealItemInDir(info.dbPath);
}

// ---------------- shared sync folder ----------------
/** The browser preview keeps its "sync folder" in memory for the session (tests and demos only). */
const previewSyncFiles = new Map<string, Uint8Array>();
let previewSyncRoot: string | null = null;

export interface SyncFolderFiles {
  list(dir: string): Promise<string[]>;
  read(path: string): Promise<Uint8Array | null>;
  write(path: string, bytes: Uint8Array): Promise<void>;
}

/**
 * The folder is picked in the native dialog and remembered by the Rust core; page script can
 * only name entries inside its `Noesis Sync` subfolder.
 */
export const syncFolder = {
  async choose(): Promise<string | null> {
    if (isTauri()) return tauriInvoke<string | null>('sync_folder_choose');
    previewSyncRoot = 'memory://Noesis Sync';
    return previewSyncRoot;
  },
  async current(): Promise<string | null> {
    if (isTauri()) return tauriInvoke<string | null>('sync_folder_get');
    return previewSyncRoot;
  },
  async forget(): Promise<void> {
    if (isTauri()) return tauriInvoke('sync_folder_forget');
    previewSyncRoot = null;
  },
  files: {
    async list(dir: string): Promise<string[]> {
      if (isTauri()) return tauriInvoke<string[]>('sync_folder_list', { dir });
      const prefix = dir ? `${dir}/` : '';
      const names = new Set<string>();
      for (const p of previewSyncFiles.keys()) if (p.startsWith(prefix)) names.add(p.slice(prefix.length).split('/')[0]);
      return [...names];
    },
    async read(path: string): Promise<Uint8Array | null> {
      if (isTauri()) {
        const { meta, payload } = unpackBinary<{ found: boolean }>(await tauriInvoke<ArrayBuffer>('sync_folder_read', { path }));
        return meta.found ? payload.slice() : null;
      }
      return previewSyncFiles.get(path)?.slice() ?? null;
    },
    async write(path: string, bytes: Uint8Array): Promise<void> {
      if (isTauri()) return tauriInvoke('sync_folder_write', packBinary({ path }, bytes));
      previewSyncFiles.set(path, bytes.slice());
    },
  } satisfies SyncFolderFiles,
};

// ---------------- Markdown folder (live copy) ----------------
/** The browser preview keeps its "Markdown folder" in memory for the session (tests and demos only). */
const previewMdFiles = new Map<string, string>();
let previewMdRoot: string | null = null;

/** Read-only view of the preview's in-memory Markdown folder, for e2e tests. */
export function previewMarkdownFiles(): Record<string, string> {
  return Object.fromEntries(previewMdFiles);
}

/**
 * The folder is picked in the native dialog and remembered by the Rust core; page script can
 * only write and remove `.md` files inside its `Noesis Markdown` subfolder.
 */
export const markdownFolder = {
  async choose(): Promise<string | null> {
    if (isTauri()) return tauriInvoke<string | null>('md_folder_choose');
    previewMdRoot = 'memory://Noesis Markdown';
    return previewMdRoot;
  },
  async current(): Promise<string | null> {
    if (isTauri()) return tauriInvoke<string | null>('md_folder_get');
    return previewMdRoot;
  },
  async forget(): Promise<void> {
    if (isTauri()) return tauriInvoke('md_folder_forget');
    previewMdRoot = null;
  },
  async write(path: string, text: string): Promise<void> {
    if (isTauri()) return tauriInvoke('md_folder_write', packBinary({ path }, new TextEncoder().encode(text)));
    if (!previewMdRoot) throw new Error('No Markdown folder is chosen.');
    previewMdFiles.set(path, text);
  },
  async remove(path: string): Promise<void> {
    if (isTauri()) return tauriInvoke('md_folder_remove', { path });
    if (!previewMdRoot) throw new Error('No Markdown folder is chosen.');
    previewMdFiles.delete(path);
  },
};

// ---------------- inbox folder (files become notes) ----------------
/** The browser preview keeps its "inbox folder" in memory for the session (tests and demos only). */
export const previewInboxFolder = new MemoryInboxFolder();
let previewInboxRoot: string | null = null;

/**
 * The folder is picked in the native dialog and remembered by the Rust core; page script can only
 * name `.md` files at its top level, read them and move them into `Noesis processed`.
 */
export const inboxFolder = {
  async choose(): Promise<string | null> {
    if (isTauri()) return tauriInvoke<string | null>('inbox_folder_choose');
    previewInboxRoot = 'memory://Inbox';
    return previewInboxRoot;
  },
  async current(): Promise<string | null> {
    if (isTauri()) return tauriInvoke<string | null>('inbox_folder_get');
    return previewInboxRoot;
  },
  async forget(): Promise<void> {
    if (isTauri()) return tauriInvoke('inbox_folder_forget');
    previewInboxRoot = null;
  },
  files: {
    async list() {
      if (isTauri()) return tauriInvoke<InboxListing>('inbox_folder_list');
      return previewInboxFolder.list();
    },
    async read(name) {
      if (!isTauri()) return previewInboxFolder.read(name);
      const { meta, payload } = unpackBinary<Omit<InboxRead, 'bytes'>>(await tauriInvoke<ArrayBuffer>('inbox_folder_read', { name }));
      return { ...meta, bytes: payload.slice() };
    },
    async move(name, target, { size, modified }) {
      if (isTauri()) return tauriInvoke<InboxMove>('inbox_folder_move', { name, target, size, modified });
      return previewInboxFolder.move(name, target, { size, modified });
    },
  } satisfies InboxFolderFiles as InboxFolderFiles,
};
