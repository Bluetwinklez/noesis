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
 *    the user enabled "apply without asking" (`prefs.mcpAutoApprove`), otherwise the request is
 *    declined and saved as a proposal file for review;
 *  - text written by agents is masked for secrets before it reaches the database.
 */
import './dom-shim'; // must stay first: DOMPurify and TipTap look for `window` when they load
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { Database } from '../../core/db/driver';
import { NodeDriver } from '../../core/db/node-driver';
import { createRepos, type Repos } from '../../core/store';
import { normalizeMcpPermissions } from '../../app/state';
import { handleMcp, toolGroup, type ApprovalRequest, type JsonRpcResponse } from '../server';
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

/**
 * True for tools that create or change content; they are blocked in read-only mode. Derived from the
 * server's own tool groups, so a tool added to the server is classified here without a second list.
 */
export function isWriteTool(name: string): boolean {
  const group = toolGroup(name);
  return group !== null && group !== 'read';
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

function readOnlyResult(id: unknown, reason: string | null): JsonRpcResponse {
  const why = reason ? ` (${reason})` : '';
  return {
    jsonrpc: '2.0',
    id: (id as string | number | null | undefined) ?? null,
    result: { content: [{ type: 'text', text: `Noesis MCP is read-only${why}. Nothing was changed.` }], isError: true },
  };
}

export async function openSidecar(options: SidecarOptions): Promise<Sidecar> {
  const log = options.log ?? (() => undefined);
  const requestedMode = options.mode ?? 'readwrite';
  const schemaVersion = await readSchemaVersion(options.dbPath);
  if (schemaVersion === 0) throw new Error('The database has no applied migrations; open it in Noesis first.');

  let mode: SidecarMode = requestedMode;
  let reason: string | null = schemaReadOnlyReason(schemaVersion);
  if (reason) mode = 'readonly';

  const driver = new NodeDriver(options.dbPath, { readOnly: mode === 'readonly', busyTimeoutMs: BUSY_TIMEOUT_MS });
  const repos = createRepos(new Database(driver));
  const workspaces = await repos.workspaces.list();
  const workspaceId = options.workspaceId ?? workspaces[0]?.id;
  if (!workspaceId || !workspaces.some((w) => w.id === workspaceId)) {
    await driver.close();
    throw new Error('No workspace found in the database.');
  }

  let client = 'Unknown client';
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
        log(`read-only: ${info.reason}`);
      }
    })();
    await backupInFlight;
  };

  const approve = async (req: ApprovalRequest): Promise<boolean> => {
    const prefs = await repos.settings.get<{ mcpAutoApprove?: boolean }>('prefs', {});
    if (prefs.mcpAutoApprove === true) return true;
    if (options.proposalsDir) {
      mkdirSync(options.proposalsDir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const file = path.join(options.proposalsDir, `${stamp}-${req.client.replace(/[^w.-]+/g, '_')}-${req.action}.json`);
      writeFileSync(file, JSON.stringify({ ...req, preview: maskSecrets(req.preview), createdAt: new Date().toISOString() }, null, 2));
      log(`change request declined (needs approval in Noesis), saved: ${file}`);
    }
    return false;
  };

  return {
    info,
    repos,
    async handle(message) {
      const m = message as { id?: unknown; method?: unknown; params?: { name?: unknown; arguments?: unknown; clientInfo?: { name?: unknown } } } | null;
      if (m && m.method === 'initialize') client = clientName(m.params?.clientInfo?.name);
      let msg: unknown = message;
      if (m && m.method === 'tools/call' && typeof m.params?.name === 'string' && isWriteTool(m.params.name)) {
        if (info.mode === 'readwrite') await ensureBackup();
        if (info.mode === 'readonly') return readOnlyResult(m.id, info.reason ?? (info.requestedMode === 'readonly' ? 'started with --readonly' : null));
        msg = { ...m, params: { ...m.params, arguments: maskDeep(m.params.arguments ?? {}) } };
      }
      // The same switches as Settings -> AI connections; read per call so a change in the app applies at once.
      const prefs = await repos.settings.get<{ mcpPermissions?: unknown }>('prefs', {});
      const permissions = normalizeMcpPermissions(prefs.mcpPermissions);
      return handleMcp(msg, { repos, workspaceId: info.workspaceId, client, approve, notify: (t) => log(`notice: ${t}`), permissions: () => permissions });
    },
    async close() {
      await driver.close();
    },
  };
}
