// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DEFAULT_PREFS, useApp } from '../../src/app/state';
import { runBeforeAiBackup } from '../../src/app/maintenance';
import { createMcpContext, startMcp, stopMcp, useMcpApprovals } from '../../src/mcp/host';
import { handleMcp } from '../../src/mcp/server';
import { memoryStore } from '../helpers';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => ({ running: true })) }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => undefined) }));
vi.mock('../../src/lib/platform', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/lib/platform')>(),
  isTauri: () => true,
}));
vi.mock('../../src/app/maintenance', () => ({ runBeforeAiBackup: vi.fn(async () => null) }));

beforeEach(async () => {
  const repos = await memoryStore();
  const workspaceId = (await repos.workspaces.create('Test workspace')).id;
  useApp.setState({ repos, workspaceId, prefs: { ...DEFAULT_PREFS, mcpEnabled: true, mcpApproval: 'all' } });
  vi.clearAllMocks();
  await startMcp();
});

afterEach(async () => {
  await stopMcp();
});

it('cancels queued approvals and invalidates their MCP contexts even after restarting', async () => {
  const ctx = createMcpContext('Agent');
  const page = await ctx.repos.pages.create({ workspaceId: ctx.workspaceId, title: 'Original' });
  const request = {
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'rename_page', arguments: { page_id: page.id, title: 'Pending title' } },
  };
  const pending = handleMcp(request, ctx);
  await vi.waitFor(() => expect(useMcpApprovals.getState().queue).toHaveLength(1));
  const [approval] = useMcpApprovals.getState().queue;
  const stop = stopMcp();
  expect(useMcpApprovals.getState().queue).toHaveLength(0);
  approval.resolve(true);
  expect((await pending)?.result).toMatchObject({ isError: true });
  await stop;
  await startMcp();
  expect((await handleMcp(request, ctx))?.result).toMatchObject({
    isError: true, content: [{ text: 'The MCP connection is disabled.' }],
  });
  expect((await ctx.repos.pages.get(page.id))?.title).toBe('Original');
});

it('risky level applies low-risk changes directly but still queues high-risk ones', async () => {
  useApp.setState((state) => ({ prefs: { ...state.prefs, mcpApproval: 'risky' } }));
  const ctx = createMcpContext('Agent');
  const page = await ctx.repos.pages.create({ workspaceId: ctx.workspaceId, title: 'Original' });
  const call = (name: string, args: Record<string, unknown>) =>
    handleMcp({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, ctx);
  await call('rename_page', { page_id: page.id, title: 'Renamed' });
  expect(useMcpApprovals.getState().queue).toHaveLength(0);
  expect((await ctx.repos.pages.get(page.id))?.title).toBe('Renamed');
  const pending = call('trash_page', { page_id: page.id });
  await vi.waitFor(() => expect(useMcpApprovals.getState().queue).toHaveLength(1));
  expect(useMcpApprovals.getState().queue[0].risk).toBe('high');
  useMcpApprovals.getState().queue[0].resolve(false);
  expect((await pending)?.result).toMatchObject({ isError: true });
});

it('level all queues even low-risk changes', async () => {
  const ctx = createMcpContext('Agent');
  const page = await ctx.repos.pages.create({ workspaceId: ctx.workspaceId, title: 'Original' });
  const pending = handleMcp({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'rename_page', arguments: { page_id: page.id, title: 'X' } } }, ctx);
  await vi.waitFor(() => expect(useMcpApprovals.getState().queue).toHaveLength(1));
  useMcpApprovals.getState().queue[0].resolve(false);
  await pending;
});

it('coalesces host safety snapshots across differing client labels', async () => {
  useApp.setState((state) => ({ prefs: { ...state.prefs, backupBeforeAi: true } }));
  const first = createMcpContext('First agent');
  const second = createMcpContext('Second agent');
  await Promise.all([
    first.beforeDestructive?.({ client: first.client, action: 'trash_page' }),
    second.beforeDestructive?.({ client: second.client, action: 'merge_pages' }),
  ]);
  expect(runBeforeAiBackup).toHaveBeenCalledTimes(1);
  expect(runBeforeAiBackup).toHaveBeenCalledWith({ db: first.repos.db, recordTimestamp: true });
});

it('blocks an already approved MCP write when the endpoint is disabled before the mutation', async () => {
  useApp.setState((state) => ({ prefs: { ...state.prefs, mcpApproval: 'none' } }));
  const ctx = createMcpContext('Agent');
  const page = await ctx.repos.pages.create({ workspaceId: ctx.workspaceId, title: 'Original' });
  ctx.beforeDestructive = async () => {
    useApp.setState((state) => ({ prefs: { ...state.prefs, mcpEnabled: false } }));
  };
  const response = await handleMcp({
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'trash_page', arguments: { page_id: page.id } },
  }, ctx);
  expect(response?.result).toMatchObject({ isError: true, content: [{ text: 'The MCP connection is disabled.' }] });
  expect((await ctx.repos.pages.get(page.id))?.deleted_at).toBeNull();
});
