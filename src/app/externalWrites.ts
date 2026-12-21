/**
 * Detects SQLite database commits made by another process (for example the Node MCP sidecar)
 * while the desktop app is open. Uses SQLite's per-connection `PRAGMA data_version`, which
 * increments only when a different connection commits, so the app's own writes (including the
 * in-app MCP host) never trigger reloads. Views, open editors included, refresh on `bump()`.
 */
import type { Database } from '../core/db/driver';
import { isDesktopApp } from '../lib/platform';
import { useApp } from './state';

export const EXTERNAL_WRITE_POLL_MS = 3_000;
export const EXTERNAL_WRITE_ERROR_COOLDOWN_MS = 60_000;

export interface ExternalWriteMonitorOptions {
  /** Reads the connection-local change counter (e.g. `PRAGMA data_version`). */
  readVersion: () => Promise<number | null>;
  /** Invoked when the counter changes after the initial baseline read. */
  onExternalWrite: (version: number) => Promise<void> | void;
  /** Clock used to throttle error reporting. Defaults to `Date.now`. */
  now?: () => number;
  /** Optional error callback, rate-limited while checks keep failing. */
  onError?: (error: unknown) => void;
  errorCooldownMs?: number;
}

export interface ExternalWriteMonitor {
  /** Checks for an external write. Concurrent calls share the active check and never overlap. */
  check(): Promise<boolean>;
}

/** Reads `PRAGMA data_version` from SQLite, returning `null` if unavailable. */
export async function readDataVersion(db: Pick<Database, 'get'>): Promise<number | null> {
  const row = await db.get<Record<string, unknown>>('PRAGMA data_version');
  if (!row) return null;
  const raw = 'data_version' in row ? row.data_version : Object.values(row)[0];
  const value = typeof raw === 'number' || typeof raw === 'bigint' ? Number(raw) : NaN;
  return Number.isFinite(value) ? value : null;
}

/**
 * Pure external-write detector with injectable reader and clock:
 * - establishes a baseline on the first valid read without firing `onExternalWrite`,
 * - coalesces concurrent `check()` calls so reads/reconciliations never overlap,
 * - catches and throttles errors so failing checks never crash the app or spam logs.
 */
export function createExternalWriteMonitor(options: ExternalWriteMonitorOptions): ExternalWriteMonitor {
  const now = options.now ?? Date.now;
  const cooldown = options.errorCooldownMs ?? EXTERNAL_WRITE_ERROR_COOLDOWN_MS;
  let lastVersion: number | null = null;
  let lastErrorAt: number | null = null;
  let inFlight: Promise<boolean> | null = null;

  const runCheck = async (): Promise<boolean> => {
    try {
      const version = await options.readVersion();
      if (version === null || !Number.isFinite(version)) return false;
      lastErrorAt = null;
      if (lastVersion === null) {
        lastVersion = version;
        return false;
      }
      if (version === lastVersion) return false;
      lastVersion = version;
      await options.onExternalWrite(version);
      return true;
    } catch (error) {
      const t = now();
      if (options.onError && (lastErrorAt === null || t - lastErrorAt >= cooldown)) {
        lastErrorAt = t;
        try {
          options.onError(error);
        } catch {
          // Never let an error reporter break future checks.
        }
      }
      return false;
    }
  };

  return {
    check() {
      inFlight ??= runCheck().finally(() => {
        inFlight = null;
      });
      return inFlight;
    },
  };
}

export interface ExternalWriteLoopOptions {
  monitor: ExternalWriteMonitor;
  intervalMs?: number;
  isVisible: () => boolean;
  subscribeVisibility?: (onChange: () => void) => () => void;
  subscribeFocus?: (onFocus: () => void) => () => void;
  setIntervalFn?: (fn: () => void, ms: number) => ReturnType<typeof setInterval>;
  clearIntervalFn?: (id: ReturnType<typeof setInterval>) => void;
}

/**
 * Drives periodic checks while the window is visible and immediate checks on focus / visibility
 * restoration. Injectable timers and event subscriptions keep the scheduling testable.
 */
export function startExternalWriteLoop(options: ExternalWriteLoopOptions): () => void {
  const intervalMs = options.intervalMs ?? EXTERNAL_WRITE_POLL_MS;
  const setTimer = options.setIntervalFn ?? ((fn, ms) => setInterval(fn, ms));
  const clearTimer = options.clearIntervalFn ?? ((id) => clearInterval(id));
  let timer: ReturnType<typeof setInterval> | null = null;
  let stopped = false;

  const tick = () => {
    if (stopped || !options.isVisible()) return;
    void options.monitor.check();
  };

  const syncTimer = () => {
    if (stopped) return;
    if (options.isVisible()) {
      timer ??= setTimer(tick, intervalMs);
    } else if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
  };

  // Capture the baseline version right away at startup, then keep polling while visible.
  void options.monitor.check();
  syncTimer();

  const offVisibility = options.subscribeVisibility?.(() => {
    syncTimer();
    if (!stopped && options.isVisible()) void options.monitor.check();
  });
  const offFocus = options.subscribeFocus?.(() => {
    if (!stopped) void options.monitor.check();
  });

  return () => {
    if (stopped) return;
    stopped = true;
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
    offVisibility?.();
    offFocus?.();
  };
}

let stopWatcher: (() => void) | null = null;

/** Desktop-only: polls `PRAGMA data_version` every 3s while visible and immediately on focus. */
export function startExternalWriteWatcher(): () => void {
  if (stopWatcher || !isDesktopApp() || typeof window === 'undefined' || typeof document === 'undefined') {
    return stopWatcher ?? (() => {});
  }
  const monitor = createExternalWriteMonitor({
    readVersion: async () => {
      const db = useApp.getState().repos?.db;
      return db ? readDataVersion(db) : null;
    },
    onExternalWrite: () => useApp.getState().bump(),
    onError: (err) => console.warn('external write check', err),
  });
  const stopLoop = startExternalWriteLoop({
    monitor,
    intervalMs: EXTERNAL_WRITE_POLL_MS,
    isVisible: () => document.visibilityState === 'visible',
    subscribeVisibility: (onChange) => {
      document.addEventListener('visibilitychange', onChange);
      return () => document.removeEventListener('visibilitychange', onChange);
    },
    subscribeFocus: (onFocus) => {
      window.addEventListener('focus', onFocus);
      return () => window.removeEventListener('focus', onFocus);
    },
  });
  stopWatcher = () => {
    stopLoop();
    stopWatcher = null;
  };
  return stopWatcher;
}
