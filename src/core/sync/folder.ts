/**
 * Shared-folder transport for sync (docs/architecture/sync-design.md, option A).
 *
 * The user picks a folder that OneDrive, Dropbox, Google Drive or Syncthing already syncs.
 * Noesis keeps this layout inside it:
 *
 *   workspace.json                       format, key-derivation salt and a passphrase check
 *   devices/<device id>/ops-<after>-<seqTo>.bin   encrypted batches, written once, never changed
 *   devices/<device id>/ack.bin          what this PC has merged from the others (for clean-up later)
 *
 * Each PC writes only to its own `devices/<id>/` folder and never rewrites a batch file, so the
 * cloud client never has to resolve two PCs editing the same file. Every file except
 * workspace.json is encrypted with AES-GCM under a key derived from the sync passphrase; the
 * file's path is bound in as additional data so files cannot be swapped or renamed unnoticed.
 *
 * File access goes through `SyncFolderIO`, so tests use an in-memory folder and the desktop
 * app a Rust-side folder the user picked in a native dialog.
 */
import type { Database } from '../db/driver';
import { applyBatches, exportBatch, markExported, syncStatus, type ApplyResult, type SyncBatch } from './engine';

export interface SyncFolderIO {
  /** Names of the entries (files or folders) in `dir`, relative to the sync folder; [] when it does not exist. */
  list(dir: string): Promise<string[]>;
  /** The file's bytes, or null when it does not exist (yet). */
  read(path: string): Promise<Uint8Array | null>;
  /** Writes the whole file at once (temp file + rename), creating missing folders. */
  write(path: string, bytes: Uint8Array): Promise<void>;
}

export const FOLDER_FORMAT = 'noesis-sync-folder';
const KDF_ITERATIONS = 600_000;
const MAGIC = new TextEncoder().encode('NSY1');
const CHECK_TEXT = 'noesis-sync-passphrase-check';
const MIN_PASSPHRASE = 8;

interface WorkspaceFile {
  format: typeof FOLDER_FORMAT;
  version: 1;
  kdf: { name: 'PBKDF2-SHA256'; iterations: number; salt: string };
  /** CHECK_TEXT encrypted with the workspace key: tells a wrong passphrase from a damaged file. */
  check: string;
}

export class WrongPassphraseError extends Error {
  constructor() {
    super('The sync passphrase does not match the one used for this sync folder.');
  }
}

export interface SyncFolderSession {
  io: SyncFolderIO;
  key: CryptoKey;
}

const DEVICE_RE = /^[A-Za-z0-9_-]{1,64}$/;
const BATCH_RE = /^ops-(\d{12})-(\d{12})\.bin$/;
const pad = (n: number) => String(n).padStart(12, '0');
export const batchFileName = (b: Pick<SyncBatch, 'after' | 'seqTo'>) => `ops-${pad(b.after)}-${pad(b.seqTo)}.bin`;

/** WebCrypto wants buffers backed by a plain ArrayBuffer. */
const own = (u: Uint8Array): Uint8Array<ArrayBuffer> => new Uint8Array(u);

const toB64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));
const fromB64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function deriveKey(passphrase: string, salt: Uint8Array, iterations: number): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(passphrase.normalize('NFC')), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt: own(salt), iterations }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

export async function encryptFile(key: CryptoKey, path: string, plain: Uint8Array): Promise<Uint8Array> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(path) }, key, own(plain)));
  const out = new Uint8Array(MAGIC.length + iv.length + ct.length);
  out.set(MAGIC, 0);
  out.set(iv, MAGIC.length);
  out.set(ct, MAGIC.length + iv.length);
  return out;
}

/** Null when the file is not a complete, authentic Noesis sync file for this path and key. */
export async function decryptFile(key: CryptoKey, path: string, bytes: Uint8Array): Promise<Uint8Array | null> {
  if (bytes.length < MAGIC.length + 12 + 16 || MAGIC.some((b, i) => bytes[i] !== b)) return null;
  try {
    const iv = bytes.subarray(MAGIC.length, MAGIC.length + 12);
    const ct = bytes.subarray(MAGIC.length + 12);
    return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: own(iv), additionalData: new TextEncoder().encode(path) }, key, own(ct)));
  } catch {
    return null;
  }
}

