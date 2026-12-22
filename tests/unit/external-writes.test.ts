import '../../src/mcp/node/dom-shim';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  createExternalWriteMonitor,
  EXTERNAL_WRITE_ERROR_COOLDOWN_MS,
  readDataVersion,
  startExternalWriteLoop,
} from '../../src/app/externalWrites';
import { docFromParagraphs } from '../../src/core/doc';
import { NodeDriver } from '../../src/core/db/node-driver';
import { openStore } from '../../src/core/store';
import { openSidecar, type Sidecar } from '../../src/mcp/node/sidecar';
import { handleMcp, type McpContext } from '../../src/mcp/server';

const tempDirs: string[] = [];
const drivers: NodeDriver[] = [];
const sidecars: Sidecar[] = [];

async function openFilePair() {
  const dir = mkdtempSync(path.join(tmpdir(), 'noesis-ext-write-'));
  tempDirs.push(dir);
  const dbPath = path.join(dir, 'noesis.db');

  const appDriver = new NodeDriver(dbPath, { busyTimeoutMs: 5000 });
  drivers.push(appDriver);
  await appDriver.exec('PRAGMA journal_mode = WAL');
  const appRepos = await openStore(appDriver);
  const ws = await appRepos.workspaces.create('Main');

  // Enable mcpAutoApprove so sidecar update_page can commit without proposal files.
  await appRepos.settings.set('prefs', { mcpAutoApprove: true });

  const sidecar = await openSidecar({ dbPath, mode: 'readwrite', backupDir: null, proposalsDir: null });
  sidecars.push(sidecar);

  return { dir, dbPath, appRepos, appDriver, wsId: ws.id, sidecar };
}

