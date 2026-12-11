import { describe, expect, it } from 'vitest';
import type { Repos } from '../../src/core/store';
import { enableSync, syncStatus } from '../../src/core/sync/engine';
import {
  createPassphraseSyncFolder,
  createSyncFolder,
  decryptFile,
  encryptFile,
  inspectSyncFolder,
  memoryFolder,
  openFile,
  openSyncFolder,
  PassphraseNeededError,
  pullChanges,
  pushChanges,
  switchToSyncCode,
  SyncCodeNeededError,
  syncWithFolder,
  WrongPassphraseError,
  WrongSyncCodeError,
  type SyncFolderSession,
} from '../../src/core/sync/folder';
import { generateSyncCode, InvalidSyncCodeError } from '../../src/core/sync/syncCode';
import { memoryStore } from '../helpers';

const PASS = 'correct horse battery';
const ITER = 100_000;
// A fixed, valid sync code (BIP39 test vector), so failures are reproducible.
const CODE = 'hamster diagram private dutch cause delay private meat slide toddler razor book happy fancy gospel tennis maple dilemma loan word shrug inflict delay length';

/**
 * A format-1 folder written by the Noesis release before sync codes (passphrase PASS, 100,000
 * PBKDF2 iterations) and one file it sealed, to prove that the switch keeps such files readable.
 */
const V1_WORKSPACE = "{\n  \"format\": \"noesis-sync-folder\",\n  \"version\": 1,\n  \"kdf\": {\n    \"name\": \"PBKDF2-SHA256\",\n    \"iterations\": 100000,\n    \"salt\": \"rOCNnPQRuaH7UTV+tuTOLg==\"\n  },\n  \"check\": \"TlNZMetPVqdSa/xmVat2K0D1apntHTrH8SIme1G2LBoYO3xiGe5I7qTdloEKhqwg2haiGS1pxJG41Ivi\"\n}";
const V1_FILE = { path: "devices/old-pc/ops-000000000000-000000000001.bin", sealed: "TlNZMeoCeDWOBCziM3ucPF/FqdJQNMsvx2hU0gOWo7RRbLq+k96A9tCv8g9Aq0ijcb4VySxFtwbK", text: 'written before sync codes' };
const fromB64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function pc(name: string): Promise<Repos> {
  const repos = await memoryStore();
  await enableSync(repos.db, { deviceName: name });
  return repos;
}

async function newPage(r: Repos, title: string) {
  const ws = (await r.db.get<{ id: string }>('SELECT id FROM workspaces LIMIT 1')) ?? (await r.workspaces.create('Main'));
  return r.pages.create({ workspaceId: ws.id, title });
}

async function titles(r: Repos) {
  return (await r.db.all<{ title: string }>('SELECT title FROM pages WHERE deleted_at IS NULL ORDER BY title')).map((x) => x.title);
}