function parseWorkspace(bytes: Uint8Array): WorkspaceFile {
  let w: WorkspaceFile;
  try {
    w = JSON.parse(new TextDecoder().decode(bytes)) as WorkspaceFile;
  } catch {
    throw new Error('workspace.json in the sync folder is damaged.');
  }
  if (w?.format !== FOLDER_FORMAT) throw new Error('This folder is not a Noesis sync folder.');
  if (w.version !== 1) throw new Error('This sync folder was created by a newer Noesis. Update Noesis on this PC to continue syncing.');
  if (w.kdf?.name !== 'PBKDF2-SHA256' || !Number.isInteger(w.kdf.iterations) || w.kdf.iterations < 100_000 || w.kdf.iterations > 10_000_000) {
    throw new Error('workspace.json in the sync folder is damaged.');
  }
  return w;
}

/**
 * Opens the sync folder with the passphrase. An empty folder is set up the first time
 * (`create`); a folder that already holds Noesis data must match the passphrase.
 */
export async function openSyncFolder(io: SyncFolderIO, passphrase: string, opts: { create?: boolean; iterations?: number } = {}): Promise<SyncFolderSession> {
  const existing = await io.read('workspace.json');
  if (existing) {
    const w = parseWorkspace(existing);
    const key = await deriveKey(passphrase, fromB64(w.kdf.salt), w.kdf.iterations);
    const check = await decryptFile(key, 'workspace.json', fromB64(w.check));
    if (!check || new TextDecoder().decode(check) !== CHECK_TEXT) throw new WrongPassphraseError();
    return { io, key };
  }
  if (!opts.create) throw new Error('The sync folder has no Noesis data yet.');
  if (passphrase.length < MIN_PASSPHRASE) throw new Error(`Use a sync passphrase of at least ${MIN_PASSPHRASE} characters.`);
  if ((await io.list('devices')).length) throw new Error('The sync folder holds batches but no workspace.json. Pick another folder or restore the file.');
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iterations = opts.iterations ?? KDF_ITERATIONS;
  const key = await deriveKey(passphrase, salt, iterations);
  const check = await encryptFile(key, 'workspace.json', new TextEncoder().encode(CHECK_TEXT));
  const w: WorkspaceFile = { format: FOLDER_FORMAT, version: 1, kdf: { name: 'PBKDF2-SHA256', iterations, salt: toB64(salt) }, check: toB64(check) };
  await io.write('workspace.json', new TextEncoder().encode(JSON.stringify(w, null, 2)));
  return { io, key };
}

/** Writes every change not yet in the folder as batch files. Returns how many batches were written. */
export async function pushChanges(db: Database, s: SyncFolderSession): Promise<number> {
  const { device } = await syncStatus(db);
  if (!DEVICE_RE.test(device)) throw new Error('Sync is not set up on this PC.');
  let written = 0;
  for (let i = 0; i < 1000; i++) {
    const batch = await exportBatch(db);
    if (!batch) break;
    const path = `devices/${device}/${batchFileName(batch)}`;
    await s.io.write(path, await encryptFile(s.key, path, new TextEncoder().encode(JSON.stringify(batch))));
    await markExported(db, batch.seqTo);
    written++;
  }
  return written;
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
  for (const device of await s.io.list('devices')) {
    if (!DEVICE_RE.test(device) || device === me) continue;
    for (const name of (await s.io.list(`devices/${device}`)).sort()) {
      const m = BATCH_RE.exec(name);
      if (!m || Number(m[2]) <= (have.get(device) ?? 0)) continue;
      const path = `devices/${device}/${name}`;
      const bytes = await s.io.read(path);
      const plain = bytes && (await decryptFile(s.key, path, bytes));
      let batch: SyncBatch | null = null;
      try {
        batch = plain ? (JSON.parse(new TextDecoder().decode(plain)) as SyncBatch) : null;
      } catch {
        batch = null;
      }
      // The name and the sealed content must agree: a batch filed under another PC is not merged.
      if (!batch || batch.device !== device || batch.after !== Number(m[1]) || batch.seqTo !== Number(m[2])) {
        unreadable.push(path);
        continue;
      }
      batches.push(batch);
    }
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
      throw new Error('Another PC uses the same sync identity as this one (a copied Noesis folder?). Reset sync on one of them.');
    }
  }
}

async function writeAck(db: Database, s: SyncFolderSession, me: string) {
  const { peers } = await syncStatus(db);
  const path = `devices/${me}/ack.bin`;
  const body = JSON.stringify({ device: me, seen: Object.fromEntries(peers.map((p) => [p.device, p.seq])) });
  await s.io.write(path, await encryptFile(s.key, path, new TextEncoder().encode(body)));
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
