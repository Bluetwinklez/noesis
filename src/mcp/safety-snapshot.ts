/**
 * Per-database cooldown for "before AI changes" safety snapshots.
 *
 * Ensures a backup is taken before the first approved destructive MCP action
 * on a database within a 30-minute window, without slowing down subsequent
 * edits in the same burst.
 */

export const SAFETY_SNAPSHOT_WINDOW_MS = 30 * 60 * 1000;

interface SafetySnapshotThrottleOptions<Key extends object> {
  /** Cooldown window per database in milliseconds (default: 30 minutes). */
  windowMs?: number;
  /** Injectable clock returning epoch milliseconds (default: Date.now). */
  now?: () => number;
  /** Live preference check; when false, snapshots are skipped (default: always true). */
  isEnabled?: () => boolean;
  takeSnapshot: (database: Key) => Promise<unknown>;
}

export class SafetySnapshotThrottle<Key extends object> {
  private readonly windowMs: number;
  private readonly now: () => number;
  private readonly isEnabled: () => boolean;
  private readonly takeSnapshot: (database: Key) => Promise<unknown>;
  private readonly lastSnapshotAt = new WeakMap<Key, number>();
  private readonly inFlight = new WeakMap<Key, Promise<void>>();

  constructor(options: SafetySnapshotThrottleOptions<Key>) {
    this.windowMs = options.windowMs ?? SAFETY_SNAPSHOT_WINDOW_MS;
    this.now = options.now ?? (() => Date.now());
    this.isEnabled = options.isEnabled ?? (() => true);
    this.takeSnapshot = options.takeSnapshot;
  }

  /**
   * Takes a safety snapshot if enabled and no snapshot was taken for this database
   * within `windowMs`. Returns `true` when a new snapshot was written, `false`
   * when skipped because the setting is off or a recent snapshot already exists.
   */
  async maybeSnapshot(database: Key): Promise<boolean> {
    if (!this.isEnabled()) return false;
    const pending = this.inFlight.get(database);
    if (pending) {
      await pending;
      return false;
    }
    const current = this.now();
    const prev = this.lastSnapshotAt.get(database);
    if (prev !== undefined && current - prev < this.windowMs) {
      return false;
    }
    const run = (async () => {
      await this.takeSnapshot(database);
      this.lastSnapshotAt.set(database, this.now());
    })();
    this.inFlight.set(database, run);
    try {
      await run;
      return true;
    } finally {
      this.inFlight.delete(database);
    }
  }
}
