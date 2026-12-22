/**
 * Node MCP sidecar: the Noesis MCP server (`src/mcp/server.ts`) running in plain Node on top of
 * `node:sqlite`, without the Tauri shell.
 *
 * Why it exists: the MCP tools are pure TypeScript, only the transport lives in Rust. On
 * machines where Windows blocks the unsigned `noesis.exe` (Smart App Control) the desktop app
 * cannot start, so AI agents could not reach the notes. Node itself is signed and `node:sqlite`
 * is built in, so this process works without any new executable or native module.
 *
 * Safety rules (this opens the user's real database):
 *  - the schema version must match this build exactly, otherwise the server is read-only;
 *    it never migrates a database (only the desktop app does that);
 *  - in read-write mode a consistent backup copy is taken (and verified) before anything is
 *    written; if that fails the server falls back to read-only;
 *  - changing existing pages needs the same approval as in the app: it is honoured only when
 *    the approval level (`prefs.mcpApproval`, or the older `prefs.mcpAutoApprove`)
 *    does not require asking for it, otherwise the request is declined and saved as a proposal file for review;
 *  - text written by agents is masked for secrets before it reaches the database.
 */
import './dom-shim'; // must stay first: DOMPurify and TipTap look for `window` when they load
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { Database, type Executor } from '../../core/db/driver';
import { NodeDriver } from '../../core/db/node-driver';
import { createRepos, type Repos } from '../../core/store';
import { normalizeMcpPermissions } from '../../app/state';
import { parseJson } from '../../lib/util';
import { needsApproval, resolveMcpApproval } from '../approval';
import { handleMcp, ToolError, type ApprovalRequest, type JsonRpcResponse } from '../server';
import { BUSY_TIMEOUT_MS, readSchemaVersion, schemaReadOnlyReason, takeBackup } from './db-guard';
import { maskDeep, maskSecrets } from './mask';

export type SidecarMode = 'readwrite' | 'readonly';

export interface SidecarOptions {
  dbPath: string;
  /** Requested mode; the effective mode can be stricter (schema mismatch, failed backup). */
  mode?: SidecarMode;
  /** Where the pre-write backup goes. Defaults to `<db folder>/backups`. Pass null to skip (tests only). */
  backupDir?: string | null;
  /** Where declined change requests are saved for review. Pass null to keep none. */
  proposalsDir?: string | null;
  workspaceId?: string;
  log?: (message: string) => void;
}

export interface SidecarInfo {
  mode: SidecarMode;
  requestedMode: SidecarMode;
  schemaVersion: number;
  workspaceId: string;
  backupPath: string | null;
  /** Why the effective mode is stricter than requested, when it is. */
  reason: string | null;
}

export interface Sidecar {
  info: SidecarInfo;
  repos: Repos;
  handle(message: unknown): Promise<JsonRpcResponse | null>;
  close(): Promise<void>;
}

/** Maps the `clientInfo.name` an agent announces to the names already used in `agent_activity`. */
export function clientName(raw: unknown): string {
  const name = typeof raw === 'string' ? raw.trim() : '';
  if (!name) return 'Unknown client';
  const n = name.toLowerCase();
  if (n.includes('claude')) return 'Claude Code';
  if (n.includes('codex')) return 'Codex';
  if (n.includes('cline')) return 'Cline';
  if (n === 'agy' || n.includes('antigravity') || n.includes('gemini')) return 'agy';
  if (n.includes('herdr')) return 'Herdr chat';
  return name.slice(0, 200);
}

