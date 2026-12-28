/**
 * Shared-folder transport for sync (docs/architecture/sync-design.md, option A).
 *
 * The user picks a folder that OneDrive, Dropbox, Google Drive or Syncthing already syncs.
 * Noesis keeps this layout inside it:
 *
 *   workspace.json                       format, key-derivation salt and the wrapped folder keys
 *   devices/<device id>/ops-<after>-<seqTo>.bin   encrypted batches, written once, never changed
 *   devices/<device id>/ack.bin          what this PC has merged from the others (for clean-up later)
 *
 * Each PC writes only to its own `devices/<id>/` folder and never rewrites a batch file, so the
 * cloud client never has to resolve two PCs editing the same file. Every file except
 * workspace.json is encrypted with AES-GCM; the file's path is bound in as additional data so
 * files cannot be swapped or renamed unnoticed.
 *
 * Keys (format 2, the "sync code" format, modelled on Brave Sync):
 * - Noesis makes a sync code: 24 BIP39 words for 32 random bytes (`syncCode.ts`). The user
 *   writes it down and types it on the other PCs; nobody picks a password.
 * - HKDF-SHA256(code bytes, salt from workspace.json) gives the code key. It only unwraps the
 *   folder's random 256-bit data key, which seals every batch file ("NSY2" files). A wrong code
 *   fails to unwrap, which tells it from a damaged file.
 * - A folder made by an earlier Noesis (format 1) used a PBKDF2 key from a passphrase the user
 *   chose ("NSY1" files). `switchToSyncCode` turns it into format 2 in place: the old key is
 *   kept, wrapped under the code key, so old batch files stay readable without being rewritten;
 *   new files use the new data key, which only the sync code opens.
 *
 * File access goes through `SyncFolderIO`, so tests use an in-memory folder and the desktop
 * app a Rust-side folder the user picked in a native dialog.
 */
import type { Database } from '../db/driver';
import { applyBatches, exportBatch, markExported, syncStatus, type ApplyResult, type SyncBatch } from './engine';
import { syncCodeToBytes } from './syncCode';

export interface SyncFolderIO {
  /** Names of the entries (files or folders) in `dir`, relative to the sync folder; [] when it does not exist. */
  list(dir: string): Promise<string[]>;
  /** The file's bytes, or null when it does not exist (yet). */
  read(path: string): Promise<Uint8Array | null>;
  /** Writes the whole file at once (temp file + rename), creating missing folders. */
  write(path: string, bytes: Uint8Array): Promise<void>;
  /** Several files at once, where that is cheaper than one by one; missing files are left out. */
  readMany?(paths: string[]): Promise<Map<string, Uint8Array>>;
  /** Roughly how many characters of changes to put in one batch, where file size is limited. */
  readonly batchChars?: number;
}

/** A transport that writes files once (relay.ts) already has other bytes under this path. */
export class SyncFileExistsError extends Error {
  constructor() {
    super('This sync file already exists.');
    this.name = 'SyncFileExistsError';
  }
}

export const FOLDER_FORMAT = 'noesis-sync-folder';
const KDF_ITERATIONS = 600_000;
const enc = (s: string) => new TextEncoder().encode(s);
/** Files sealed with a format-1 passphrase key. */
const MAGIC_V1 = enc('NSY1');
/** Files sealed with a format-2 data key. */
const MAGIC_V2 = enc('NSY2');
const CHECK_TEXT = 'noesis-sync-passphrase-check';
const HKDF_INFO = 'noesis-sync-folder code key v2';
const MIN_PASSPHRASE = 8;

interface WorkspaceV1 {
  format: typeof FOLDER_FORMAT;
  version: 1;
  kdf: { name: 'PBKDF2-SHA256'; iterations: number; salt: string };
  /** CHECK_TEXT encrypted with the workspace key: tells a wrong passphrase from a damaged file. */
  check: string;
}

interface WorkspaceV2 {
  format: typeof FOLDER_FORMAT;
  version: 2;
  kdf: { name: 'HKDF-SHA256'; salt: string; info: string };
  /** 32-byte keys sealed with the code key: `data` seals new files, `legacy` opens format-1 files. */
  keys: { data: string; legacy?: string };
}

type WorkspaceFile = WorkspaceV1 | WorkspaceV2;

/** What a chosen folder holds: nothing yet, a sync-code folder, or an older passphrase folder. */
export type SyncFolderKind = 'empty' | 'code' | 'passphrase';

/** The secret this PC keeps in the credential store and opens the folder with. */
export type SyncSecret = { code: string } | { passphrase: string };