describe('sync folder', () => {
  it('sets up an empty folder with a sync code and rejects a wrong or mistyped code', async () => {
    const io = memoryFolder();
    expect(await inspectSyncFolder(io)).toBe('empty');
    await expect(openSyncFolder(io, { code: CODE })).rejects.toThrow(/no Noesis data/);
    await expect(createSyncFolder(io, CODE.replace('hamster', 'diagram'))).rejects.toBeInstanceOf(InvalidSyncCodeError);
    expect(io.files.size).toBe(0);
    await createSyncFolder(io, CODE);
    expect(await inspectSyncFolder(io)).toBe('code');
    const ws = JSON.parse(new TextDecoder().decode(io.files.get('workspace.json')!));
    expect(ws).toMatchObject({ format: 'noesis-sync-folder', version: 2, kdf: { name: 'HKDF-SHA256' } });
    for (const word of CODE.split(' ')) expect(JSON.stringify(ws)).not.toContain(word);
    await expect(createSyncFolder(io, CODE)).rejects.toThrow(/already holds/);
    await expect(openSyncFolder(io, { code: await generateSyncCode() })).rejects.toBeInstanceOf(WrongSyncCodeError);
    await expect(openSyncFolder(io, { passphrase: PASS })).rejects.toBeInstanceOf(SyncCodeNeededError);
    // Typed in capitals, with numbering, or only the first four letters of each word.
    const typed = CODE.split(' ').map((w, i) => `${i + 1}. ${w.slice(0, 4).toUpperCase()}`).join('\n');
    await expect(openSyncFolder(io, { code: typed })).resolves.toMatchObject({ kind: 'code' });
  });

  it('gives each folder its own random data key, so two folders with the same code do not share files', async () => {
    const one = memoryFolder();
    const two = memoryFolder();
    const s1 = await createSyncFolder(one, CODE);
    const s2 = await createSyncFolder(two, CODE);
    const path = 'devices/x/ops-000000000000-000000000001.bin';
    const sealed = await encryptFile(s1.key, path, new TextEncoder().encode('{}'));
    expect(await decryptFile(s2.key, path, sealed)).toBeNull();
  });

  it('carries pages between two PCs through encrypted files', async () => {
    const io = memoryFolder();
    const a = await pc('Desk');
    const b = await pc('Laptop');
    const sa = await createSyncFolder(io, CODE);
    const sb = await openSyncFolder(io, { code: CODE });
    await newPage(a, 'Secret recipe');
    await syncWithFolder(a.db, sa);
    // Nothing readable leaks into the folder.
    for (const [path, bytes] of io.files) {
      if (path !== 'workspace.json') expect(new TextDecoder().decode(bytes)).not.toContain('Secret recipe');
    }
    const res = await syncWithFolder(b.db, sb);
    expect(res.pull.unreadable).toEqual([]);
    expect(await titles(b)).toContain('Secret recipe');
    const id = (await b.db.get<{ id: string }>(`SELECT id FROM pages WHERE title = 'Secret recipe'`))!.id;
    expect(res.pull.changedBodies).toContain(id);
    // A second round finds nothing new.
    const again = await syncWithFolder(b.db, sb);
    expect(again.pull.batches).toBe(0);
  });

  it('converges three PCs that edit offline and sync in any order', async () => {
    const io = memoryFolder();
    const pcs = [await pc('A'), await pc('B'), await pc('C')];
    const sessions: SyncFolderSession[] = [];
    sessions.push(await createSyncFolder(io, CODE));
    for (let i = 1; i < 3; i++) sessions.push(await openSyncFolder(io, { code: CODE }));
    for (const [i, r] of pcs.entries()) {
      await newPage(r, `From ${'ABC'[i]}`);
    }
    for (const order of [[2, 0, 1], [1, 2, 0], [0, 1, 2]]) {
      for (const i of order) await syncWithFolder(pcs[i].db, sessions[i]);
    }
    const expected = await titles(pcs[0]);
    expect(expected).toEqual(expect.arrayContaining(['From A', 'From B', 'From C']));
    for (const r of pcs) expect(await titles(r)).toEqual(expected);
  });

  it('skips files that are still uploading or were tampered with, and retries them later', async () => {
    const io = memoryFolder();
    const a = await pc('A');
    const b = await pc('B');
    const sa = await createSyncFolder(io, CODE);
    const sb = await openSyncFolder(io, { code: CODE });
    await newPage(a, 'Late arrival');
    await pushChanges(a.db, sa);
    const [path, full] = [...io.files].find(([p]) => p.includes('/ops-'))!;
    io.files.set(path, full.subarray(0, full.length - 5)); // half uploaded
    const first = await pullChanges(b.db, sb);
    expect(first.unreadable).toEqual([path]);
    expect(await titles(b)).not.toContain('Late arrival');
    io.files.set(path, full);
    const second = await pullChanges(b.db, sb);
    expect(second.unreadable).toEqual([]);
    expect(await titles(b)).toContain('Late arrival');
  });

  it('binds each file to its path: a batch moved under another name is refused', async () => {
    const io = memoryFolder();
    const s = await createSyncFolder(io, CODE);
    const sealed = await encryptFile(s.key, 'devices/x/ops-000000000000-000000000001.bin', new TextEncoder().encode('{}'));
    expect(await decryptFile(s.key, 'devices/x/ops-000000000000-000000000001.bin', sealed)).not.toBeNull();
    expect(await decryptFile(s.key, 'devices/y/ops-000000000000-000000000001.bin', sealed)).toBeNull();
  });

  it('notices a copied PC writing under the same identity', async () => {
    const io = memoryFolder();
    const a = await pc('A');
    const s = await createSyncFolder(io, CODE);
    const { device } = await syncStatus(a.db);
    io.files.set(`devices/${device}/ops-000000000500-000000000600.bin`, new Uint8Array([1, 2, 3]));
    await expect(pullChanges(a.db, s)).rejects.toThrow(/same sync identity/);
  });
  it('still opens a passphrase folder made by an earlier Noesis and reads its files', async () => {
    const io = memoryFolder();
    io.files.set('workspace.json', new TextEncoder().encode(V1_WORKSPACE));
    expect(await inspectSyncFolder(io)).toBe('passphrase');
    await expect(openSyncFolder(io, { passphrase: 'not the passphrase' })).rejects.toBeInstanceOf(WrongPassphraseError);
    await expect(openSyncFolder(io, { code: CODE })).rejects.toBeInstanceOf(PassphraseNeededError);
    const s = await openSyncFolder(io, { passphrase: PASS });
    expect(s.kind).toBe('passphrase');
    const plain = await openFile(s, V1_FILE.path, fromB64(V1_FILE.sealed));
    expect(new TextDecoder().decode(plain!)).toBe(V1_FILE.text);
  });

  it('switches a passphrase folder to a sync code in place: old files stay readable, new ones need the code', async () => {
    const io = memoryFolder();
    io.files.set('workspace.json', new TextEncoder().encode(V1_WORKSPACE));
    io.files.set(V1_FILE.path, fromB64(V1_FILE.sealed));
    await expect(switchToSyncCode(io, 'not the passphrase', CODE)).rejects.toBeInstanceOf(WrongPassphraseError);
    expect(await inspectSyncFolder(io)).toBe('passphrase');
    const oldSession = await openSyncFolder(io, { passphrase: PASS });

    const s = await switchToSyncCode(io, PASS, CODE);
    expect(await inspectSyncFolder(io)).toBe('code');
    await expect(switchToSyncCode(io, PASS, CODE)).rejects.toBeInstanceOf(SyncCodeNeededError);
    await expect(openSyncFolder(io, { passphrase: PASS })).rejects.toBeInstanceOf(SyncCodeNeededError);
    const reopened = await openSyncFolder(io, { code: CODE });
    for (const session of [s, reopened]) {
      expect(new TextDecoder().decode((await openFile(session, V1_FILE.path, io.files.get(V1_FILE.path)!))!)).toBe(V1_FILE.text);
    }
    // A file sealed after the switch is out of reach of the old passphrase key.
    const path = 'devices/x/ops-000000000001-000000000002.bin';
    const sealed = await encryptFile(reopened.key, path, new TextEncoder().encode('after the switch'));
    expect(await openFile(oldSession, path, sealed)).toBeNull();
    expect(new TextDecoder().decode((await openFile(reopened, path, sealed))!)).toBe('after the switch');
  });

  it('keeps PCs in step across the switch: one PC switches, the other joins with the code and nothing is lost', async () => {
    const io = memoryFolder();
    const a = await pc('Desk');
    const b = await pc('Laptop');
    const sa = await createPassphraseSyncFolder(io, PASS, { iterations: ITER });
    const sbOld = await openSyncFolder(io, { passphrase: PASS });
    await newPage(a, 'Before the switch');
    await syncWithFolder(a.db, sa);
    await syncWithFolder(b.db, sbOld);
    expect(await titles(b)).toContain('Before the switch');

    // Desk switches. Laptop has not restarted yet: it still writes with the old key.
    const sa2 = await switchToSyncCode(io, PASS, CODE);
    await newPage(b, 'Laptop, old key');
    await syncWithFolder(b.db, sbOld);
    await newPage(a, 'Desk, sync code');
    await syncWithFolder(a.db, sa2);
    expect(await titles(a)).toContain('Laptop, old key');

    // After a restart Laptop's stored passphrase no longer opens the folder; with the code it catches up.
    await expect(openSyncFolder(io, { passphrase: PASS })).rejects.toBeInstanceOf(SyncCodeNeededError);
    const sb2 = await openSyncFolder(io, { code: CODE });
    const res = await syncWithFolder(b.db, sb2);
    expect(res.pull.unreadable).toEqual([]);
    await syncWithFolder(a.db, sa2);
    expect(await titles(a)).toEqual(await titles(b));
    expect(await titles(b)).toEqual(expect.arrayContaining(['Before the switch', 'Laptop, old key', 'Desk, sync code']));
  });
});
