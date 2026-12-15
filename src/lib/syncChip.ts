/** What the phone's sync chip says, from the sync mode and the latest round. Kept apart from React so it can be tested. */
export type SyncChipState =
  | { kind: 'hidden' }
  | { kind: 'paused' }
  | { kind: 'needsCode' }
  | { kind: 'offline' }
  | { kind: 'syncing' }
  | { kind: 'problem' }
  | { kind: 'conflicts'; n: number }
  | { kind: 'synced'; at: number }
  | { kind: 'notYet' };

export interface SyncChipInput {
  mode: string | null | undefined;
  running: boolean;
  offline: boolean;
  needs: string | null;
  lastError: string | null;
  conflicts: number;
  lastSyncAt: number | null;
}

/**
 * The order is what the person can act on first: a stop that waits for them (the code), then why
 * nothing moves (offline), then progress, then problems and conflicts, then the quiet "synced".
 */
export function syncChipState(s: SyncChipInput): SyncChipState {
  if (s.mode !== 'on' && s.mode !== 'paused') return { kind: 'hidden' };
  if (s.mode === 'paused') return { kind: 'paused' };
  if (s.needs) return { kind: 'needsCode' };
  if (s.offline) return { kind: 'offline' };
  if (s.running) return { kind: 'syncing' };
  if (s.lastError) return { kind: 'problem' };
  if (s.conflicts > 0) return { kind: 'conflicts', n: s.conflicts };
  return s.lastSyncAt ? { kind: 'synced', at: s.lastSyncAt } : { kind: 'notYet' };
}