export async function openSidecar(options: SidecarOptions): Promise<Sidecar> {
  const log = options.log ?? (() => undefined);
  const requestedMode = options.mode ?? 'readwrite';
  const schemaVersion = await readSchemaVersion(options.dbPath);
  if (schemaVersion === 0) throw new Error('The database has no applied migrations; open it in Noesis first.');

  let mode: SidecarMode = requestedMode;
  let reason: string | null = schemaReadOnlyReason(schemaVersion);
  if (reason) mode = 'readonly';

  const openDriver = (readOnly: boolean) => new NodeDriver(options.dbPath, { readOnly, busyTimeoutMs: BUSY_TIMEOUT_MS });
  let driver = openDriver(mode === 'readonly');
  const repos = createRepos(new Database({ kind: 'node', exec: (sql, params) => driver.exec(sql, params) }));
  const workspaces = await repos.workspaces.list();
  const workspaceId = options.workspaceId ?? workspaces[0]?.id;
  if (!workspaceId || !workspaces.some((w) => w.id === workspaceId)) {
    await driver.close();
    throw new Error('No workspace found in the database.');
  }

  let client = 'Unknown client';
  let closed = false;
  const info: SidecarInfo = { mode, requestedMode, schemaVersion, workspaceId, backupPath: null, reason };
  if (reason) log(`read-only: ${reason}`);

  // The backup is taken lazily, right before the first write of this session: read-only sessions
  // and health checks never create one, and several agents starting together do not collide.
  let backupDone = options.backupDir === null;
  let backupInFlight: Promise<void> | null = null;
  const ensureBackup = async (): Promise<void> => {
    if (backupDone) return;
    backupInFlight ??= (async () => {
      try {
        info.backupPath = await takeBackup(repos.db, options.backupDir ?? path.join(path.dirname(options.dbPath), 'backups'));
        backupDone = true;
        log(`backup written before the first write: ${info.backupPath}`);
      } catch (e) {
        // Never write without a verified way back.
        info.mode = 'readonly';
        info.reason = `could not take a backup first: ${e instanceof Error ? e.message : String(e)}`;
        const writable = driver;
        try {
          driver = openDriver(true);
        } finally {
          await writable.close();
        }
        log(`read-only: ${info.reason}`);
      }
    })();
    await backupInFlight;
  };

  const approve = async (req: ApprovalRequest): Promise<boolean> => {
    const prefs = await repos.settings.get<{ mcpApproval?: unknown; mcpAutoApprove?: unknown }>('prefs', {});
    if (!needsApproval(resolveMcpApproval(prefs), req.risk)) return true;
    if (options.proposalsDir) {
      mkdirSync(options.proposalsDir, { recursive: true });
      const createdAt = new Date().toISOString();
      const stamp = createdAt.replace(/[:.]/g, '-');
      const file = path.join(options.proposalsDir, `${stamp}-${req.action}-${randomUUID()}.json`);
      writeFileSync(file, JSON.stringify(maskDeep({ ...req, createdAt }), null, 2));
      log(`change request declined (needs approval in Noesis), saved: ${file}`);
    }
    return false;
  };

  const permissions = async (ex: Executor = repos.db) => {
    const row = await ex.get<{ value_json: string }>('SELECT value_json FROM settings WHERE key = ?', ['prefs']);
    const prefs = row ? parseJson<{ mcpPermissions?: unknown }>(row.value_json, {}) : {};
    return normalizeMcpPermissions(prefs?.mcpPermissions);
  };

  return {
    info,
    repos,
    async handle(message) {
      const m = message as { jsonrpc?: unknown; method?: unknown; params?: { clientInfo?: { name?: unknown } } } | null;
      if (m?.jsonrpc === '2.0' && m.method === 'initialize') {
        const name = m.params?.clientInfo?.name;
        client = clientName(typeof name === 'string' ? maskSecrets(name) : name);
      }
      return handleMcp(message, {
        repos, workspaceId, client, approve, notify: (t) => log(`notice: ${t}`),
        permissions,
        isEnabled: () => !closed,
        prepareWrite: async (args) => {
          if (info.mode === 'readwrite') await ensureBackup();
          if (info.mode === 'readonly') {
            const why = info.reason ?? 'started with --readonly';
            throw new ToolError(`Noesis MCP is read-only (${why}). Nothing was changed.`);
          }
          return maskDeep(args);
        },
      });
    },
    async close() {
      closed = true;
      await backupInFlight;
      await driver.close();
    },
  };
}