export class WrongPassphraseError extends Error {
  constructor() {
    super('The sync passphrase does not match the one used for this sync folder.');
  }
}

export class WrongSyncCodeError extends Error {
  constructor() {
    super('This sync code does not belong to this sync folder. Use the code shown on a PC that already syncs.');
  }
}

/** The folder was switched to a sync code (perhaps on another PC); the passphrase no longer opens it. */
export class SyncCodeNeededError extends Error {
  constructor() {
    super('This sync folder now uses a sync code. Enter the 24-word sync code to continue syncing.');
  }
}

/** The folder still uses a passphrase from an earlier Noesis. */
export class PassphraseNeededError extends Error {
  constructor() {
    super('This sync folder still uses a sync passphrase. Enter it to continue; you can switch to a sync code afterwards.');
  }
}

export interface SyncFolderSession {
  io: SyncFolderIO;
  kind: 'code' | 'passphrase';
  /** The key new files are sealed with. */
  key: CryptoKey;
  /** Opens "NSY2" files (sync-code folders). */
  dataKey: CryptoKey | null;
  /** Opens "NSY1" files (passphrase folders, and files written before a switch to a sync code). */
  legacyKey: CryptoKey | null;
}

const DEVICE_RE = /^[A-Za-z0-9_-]{1,64}$/;
const BATCH_RE = /^ops-(\d{12})-(\d{12})\.bin$/;
const pad = (n: number) => String(n).padStart(12, '0');
export const batchFileName = (b: Pick<SyncBatch, 'after' | 'seqTo'>) => `ops-${pad(b.after)}-${pad(b.seqTo)}.bin`;

/** WebCrypto wants buffers backed by a plain ArrayBuffer. */
const own = (u: Uint8Array): Uint8Array<ArrayBuffer> => new Uint8Array(u);

const toB64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));
const fromB64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

const aesKey = (raw: Uint8Array) => crypto.subtle.importKey('raw', own(raw), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);

/** The 32 bytes of a format-1 key (PBKDF2-SHA256 of the passphrase), exactly as format 1 derived it. */
async function passphraseKeyBytes(passphrase: string, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
  const base = await crypto.subtle.importKey('raw', enc(passphrase.normalize('NFC')), 'PBKDF2', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: own(salt), iterations }, base, 256));
}

/** The key that wraps a format-2 folder's keys, from the sync code's 32 bytes. */
async function codeKey(code: string, w: Pick<WorkspaceV2, 'kdf'>): Promise<CryptoKey> {
  const seed = await syncCodeToBytes(code);
  const base = await crypto.subtle.importKey('raw', own(seed), 'HKDF', false, ['deriveKey']);
  seed.fill(0);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: own(fromB64(w.kdf.salt)), info: enc(w.kdf.info) },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

export async function encryptFile(key: CryptoKey, path: string, plain: Uint8Array, magic: Uint8Array = MAGIC_V2): Promise<Uint8Array> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc(path) }, key, own(plain)));
  const out = new Uint8Array(magic.length + iv.length + ct.length);
  out.set(magic, 0);
  out.set(iv, magic.length);
  out.set(ct, magic.length + iv.length);
  return out;
}

const fileMagic = (bytes: Uint8Array): 1 | 2 | null => {
  const is = (m: Uint8Array) => bytes.length >= m.length && m.every((b, i) => bytes[i] === b);
  return is(MAGIC_V1) ? 1 : is(MAGIC_V2) ? 2 : null;
};

/** Null when the file is not a complete, authentic Noesis sync file for this path and key. */
export async function decryptFile(key: CryptoKey, path: string, bytes: Uint8Array): Promise<Uint8Array | null> {
  if (bytes.length < 4 + 12 + 16 || !fileMagic(bytes)) return null;
  try {
    const iv = bytes.subarray(4, 4 + 12);
    const ct = bytes.subarray(4 + 12);
    return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: own(iv), additionalData: enc(path) }, key, own(ct)));
  } catch {
    return null;
  }
}

/** Seals a file for this folder with the key new files use. */
export function sealFile(s: SyncFolderSession, path: string, plain: Uint8Array): Promise<Uint8Array> {
  return encryptFile(s.key, path, plain, s.kind === 'code' ? MAGIC_V2 : MAGIC_V1);
}

/** Opens a file of this folder with the key its header names; null when it cannot be read (yet). */
export async function openFile(s: SyncFolderSession, path: string, bytes: Uint8Array): Promise<Uint8Array | null> {
  const key = fileMagic(bytes) === 2 ? s.dataKey : fileMagic(bytes) === 1 ? s.legacyKey : null;
  return key ? decryptFile(key, path, bytes) : null;
}

