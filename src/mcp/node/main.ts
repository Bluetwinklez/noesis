/**
 * Entry point of the Node MCP sidecar: newline-delimited JSON-RPC over stdio (the MCP stdio
 * transport). Responses go to stdout only; everything else (logs, warnings) goes to stderr so
 * the protocol stream is never polluted.
 *
 *   node noesis-mcp.mjs [--db <path>] [--readonly] [--backup-dir <dir>] [--proposals-dir <dir>]
 *
 * The database defaults to the desktop app's `noesis.db` (`NOESIS_DB` overrides it).
 */
import { createInterface } from 'node:readline';
import os from 'node:os';
import path from 'node:path';
import { openSidecar } from './sidecar';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function defaultDb(): string {
  const appData = process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(appData, 'app.noesis.desktop', 'noesis.db');
}

const log = (m: string) => process.stderr.write(`[noesis-mcp] ${m}\n`);
const send = (o: unknown) => process.stdout.write(`${JSON.stringify(o)}\n`);

async function main() {
  const dbPath = arg('--db') ?? process.env.NOESIS_DB ?? defaultDb();
  const sidecar = await openSidecar({
    dbPath,
    mode: process.argv.includes('--readonly') ? 'readonly' : 'readwrite',
    backupDir: arg('--backup-dir'),
    proposalsDir: arg('--proposals-dir') ?? null,
    workspaceId: arg('--workspace'),
    log,
  });
  log(`ready: ${sidecar.info.mode}, schema v${sidecar.info.schemaVersion}`);

  // Messages are handled strictly one after another so tool calls never interleave.
  let queue: Promise<void> = Promise.resolve();
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    queue = queue.then(async () => {
      let msg: unknown;
      try {
        msg = JSON.parse(line);
      } catch {
        send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error.' } });
        return;
      }
      try {
        const res = await sidecar.handle(msg);
        if (res) send(res);
      } catch (e) {
        const id = (msg as { id?: unknown })?.id ?? null;
        send({ jsonrpc: '2.0', id, error: { code: -32603, message: e instanceof Error ? e.message : String(e) } });
      }
    });
  });
  rl.on('close', () => {
    void queue.then(() => sidecar.close()).then(() => process.exit(0));
  });
}

main().catch((e) => {
  log(`fatal: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
