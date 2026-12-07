import { describe, expect, it } from 'vitest';
import { Database } from '../../src/core/db/driver';
import { NodeDriver } from '../../src/core/db/node-driver';
import { LATEST_VERSION, migrate, migrations } from '../../src/core/db/migrations';
import { inspectBackup, restoreBackup } from '../../src/core/backup';
import { openStore } from '../../src/core/store';
import {
  AUTO_BACKUP_PREFIX,
  BEFORE_UPDATE_BACKUP_KEEP,
  BEFORE_UPDATE_BACKUP_PREFIX,
  LAST_RUN_VERSION_KEY,
  backupBeforeUpdate,
  beforeUpdateBackupNeeded,
  createMemoryBackupStore,
} from '../../src/app/maintenance';
import { memoryStore } from '../helpers';

describe('backup before an update', () => {
  it('is needed only when this start brings a migration or a new app version', () => {
    const base = { schemaFrom: 10, schemaTo: 10, lastRunVersion: '0.1.50', appVersion: '0.1.50' };
    expect(beforeUpdateBackupNeeded(base)).toBe(false);
    expect(beforeUpdateBackupNeeded({ ...base, schemaTo: 11 })).toBe(true);
    expect(beforeUpdateBackupNeeded({ ...base, appVersion: '0.1.51' })).toBe(true);
    // A brand-new database has nothing to protect.
    expect(beforeUpdateBackupNeeded({ ...base, schemaFrom: 0, schemaTo: 11 })).toBe(false);
    // First start of a build that records versions: no migration, unknown previous version.
    expect(beforeUpdateBackupNeeded({ ...base, lastRunVersion: null, appVersion: '0.1.51' })).toBe(false);
  });

  it('backs up the old schema before migrations run, and the backup restores', async () => {
    const driver = new NodeDriver();
    const old = new Database(driver);
    await migrate(old, migrations.slice(0, -1));
    const now = Date.now();
    await old.run('INSERT INTO workspaces(id, name, created_at, updated_at) VALUES (?,?,?,?)', ['w1', 'Work', now, now]);
    await old.run('INSERT INTO pages(id, workspace_id, title, content_text, created_at, updated_at) VALUES (?,?,?,?,?,?)', ['p1', 'w1', 'Kept page', 'body', now, now]);
    await old.run('INSERT INTO settings(key, value_json) VALUES (?, ?)', [LAST_RUN_VERSION_KEY, JSON.stringify('0.1.50')]);

    const store = createMemoryBackupStore();
    const seen: { from: number; to: number }[] = [];
    let schemaAtBackup = -1;
    const repos = await openStore(driver, {
      beforeMigrate: async (db, versions) => {
        seen.push(versions);
        const name = await backupBeforeUpdate(db, versions, { appVersion: '0.1.51', store, blobs: null });
        expect(name?.startsWith(BEFORE_UPDATE_BACKUP_PREFIX)).toBe(true);
        schemaAtBackup = Number((await db.get<{ v: number }>('SELECT MAX(version) AS v FROM schema_migrations'))?.v);
      },
    });

    expect(seen).toEqual([{ from: LATEST_VERSION - 1, to: LATEST_VERSION }]);
    expect(schemaAtBackup).toBe(LATEST_VERSION - 1); // taken before the migration
    const [saved] = await store.list();
    expect(saved.kind).toBe('before-update');
    const bytes = await store.read(saved.name);
    const { manifest } = await inspectBackup(bytes);
    expect(manifest.schemaVersion).toBe(LATEST_VERSION - 1);

    // The migrated database can be put back to exactly what the previous version had.
    await repos.pages.updateMeta('p1', { title: 'Changed after the update' });
    await restoreBackup(repos.db, bytes, null);
    expect((await repos.pages.get('p1'))?.title).toBe('Kept page');
  });

  it('takes no backup when nothing changed since the last run', async () => {
    const repos = await memoryStore();
    await repos.settings.set(LAST_RUN_VERSION_KEY, '0.1.50');
    const store = createMemoryBackupStore();
    const name = await backupBeforeUpdate(repos.db, { from: LATEST_VERSION, to: LATEST_VERSION }, { appVersion: '0.1.50', store, blobs: null });
    expect(name).toBeNull();
    expect(await store.list()).toEqual([]);
  });

  it('keeps the newest before-update backups and leaves automatic backups alone', async () => {
    const repos = await memoryStore();
    const store = createMemoryBackupStore();
    await store.save(new Uint8Array([1]), { kind: 'auto', keep: 3, label: 'automatic backup', now: Date.UTC(2026, 0, 1) });
    for (let i = 0; i < BEFORE_UPDATE_BACKUP_KEEP + 2; i++) {
      await repos.settings.set(LAST_RUN_VERSION_KEY, `0.1.${i}`);
      await backupBeforeUpdate(repos.db, { from: LATEST_VERSION, to: LATEST_VERSION }, { appVersion: `0.1.${i + 1}`, store, blobs: null, now: Date.UTC(2026, 0, 2, 0, i) });
    }
    const names = (await store.list()).map((e) => e.name);
    expect(names.filter((n) => n.startsWith(BEFORE_UPDATE_BACKUP_PREFIX))).toHaveLength(BEFORE_UPDATE_BACKUP_KEEP);
    expect(names.filter((n) => n.startsWith(AUTO_BACKUP_PREFIX))).toHaveLength(1);
  });
});