afterEach(async () => {
  while (sidecars.length) await sidecars.pop()!.close();
  while (drivers.length) await drivers.pop()!.close();
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('createExternalWriteMonitor', () => {
  it('establishes a baseline and ignores unchanged reads (own writes)', async () => {
    let version = 1;
    const onExternalWrite = vi.fn();
    const monitor = createExternalWriteMonitor({
      readVersion: async () => version,
      onExternalWrite,
    });

    // First read only records baseline.
    expect(await monitor.check()).toBe(false);
    expect(onExternalWrite).not.toHaveBeenCalled();

    // Subsequent reads with the same version are ignored.
    expect(await monitor.check()).toBe(false);
    expect(await monitor.check()).toBe(false);
    expect(onExternalWrite).not.toHaveBeenCalled();

    // External version bump triggers once.
    version = 2;
    expect(await monitor.check()).toBe(true);
    expect(onExternalWrite).toHaveBeenCalledTimes(1);
    expect(onExternalWrite).toHaveBeenCalledWith(2);

    // Same version afterwards does not re-trigger.
    expect(await monitor.check()).toBe(false);
    expect(onExternalWrite).toHaveBeenCalledTimes(1);
  });

  it('never overlaps concurrent checks', async () => {
    let calls = 0;
    let release!: (v: number) => void;
    const onExternalWrite = vi.fn();

    const slowMonitor = createExternalWriteMonitor({
      readVersion: () => {
        calls++;
        if (calls === 1) return Promise.resolve(1);
        return new Promise<number>((resolve) => {
          release = resolve;
        });
      },
      onExternalWrite,
    });
    await slowMonitor.check(); // baseline = 1

    const first = slowMonitor.check();
    const second = slowMonitor.check();
    const third = slowMonitor.check();
    expect(calls).toBe(2); // only one in-flight read after baseline

    release(2);
    expect(await Promise.all([first, second, third])).toEqual([true, true, true]);
    expect(onExternalWrite).toHaveBeenCalledTimes(1);
    expect(onExternalWrite).toHaveBeenCalledWith(2);
  });

  it('handles reader failures without crashing or spamming errors', async () => {
    let now = 1_000_000;
    let shouldFail = false;
    let version = 1;
    const onExternalWrite = vi.fn();
    const onError = vi.fn();

    const monitor = createExternalWriteMonitor({
      readVersion: async () => {
        if (shouldFail) throw new Error('database is locked');
        return version;
      },
      onExternalWrite,
      now: () => now,
      onError,
    });

    // Baseline = 1
    expect(await monitor.check()).toBe(false);

    // Repeated failures inside the cooldown window report only once and never throw.
    shouldFail = true;
    expect(await monitor.check()).toBe(false);
    now += 3_000;
    expect(await monitor.check()).toBe(false);
    now += 3_000;
    expect(await monitor.check()).toBe(false);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onExternalWrite).not.toHaveBeenCalled();

    // After the cooldown elapses, another failure reports once more.
    now += EXTERNAL_WRITE_ERROR_COOLDOWN_MS;
    expect(await monitor.check()).toBe(false);
    expect(onError).toHaveBeenCalledTimes(2);

    // Recovering with a new version clears the error streak and emits the change.
    shouldFail = false;
    version = 2;
    expect(await monitor.check()).toBe(true);
    expect(onExternalWrite).toHaveBeenCalledWith(2);

    // A later failure reports immediately because the streak was reset.
    shouldFail = true;
    now += 3_000;
    expect(await monitor.check()).toBe(false);
    expect(onError).toHaveBeenCalledTimes(3);
  });
});

describe('SQLite PRAGMA data_version across app and sidecar connections', () => {
  it('ignores the app and in-app MCP host own writes while detecting external sidecar writes', async () => {
    const { appRepos, wsId, sidecar } = await openFilePair();
    const onExternalWrite = vi.fn();
    const monitor = createExternalWriteMonitor({
      readVersion: () => readDataVersion(appRepos.db),
      onExternalWrite,
    });

    // Baseline read.
    expect(await monitor.check()).toBe(false);

    // App's own repository writes do NOT increment PRAGMA data_version on app's connection.
    const ownPage = await appRepos.pages.create({ workspaceId: wsId, title: 'App page' });
    await appRepos.pages.saveContent(ownPage.id, docFromParagraphs(['Local body']));
    await appRepos.tasks.create({ workspaceId: wsId, title: 'Local task' });
    expect(await monitor.check()).toBe(false);
    expect(onExternalWrite).not.toHaveBeenCalled();

    // App's own in-app MCP host writes share appRepos.db and also must NOT trigger reloads.
    const hostCtx: McpContext = {
      repos: appRepos,
      workspaceId: wsId,
      client: 'In-app MCP',
      approve: async () => true,
      notify: () => undefined,
    };
    const hostRes = await handleMcp(
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'create_page', arguments: { title: 'In-app MCP page', markdown: 'Hello' } } },
      hostCtx,
    );
    expect((hostRes?.result as { isError?: boolean }).isError).toBeFalsy();
    expect(await monitor.check()).toBe(false);
    expect(onExternalWrite).not.toHaveBeenCalled();

    // External Node MCP sidecar commits on a separate connection -> detected!
    const extRes = await sidecar.handle({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'update_page', arguments: { page_id: ownPage.id, markdown: 'Edited by sidecar' } },
    });
    expect((extRes?.result as { isError?: boolean }).isError).toBeFalsy();
    expect(await monitor.check()).toBe(true);
    expect(onExternalWrite).toHaveBeenCalledTimes(1);

    // No further external writes -> no repeat notification.
    expect(await monitor.check()).toBe(false);
    expect(onExternalWrite).toHaveBeenCalledTimes(1);
  });
});