function parseWorkspace(bytes: Uint8Array): WorkspaceFile {
  let w: WorkspaceFile;
  try {
    w = JSON.parse(new TextDecoder().decode(bytes)) as WorkspaceFile;
  } catch {
    throw new Error('workspace.json in the sync folder is damaged.');
  }
  if (w?.format !== FOLDER_FORMAT) throw new Error('This folder is not a Noesis sync folder.');
  if (w.version === 1) {
    if (w.kdf?.name !== 'PBKDF2-SHA256' || !Number.isInteger(w.kdf.iterations) || w.kdf.iterations < 100_000 || w.kdf.iterations > 10_000_000 || typeof w.check !== 'string') {
      throw new Error('workspace.json in the sync folder is damaged.');
    }
    return w;
  }
  if (w.version === 2) {
    // `info` must be ours: whoever stores this file could otherwise pick one that turns the code key
    // into another key derived from the same code, such as the sign-in secret the relay is sent.
    if (w.kdf?.name !== 'HKDF-SHA256' || typeof w.kdf.salt !== 'string' || w.kdf.info !== HKDF_INFO || typeof w.keys?.data !== 'string') {
      throw new Error('workspace.json in the sync folder is damaged.');
    }
    return w;
  }
  throw new Error('This sync folder was created by a newer Noesis. Update Noesis on this PC to continue syncing.');
}

/** Tells an empty folder from a sync-code folder and an older passphrase folder. */
export async function inspectSyncFolder(io: SyncFolderIO): Promise<SyncFolderKind> {
  const existing = await io.read('workspace.json');
  if (!existing) {
    if ((await io.list('devices')).length) throw new Error('The sync folder holds batches but no workspace.json. Pick another folder or restore the file.');
    return 'empty';
  }
  return parseWorkspace(existing).version === 2 ? 'code' : 'passphrase';
}

async function openPassphrase(w: WorkspaceV1, passphrase: string): Promise<{ key: CryptoKey; bytes: Uint8Array }> {
  const bytes = await passphraseKeyBytes(passphrase, fromB64(w.kdf.salt), w.kdf.iterations);
  const key = await aesKey(bytes);
  const check = await decryptFile(key, 'workspace.json', fromB64(w.check));
  if (!check || new TextDecoder().decode(check) !== CHECK_TEXT) throw new WrongPassphraseError();
  return { key, bytes };
}

async function unwrap(k: CryptoKey, name: 'data' | 'legacy', sealed: string): Promise<CryptoKey | null> {
  const raw = await decryptFile(k, `workspace.json#${name}`, fromB64(sealed));
  if (!raw || raw.length !== 32) return null;
  const key = await aesKey(raw);
  raw.fill(0);
  return key;
}

/**
 * Opens a sync folder that already holds Noesis data, with the sync code (format 2) or the
 * passphrase of an older folder (format 1). Throws `SyncCodeNeededError` or
 * `PassphraseNeededError` when the secret is of the other kind.
 */
export async function openSyncFolder(io: SyncFolderIO, secret: SyncSecret): Promise<SyncFolderSession> {
  const existing = await io.read('workspace.json');
  if (!existing) throw new Error('The sync folder has no Noesis data yet.');
  const w = parseWorkspace(existing);
  if (w.version === 1) {
    if (!('passphrase' in secret)) throw new PassphraseNeededError();
    const { key } = await openPassphrase(w, secret.passphrase);
    return { io, kind: 'passphrase', key, dataKey: null, legacyKey: key };
  }
  if (!('code' in secret)) throw new SyncCodeNeededError();
  const k = await codeKey(secret.code, w);
  const dataKey = await unwrap(k, 'data', w.keys.data);
  if (!dataKey) throw new WrongSyncCodeError();
  const legacyKey = w.keys.legacy ? await unwrap(k, 'legacy', w.keys.legacy) : null;
  if (w.keys.legacy && !legacyKey) throw new Error('workspace.json in the sync folder is damaged.');
  return { io, kind: 'code', key: dataKey, dataKey, legacyKey };
}

