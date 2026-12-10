/**
 * Entry point of the Node MCP sidecar: newline-delimited JSON-RPC over stdio (the MCP stdio
 * transport). Responses go to stdout only; everything else (logs, warnings) goes to stderr so
 * the protocol stream is never polluted.
 *
 *   node noesis-mcp.mjs [--db <path>] [--readonly] [--backup-dir <dir>] [--proposals-dir <dir>]
 *
 * The database defaults to the desktop app's `noesis.db` (`NOESIS_DB` overrides it).
 */
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { openSidecar, type Sidecar } from './sidecar';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function defaultDb(): string {
  const appData = process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(appData, 'app.noesis.desktop', 'noesis.db');
}

const log = (m: string) => process.stderr.write(`[noesis-mcp] ${m}\n`);
const MAX_LINE_BYTES = 4 * 1024 * 1024;

export async function serveStdio(
  input: AsyncIterable<Buffer>,
  handle: Sidecar['handle'],
  send: (message: unknown) => Promise<void>,
): Promise<void> {
  const frame = Buffer.allocUnsafe(MAX_LINE_BYTES + 1); // Allow the CR in CRLF.
  let length = 0;
  let oversized = false;

  async function finishLine() {
    if (length && frame[length - 1] === 13) length--;
    if (oversized || length > MAX_LINE_BYTES) {
      await send({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Request exceeds the stdio frame limit.' } });
      return;
    }
    const line = frame.toString('utf8', 0, length);
    if (!line.trim()) return;
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      await send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error.' } });
      return;
    }
    let res: Awaited<ReturnType<Sidecar['handle']>>;
    try {
      res = await handle(msg);
    } catch (e) {
      const id = (msg as { id?: unknown })?.id ?? null;
      await send({ jsonrpc: '2.0', id, error: { code: -32603, message: e instanceof Error ? e.message : String(e) } });
      return;
    }
    if (res) await send(res);
  }

  // Pull the next chunk only after handling and flushing each complete frame.
  for await (const chunk of input) {
    let offset = 0;
    while (offset < chunk.length) {
      const newline = chunk.indexOf(10, offset);
      const end = newline === -1 ? chunk.length : newline;
      if (!oversized && length + end - offset <= frame.length) {
        length += chunk.copy(frame, length, offset, end);
      } else {
        oversized = true;
      }
      if (newline === -1) break;
      await finishLine();
      length = 0;
      oversized = false;
      offset = end + 1;
    }
  }
  if (length || oversized) await finishLine();
}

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

  try {
    await serveStdio(process.stdin, (msg) => sidecar.handle(msg), (message) => new Promise<void>((resolve, reject) => {
      process.stdout.write(`${JSON.stringify(message)}\n`, (error) => error ? reject(error) : resolve());
    }));
  } finally {
    await sidecar.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    log(`fatal: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  });
}
