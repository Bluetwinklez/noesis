// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_PREFS, useApp } from '../../src/app/state';
import { loadSettings, savePrefs } from '../../src/app/services';
import { legacyAutoApprove, needsApproval, resolveMcpApproval } from '../../src/mcp/approval';
import { handleMcp, type ApprovalRequest, type McpContext } from '../../src/mcp/server';
import { memoryStore } from '../helpers';

describe('approval policy', () => {
  it('asks according to the level and the risk', () => {
    expect(needsApproval('all', 'low')).toBe(true);
    expect(needsApproval('all', 'high')).toBe(true);
    expect(needsApproval('risky', 'low')).toBe(false);
    expect(needsApproval('risky', 'high')).toBe(true);
    expect(needsApproval('none', 'low')).toBe(false);
    expect(needsApproval('none', 'high')).toBe(false);
  });

  it('migrates the old boolean without ever loosening it', () => {
    expect(resolveMcpApproval({ mcpAutoApprove: true })).toBe('none');
    expect(resolveMcpApproval({ mcpAutoApprove: false })).toBe('all');
    expect(resolveMcpApproval({})).toBe('all');
    expect(resolveMcpApproval(null)).toBe('all');
    expect(resolveMcpApproval({ mcpApproval: 'risky', mcpAutoApprove: false })).toBe('risky');
    expect(resolveMcpApproval({ mcpApproval: 'all', mcpAutoApprove: true })).toBe('all');
    expect(resolveMcpApproval({ mcpApproval: 'bogus', mcpAutoApprove: true })).toBe('all');
    // An older app version switched asking back on: the stricter value wins.
    expect(resolveMcpApproval({ mcpApproval: 'none', mcpAutoApprove: false })).toBe('all');
    expect(resolveMcpApproval({ mcpApproval: 'none', mcpAutoApprove: true })).toBe('none');
    expect(resolveMcpApproval({ mcpAutoApprove: 'yes' })).toBe('all');
    expect(legacyAutoApprove('none')).toBe(true);
    expect(legacyAutoApprove('risky')).toBe(false);
    expect(legacyAutoApprove('all')).toBe(false);
  });
});

describe('approval pref persistence', () => {
  beforeEach(async () => {
    useApp.setState({ repos: await memoryStore(), prefs: { ...DEFAULT_PREFS } });
    window.matchMedia = (() => ({ matches: false }) as unknown as MediaQueryList) as typeof window.matchMedia;
  });

  it('loadSettings migrates stored mcpAutoApprove', async () => {
    const { settings } = useApp.getState().repos!;
    await settings.set('prefs', { mcpAutoApprove: true });
    await loadSettings();
    expect(useApp.getState().prefs.mcpApproval).toBe('none');
    await settings.set('prefs', { mcpAutoApprove: false });
    await loadSettings();
    expect(useApp.getState().prefs.mcpApproval).toBe('all');
    await settings.set('prefs', {});
    await loadSettings();
    expect(useApp.getState().prefs.mcpApproval).toBe('all');
    await settings.set('prefs', { mcpApproval: 'risky' });
    await loadSettings();
    expect(useApp.getState().prefs.mcpApproval).toBe('risky');
    await settings.set('prefs', { mcpApproval: 'weird', mcpAutoApprove: true });
    await loadSettings();
    expect(useApp.getState().prefs.mcpApproval).toBe('all');
  });

  it('savePrefs keeps the legacy mcpAutoApprove in step', async () => {
    const { settings } = useApp.getState().repos!;
    for (const [level, legacy] of [['none', true], ['risky', false], ['all', false]] as const) {
      await savePrefs({ mcpApproval: level });
      const saved = await settings.get<{ mcpApproval: string; mcpAutoApprove: boolean }>('prefs', {} as never);
      expect(saved).toMatchObject({ mcpApproval: level, mcpAutoApprove: legacy });
    }
  });
});

describe('tool risk', () => {
  it('classifies every approval-gated tool', async () => {
    const s = await memoryStore();
    const ws = (await s.workspaces.create('W')).id;
    const a = await s.pages.create({ workspaceId: ws, title: 'A' });
    const b = await s.pages.create({ workspaceId: ws, title: 'B' });
    const c = await s.pages.create({ workspaceId: ws, title: 'C' });
    const seen: Record<string, string> = {};
    const ctx: McpContext = {
      repos: s,
      workspaceId: ws,
      client: 'T',
      approve: async (r: ApprovalRequest) => {
        seen[r.action] = r.risk;
        return false;
      },
      notify: vi.fn(),
    };
    const call = (name: string, args: Record<string, unknown>) =>
      handleMcp({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, ctx);
    await call('rename_page', { page_id: a.id, title: 'X' });
    await call('move_page', { page_id: a.id, parent_id: b.id });
    await call('append_to_page', { page_id: a.id, markdown: 'x' });
    await call('update_page', { page_id: a.id, markdown: 'x' });
    await call('merge_pages', { target_id: a.id, source_ids: [c.id] });
    await call('trash_page', { page_id: a.id });
    expect(seen).toEqual({ rename: 'low', move: 'low', append: 'high', replace: 'high', merge: 'high', trash: 'high' });
  });
});

afterEach(() => vi.restoreAllMocks());
