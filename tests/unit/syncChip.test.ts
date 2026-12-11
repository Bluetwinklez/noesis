import { describe, expect, it } from 'vitest';
import { syncChipState, type SyncChipInput } from '../../src/lib/syncChip';
import { isNetworkFailure } from '../../src/core/sync/onedrive';

const base: SyncChipInput = { mode: 'on', running: false, offline: false, needs: null, lastError: null, conflicts: 0, lastSyncAt: null };

describe('phone sync chip', () => {
  it('stays hidden until sync is set up', () => {
    expect(syncChipState({ ...base, mode: 'off' })).toEqual({ kind: 'hidden' });
    expect(syncChipState({ ...base, mode: undefined })).toEqual({ kind: 'hidden' });
    expect(syncChipState({ ...base, mode: '' })).toEqual({ kind: 'hidden' });
  });

  it('says paused before anything else', () => {
    expect(syncChipState({ ...base, mode: 'paused', needs: 'code', offline: true })).toEqual({ kind: 'paused' });
  });

  it('puts the step that waits for the person first, then offline, then progress', () => {
    expect(syncChipState({ ...base, needs: 'code', offline: true, running: true })).toEqual({ kind: 'needsCode' });
    expect(syncChipState({ ...base, offline: true, running: true, lastError: 'x' })).toEqual({ kind: 'offline' });
    expect(syncChipState({ ...base, running: true, lastError: 'x', conflicts: 2 })).toEqual({ kind: 'syncing' });
    expect(syncChipState({ ...base, lastError: 'x', conflicts: 2 })).toEqual({ kind: 'problem' });
    expect(syncChipState({ ...base, conflicts: 2, lastSyncAt: 5 })).toEqual({ kind: 'conflicts', n: 2 });
  });

  it('shows when the last round finished, or that none has yet', () => {
    expect(syncChipState({ ...base, lastSyncAt: 1234 })).toEqual({ kind: 'synced', at: 1234 });
    expect(syncChipState(base)).toEqual({ kind: 'notYet' });
  });
});

describe('network failures', () => {
  it('recognises what fetch throws with no connection, in each engine', () => {
    expect(isNetworkFailure(new TypeError('Failed to fetch'))).toBe(true); // Chromium, Android WebView
    expect(isNetworkFailure(new TypeError('Load failed'))).toBe(true); // Safari, iOS WKWebView
    expect(isNetworkFailure(new TypeError('NetworkError when attempting to fetch resource.'))).toBe(true); // Firefox
  });

  it('does not hide real errors as offline', () => {
    expect(isNetworkFailure(new Error('Failed to fetch'))).toBe(false);
    expect(isNetworkFailure(new TypeError("Cannot read properties of undefined (reading 'id')"))).toBe(false);
    expect(isNetworkFailure('Failed to fetch')).toBe(false);
  });
});