describe('page history and bodies written by somebody else', () => {
  async function setup() {
    const driver = new NodeDriver(':memory:');
    drivers.push(driver);
    const repos = await openStore(driver);
    const ws = await repos.workspaces.create('Main');
    const page = await repos.pages.create({ workspaceId: ws.id, title: 'Note', content: docFromParagraphs(['Base']) });
    return { driver, pages: repos.pages, id: page.id, base: page.content_json };
  }

  it('an autosave keeps a body it did not expect, and only that one', async () => {
    const { pages, id, base } = await setup();
    const outside = docFromParagraphs(['Outside']);
    await pages.saveContent(id, outside, 'Outside title');

    const mine = docFromParagraphs(['Mine']);
    expect(await pages.saveContent(id, mine, undefined, base)).toBe(true);
    expect((await pages.get(id))?.content_json).toBe(JSON.stringify(mine));
    const history = await pages.listSnapshots(id);
    expect(history[0]).toMatchObject({ title: 'Outside title', content_json: JSON.stringify(outside) });

    // The next autosaves expect what the previous one wrote.
    expect(await pages.saveContent(id, docFromParagraphs(['Mine, more']), undefined, JSON.stringify(mine))).toBe(false);
    expect(await pages.listSnapshots(id)).toHaveLength(history.length);
  });

  it('is no conflict when both sides wrote the same text', async () => {
    const { pages, id, base } = await setup();
    const same = docFromParagraphs(['Same']);
    await pages.saveContent(id, same);
    expect(await pages.saveContent(id, same, undefined, base)).toBe(false);
  });

  it('a kept body survives pruning even when older entries have later dates', async () => {
    const { driver, pages, id } = await setup();
    for (let i = 0; i < 20; i++)
      await driver.exec('INSERT INTO page_snapshots(page_id, title, content_json, created_at) VALUES (?,?,?,?)', [id, 'Old', `{"n":${i}}`, Date.now() + 86_400_000 + i]);
    await pages.saveSnapshot(id, 'Kept', '{"kept":true}');
    const history = await pages.listSnapshots(id);
    expect(history).toHaveLength(20);
    expect(history.map((s) => s.title)).toContain('Kept');
  });

  it('does not add the same body twice in a row', async () => {
    const { pages, id } = await setup();
    await pages.saveSnapshot(id, 'Note', '{"a":1}');
    await pages.saveSnapshot(id, 'Note', '{"a":1}');
    expect(await pages.listSnapshots(id)).toHaveLength(1);
  });

  it('an ordinary autosave does not read old bodies back', async () => {
    const { driver, pages, id } = await setup();
    await pages.saveContent(id, docFromParagraphs(['One']));
    const exec = vi.spyOn(driver, 'exec');
    await pages.saveContent(id, docFromParagraphs(['Two']));
    const reads = exec.mock.calls.map(([sql]) => sql).filter((sql) => /^\s*SELECT/.test(sql) && sql.includes('page_snapshots'));
    expect(reads.join()).not.toContain('content_json');
  });
});

describe('startExternalWriteLoop', () => {
  it('polls only while visible and checks immediately on focus and visibility restore', async () => {
    let visible = true;
    let version = 1;
    let onVisibility: (() => void) | undefined;
    let onFocus: (() => void) | undefined;
    const timer: { fn: (() => void) | null } = { fn: null };
    const onExternalWrite = vi.fn();
    const monitor = createExternalWriteMonitor({
      readVersion: async () => version,
      onExternalWrite,
    });

    const stop = startExternalWriteLoop({
      monitor,
      intervalMs: 3000,
      isVisible: () => visible,
      subscribeVisibility: (fn) => {
        onVisibility = fn;
        return () => { onVisibility = undefined; };
      },
      subscribeFocus: (fn) => {
        onFocus = fn;
        return () => { onFocus = undefined; };
      },
      setIntervalFn: (fn) => {
        timer.fn = fn;
        return 1 as unknown as ReturnType<typeof setInterval>;
      },
      clearIntervalFn: () => {
        timer.fn = null;
      },
    });

    const flushMicrotasks = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

    // Wait for initial baseline check.
    await flushMicrotasks();
    expect(timer.fn).not.toBeNull();

    // Interval tick detects external write while visible.
    version = 2;
    timer.fn?.();
    await flushMicrotasks();
    expect(onExternalWrite).toHaveBeenCalledTimes(1);

    // Going hidden clears the timer and suppresses polling.
    visible = false;
    onVisibility?.();
    expect(timer.fn).toBeNull();

    // Returning to visible restarts timer and checks immediately.
    version = 3;
    visible = true;
    onVisibility?.();
    await flushMicrotasks();
    expect(timer.fn).not.toBeNull();
    expect(onExternalWrite).toHaveBeenCalledTimes(2);

    // Focus triggers an immediate check.
    version = 4;
    onFocus?.();
    await flushMicrotasks();
    expect(onExternalWrite).toHaveBeenCalledTimes(3);

    stop();
    expect(timer.fn).toBeNull();
    expect(onVisibility).toBeUndefined();
    expect(onFocus).toBeUndefined();
  });
});