async function writeCodeWorkspace(io: SyncFolderIO, code: string, legacyBytes: Uint8Array | null): Promise<SyncFolderSession> {
  const kdf = { name: 'HKDF-SHA256' as const, salt: toB64(crypto.getRandomValues(new Uint8Array(16))), info: HKDF_INFO };
  const k = await codeKey(code, { kdf });
  const data = crypto.getRandomValues(new Uint8Array(32));
  const w: WorkspaceV2 = {
    format: FOLDER_FORMAT,
    version: 2,
    kdf,
    keys: {
      data: toB64(await encryptFile(k, 'workspace.json#data', data)),
      ...(legacyBytes ? { legacy: toB64(await encryptFile(k, 'workspace.json#legacy', legacyBytes)) } : {}),
    },
  };
  const dataKey = await aesKey(data);
  data.fill(0);
  const legacyKey = legacyBytes ? await aesKey(legacyBytes) : null;
  await io.write('workspace.json', enc(JSON.stringify(w, null, 2)));
  return { io, kind: 'code', key: dataKey, dataKey, legacyKey };
}

/** Sets up an empty folder for syncing with a sync code that `generateSyncCode` made. */
export async function createSyncFolder(io: SyncFolderIO, code: string): Promise<SyncFolderSession> {
  await syncCodeToBytes(code); // a mistyped code would lock everyone out
  if ((await inspectSyncFolder(io)) !== 'empty') throw new Error('This folder already holds Noesis sync data. Join it with its sync code instead.');
  return writeCodeWorkspace(io, code, null);
}

/**
 * Switches an older passphrase folder to a sync code, in place. Old batch files stay readable
 * (their key is kept, wrapped under the code); new files use a fresh data key. Do this on one
 * PC only: the other PCs then ask for the sync code. A PC that still runs an older Noesis
 * keeps writing files the others can read until it restarts, then asks to be updated.
 */
export async function switchToSyncCode(io: SyncFolderIO, passphrase: string, code: string): Promise<SyncFolderSession> {
  await syncCodeToBytes(code);
  const existing = await io.read('workspace.json');
  if (!existing) throw new Error('The sync folder has no Noesis data yet.');
  const w = parseWorkspace(existing);
  if (w.version !== 1) throw new SyncCodeNeededError();
  const { bytes } = await openPassphrase(w, passphrase);
  try {
    return await writeCodeWorkspace(io, code, bytes);
  } finally {
    bytes.fill(0);
  }
}

/**
 * Sets up an empty folder in the older passphrase format. Noesis no longer offers this; it is
 * kept so tests can check the switch from folders that earlier versions made.
 */
export async function createPassphraseSyncFolder(io: SyncFolderIO, passphrase: string, opts: { iterations?: number } = {}): Promise<SyncFolderSession> {
  if (passphrase.length < MIN_PASSPHRASE) throw new Error(`Use a sync passphrase of at least ${MIN_PASSPHRASE} characters.`);
  if ((await inspectSyncFolder(io)) !== 'empty') throw new Error('This folder already holds Noesis sync data.');
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iterations = opts.iterations ?? KDF_ITERATIONS;
  const key = await aesKey(await passphraseKeyBytes(passphrase, salt, iterations));
  const check = await encryptFile(key, 'workspace.json', enc(CHECK_TEXT), MAGIC_V1);
  const w: WorkspaceV1 = { format: FOLDER_FORMAT, version: 1, kdf: { name: 'PBKDF2-SHA256', iterations, salt: toB64(salt) }, check: toB64(check) };
  await io.write('workspace.json', enc(JSON.stringify(w, null, 2)));
  return { io, kind: 'passphrase', key, dataKey: null, legacyKey: key };
}

/** Writes every change not yet in the folder as batch files. Returns how many batches were written. */
export async function pushChanges(db: Database, s: SyncFolderSession): Promise<number> {
  const { device } = await syncStatus(db);
  if (!DEVICE_RE.test(device)) throw new Error('Sync is not set up on this PC.');
  let written = 0;
  for (let i = 0; i < 1000; i++) {
    const batch = await exportBatch(db, undefined, s.io.batchChars);
    if (!batch) break;
    const path = `devices/${device}/${batchFileName(batch)}`;
    try {
      await s.io.write(path, await sealFile(s, path, enc(JSON.stringify(batch))));
    } catch (e) {
      // An earlier try may have arrived although its answer did not. Sealing uses a fresh random IV,
      // so the bytes differ; the changes inside must be the same.
      if (!(e instanceof SyncFileExistsError)) throw e;
      if (!(await holdsBatch(s, path, batch))) throw new Error(SAME_IDENTITY);
    }
    await markExported(db, batch.seqTo);
    written++;
  }
  return written;
}

const SAME_IDENTITY = 'Another PC uses the same sync identity as this one (a copied Noesis folder?). Reset sync on one of them.';

/** True when the stored file at `path` carries exactly the changes of `batch`. */
async function holdsBatch(s: SyncFolderSession, path: string, batch: SyncBatch): Promise<boolean> {
  const bytes = await s.io.read(path);
  const plain = bytes && (await openFile(s, path, bytes));
  if (!plain) return false;
  const stored = JSON.parse(new TextDecoder().decode(plain)) as SyncBatch;
  return stored.device === batch.device && stored.after === batch.after && stored.seqTo === batch.seqTo && JSON.stringify(stored.ops) === JSON.stringify(batch.ops);
}

export interface PullResult extends ApplyResult {
  /** Files that could not be read or decrypted yet (still uploading, or damaged); tried again next time. */
  unreadable: string[];
}

/** Reads the other PCs' new batch files and merges them. */
export async function pullChanges(db: Database, s: SyncFolderSession): Promise<PullResult> {
  const status = await syncStatus(db);
  const me = status.device;
  const have = new Map(status.peers.map((p) => [p.device, p.seq]));
  const batches: SyncBatch[] = [];
  const unreadable: string[] = [];
  const wanted: { path: string; device: string; after: number; seqTo: number }[] = [];
  for (const device of await s.io.list('devices')) {
    if (!DEVICE_RE.test(device) || device === me) continue;
    for (const name of (await s.io.list(`devices/${device}`)).sort()) {
      const m = BATCH_RE.exec(name);
      if (!m || Number(m[2]) <= (have.get(device) ?? 0)) continue;
      wanted.push({ path: `devices/${device}/${name}`, device, after: Number(m[1]), seqTo: Number(m[2]) });
    }
  }
  const many = wanted.length && s.io.readMany ? await s.io.readMany(wanted.map((w) => w.path)) : null;
  for (const { path, device, after, seqTo } of wanted) {
    const bytes = many ? (many.get(path) ?? null) : await s.io.read(path);
    const plain = bytes && (await openFile(s, path, bytes));
    let batch: SyncBatch | null = null;
    try {
      batch = plain ? (JSON.parse(new TextDecoder().decode(plain)) as SyncBatch) : null;
    } catch {
      batch = null;
    }
    // The name and the sealed content must agree: a batch filed under another PC is not merged.
    if (!batch || batch.device !== device || batch.after !== after || batch.seqTo !== seqTo) {
      unreadable.push(path);
      continue;
    }
    batches.push(batch);
  }
  await checkOwnFolder(db, s, me);
  const res = await applyBatches(db, batches);
  if (res.batches) await writeAck(db, s, me);
  return { ...res, unreadable };
}

/** A batch in this PC's folder that this PC never wrote means another PC uses the same identity. */
async function checkOwnFolder(db: Database, s: SyncFolderSession, me: string) {
  const sent = Math.max(
    Number((await db.get<{ value: string }>(`SELECT value FROM sync_meta WHERE key = 'exported'`))?.value) || 0,
    Number((await db.get<{ value: string }>(`SELECT value FROM sync_meta WHERE key = 'inflight'`))?.value) || 0,
  );
  for (const name of await s.io.list(`devices/${me}`)) {
    const m = BATCH_RE.exec(name);
    if (m && Number(m[2]) > sent) {
      throw new Error(SAME_IDENTITY);
    }
  }
}

async function writeAck(db: Database, s: SyncFolderSession, me: string) {
  const { peers } = await syncStatus(db);
  const path = `devices/${me}/ack.bin`;
  const body = JSON.stringify({ device: me, seen: Object.fromEntries(peers.map((p) => [p.device, p.seq])) });
  await s.io.write(path, await sealFile(s, path, enc(body)));
}

export interface SyncRunResult {
  pushed: number;
  pull: PullResult;
}

/** One round: send local changes, merge the others', then send what merging changed. */
export async function syncWithFolder(db: Database, s: SyncFolderSession): Promise<SyncRunResult> {
  let pushed = await pushChanges(db, s);
  const pull = await pullChanges(db, s);
  pushed += await pushChanges(db, s);
  return { pushed, pull };
}

/** An in-memory folder shared by several simulated PCs (tests, browser preview). */
export function memoryFolder(files = new Map<string, Uint8Array>()): SyncFolderIO & { files: Map<string, Uint8Array> } {
  return {
    files,
    async list(dir) {
      const prefix = dir ? `${dir}/` : '';
      const names = new Set<string>();
      for (const p of files.keys()) if (p.startsWith(prefix)) names.add(p.slice(prefix.length).split('/')[0]);
      return [...names];
    },
    async read(path) {
      return files.get(path)?.slice() ?? null;
    },
    async write(path, bytes) {
      files.set(path, bytes.slice());
    },
  };
}
