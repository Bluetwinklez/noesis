/**
 * Noesis command line tool. A thin front end over the Node MCP sidecar: every command is one MCP
 * tool call, so the queries, privacy filtering (`<private>` text), secret masking, permission
 * switches, backup-before-write and activity log are the ones the AI assistants get.
 *
 *   noesis-cli search <words> [--tag t] [--limit n]
 *   noesis-cli read <page-id> [--outline] [--heading h]
 *   noesis-cli recent [--limit n]     noesis-cli tags     noesis-cli daily
 *   noesis-cli create <title> [--parent id] [--file path]   (body from the file or stdin)
 *
 * Data goes to stdout, messages to stderr. Exit code 0 = success, 1 = error, 2 = wrong usage.
 * Read commands open the database read-only and write nothing, not even a backup.
 */
import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { findDailyNoteId, localDayKey } from '../../features/daily-notes/daily';
import { openSidecar, type Sidecar } from './sidecar';

export const CLI_CLIENT_NAME = 'Noesis CLI';
const VERSION: string = import.meta.env?.VITE_APP_VERSION ?? '0.0.0';

export interface CliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  /** Whole standard input as text, or null when stdin is an interactive terminal. */
  stdin: () => Promise<string | null>;
  env: Record<string, string | undefined>;
}

class UsageError extends Error {}
class CliError extends Error {}

const HELP = `Noesis CLI ${VERSION}

Usage: noesis-cli <command> [options]

Commands:
  search <words> [--tag t] [--limit n]   Full-text search (default limit 10)
  read <page-id> [--outline] [--heading h]
                                         Print a page as Markdown (or its outline, or one section)
  recent [--limit n]                     Recently edited pages
  tags                                   Tags with page counts
  daily                                  Today's daily note, if it exists (never creates it)
  create <title> [--parent id] [--file path]
                                         Create a page; the body comes from --file or stdin

Options:
  --json         Print the raw JSON result instead of readable text
  --db <path>    Database file (default: NOESIS_DB, else the desktop app's noesis.db)
  --help         Show this help
  --version      Show the version

Read commands never write anything. "create" is the only command that changes the database;
it takes a backup first, masks secrets and is logged as "${CLI_CLIENT_NAME}". Existing pages
cannot be changed or deleted from here.
Exit codes: 0 success, 1 error, 2 wrong usage.
`;

export function defaultDbPath(env: Record<string, string | undefined> = process.env): string {
  if (env.NOESIS_DB) return env.NOESIS_DB;
  const appData = env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(appData, 'app.noesis.desktop', 'noesis.db');
}

async function callTool(sidecar: Sidecar, name: string, args: Record<string, unknown>): Promise<unknown> {
  const res = await sidecar.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  if (!res) throw new CliError('No answer from the Noesis tools.');
  if ('error' in res && res.error) throw new CliError(res.error.message);
  const result = (res as { result: { content: { text: string }[]; isError?: boolean } }).result;
  const text = result.content[0]?.text ?? '';
  if (result.isError) throw new CliError(text);
  return JSON.parse(text);
}

function parseLimit(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!/^\d+$/.test(value) || Number(value) < 1) throw new UsageError(`--limit must be a positive whole number, got "${value}".`);
  return Number(value);
}

/** Notes can hold clipped web text: drop control characters so they cannot drive the terminal. */
const terminalSafe = (s: string) => s.replace(/\r\n/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '');
const oneLine = (s: unknown) => String(s ?? '').replace(/\s+/g, ' ').trim();

interface SearchHit { id: string; kind: string; title: string; snippet?: string }
interface RecentPage { id: string; title: string; path: string[]; updated_at: string; snippet: string }
interface Tag { name: string; page_count: number }

function formatSearch(hits: SearchHit[]): string {
  if (!hits.length) return 'No results.\n';
  return hits.map((h) => `${h.id}  [${h.kind}]  ${oneLine(h.title) || 'Untitled'}${h.snippet ? `\n    ${oneLine(h.snippet)}` : ''}`).join('\n') + '\n';
}

function formatRecent(pages: RecentPage[]): string {
  if (!pages.length) return 'No pages.\n';
  return pages.map((p) => {
    const where = p.path.length ? `  (${p.path.join(' / ')})` : '';
    return `${p.id}  ${p.updated_at}  ${oneLine(p.title) || 'Untitled'}${where}`;
  }).join('\n') + '\n';
}

function formatTags(tags: Tag[]): string {
  if (!tags.length) return 'No tags.\n';
  return tags.map((t) => `${String(t.page_count).padStart(4)}  ${t.name}`).join('\n') + '\n';
}

interface ReadResult {
  id: string; title: string; path: string[]; updated_at: string; tags: string[];
  markdown?: string; truncated?: boolean; heading?: string;
  total_characters?: number; outline?: { level: number; text: string; characters: number }[];
}

function formatRead(r: ReadResult): string {
  const head = [`# ${oneLine(r.title) || 'Untitled'}`];
  const meta = [`id: ${r.id}`, `updated: ${r.updated_at}`];
  if (r.path.length) meta.push(`path: ${r.path.join(' / ')}`);
  if (r.tags.length) meta.push(`tags: ${r.tags.join(', ')}`);
  head.push(meta.join(' | '), '');
  if (r.outline) {
    const lines = r.outline.map((o) => `${'  '.repeat(Math.max(0, o.level - 1))}${o.text} (${o.characters})`);
    return [...head, ...(lines.length ? lines : ['(no headings)']), '', `${r.total_characters ?? 0} characters`].join('\n') + '\n';
  }
  const body = r.markdown ?? '';
  return [...head, body, ...(r.truncated ? ['', '(truncated)'] : [])].join('\n').replace(/\n*$/, '\n');
}

async function readBody(file: string | undefined, io: CliIo): Promise<string> {
  let text: string | null;
  if (file !== undefined) {
    if (!existsSync(file)) throw new CliError(`File not found: ${file}`);
    text = readFileSync(file, 'utf8');
  } else {
    text = await io.stdin();
  }
  return (text ?? '').replace(/^\uFEFF/, '');
}

export async function runCli(argv: string[], io: CliIo): Promise<number> {
  let sidecar: Sidecar | null = null;
  try {
    let parsed;
    try {
      parsed = parseArgs({
        args: argv,
        allowPositionals: true,
        options: {
          json: { type: 'boolean' },
          db: { type: 'string' },
          help: { type: 'boolean', short: 'h' },
          version: { type: 'boolean', short: 'v' },
          tag: { type: 'string' },
          limit: { type: 'string' },
          outline: { type: 'boolean' },
          heading: { type: 'string' },
          parent: { type: 'string' },
          file: { type: 'string' },
        },
      });
    } catch (e) {
      throw new UsageError(e instanceof Error ? e.message : String(e));
    }
    const { values, positionals } = parsed;
    if (values.help) { io.stdout(HELP); return 0; }
    if (values.version) { io.stdout(`${VERSION}\n`); return 0; }
    const [command, ...rest] = positionals;
    if (!command) throw new UsageError('Missing command.');

    // Validate everything that can be validated before the database is touched.
    const allowed: Record<string, string[]> = {
      search: ['tag', 'limit'], read: ['outline', 'heading'], recent: ['limit'], tags: [], daily: [], create: ['parent', 'file'],
    };
    if (!allowed[command]) throw new UsageError(`Unknown command "${command}".`);
    for (const opt of ['tag', 'limit', 'outline', 'heading', 'parent', 'file']) {
      if (values[opt as keyof typeof values] !== undefined && !allowed[command].includes(opt)) throw new UsageError(`"${command}" does not accept --${opt}.`);
    }
    const limit = parseLimit(values.limit);
    if (command === 'search' && rest.length === 0) throw new UsageError('search needs at least one word.');
    if (command === 'read' && rest.length !== 1) throw new UsageError('read needs exactly one page id.');
    if (command === 'create' && rest.length === 0) throw new UsageError('create needs a title.');
    if (['recent', 'tags', 'daily'].includes(command) && rest.length) throw new UsageError(`"${command}" takes no arguments.`);
    if (command === 'read' && values.outline && values.heading !== undefined) throw new UsageError('Use either --outline or --heading, not both.');

    const dbPath = values.db ?? defaultDbPath(io.env);
    if (!existsSync(dbPath)) throw new CliError(`Database not found: ${dbPath}\nPass --db <path> or set NOESIS_DB.`);

    const write = command === 'create';
    try {
      sidecar = await openSidecar({ dbPath, mode: write ? 'readwrite' : 'readonly', proposalsDir: null, log: () => undefined });
    } catch (e) {
      throw new CliError(e instanceof Error ? e.message : String(e));
    }
    if (sidecar.info.reason) throw new CliError(`${sidecar.info.reason}. Nothing was done.`);
    await sidecar.handle({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: CLI_CLIENT_NAME, version: VERSION } } });

    const out = (data: unknown, text: string) => io.stdout(values.json ? `${JSON.stringify(data, null, 2)}\n` : terminalSafe(text));

    switch (command) {
      case 'search': {
        const args: Record<string, unknown> = { query: rest.join(' '), limit: limit ?? 10 };
        if (values.tag !== undefined) args.tag = values.tag;
        const hits = (await callTool(sidecar, 'search_notes', args)) as SearchHit[];
        out(hits, formatSearch(hits));
        break;
      }
      case 'read': {
        const args: Record<string, unknown> = { page_id: rest[0] };
        if (values.outline) args.outline_only = true;
        if (values.heading !== undefined) args.heading = values.heading;
        const r = (await callTool(sidecar, 'read_page', args)) as ReadResult;
        out(r, formatRead(r));
        break;
      }
      case 'recent': {
        const r = (await callTool(sidecar, 'list_recent_pages', { limit: limit ?? 10 })) as { pages: RecentPage[] };
        out(r, formatRecent(r.pages));
        break;
      }
      case 'tags': {
        const tags: Tag[] = [];
        for (let more = true; more; ) {
          const r = (await callTool(sidecar, 'list_tags', { limit: 500, offset: tags.length })) as { tags: Tag[]; has_more: boolean };
          tags.push(...r.tags);
          more = r.has_more && r.tags.length > 0;
        }
        out({ tags, total: tags.length }, formatTags(tags));
        break;
      }
      case 'daily': {
        const day = localDayKey(new Date());
        const id = await findDailyNoteId(sidecar.repos, sidecar.info.workspaceId, new Date());
        if (!id) throw new CliError(`There is no daily note for ${day}. Open Noesis and press Today to create it.`);
        const r = (await callTool(sidecar, 'read_page', { page_id: id })) as ReadResult;
        out(r, formatRead(r));
        break;
      }
      case 'create': {
        const markdown = await readBody(values.file, io);
        const args: Record<string, unknown> = { title: rest.join(' '), markdown };
        if (values.parent !== undefined) args.parent_id = values.parent;
        const r = (await callTool(sidecar, 'create_page', args)) as { id: string; title: string };
        if (values.json) io.stdout(`${JSON.stringify(r, null, 2)}\n`);
        else io.stdout(`${r.id}\n`);
        io.stderr(`Created "${r.title}".\n`);
        break;
      }
    }
    return 0;
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (e instanceof UsageError) {
      io.stderr(`${message}\nRun "noesis-cli --help" for usage.\n`);
      return 2;
    }
    io.stderr(`Error: ${message}\n`);
    return 1;
  } finally {
    await sidecar?.close();
  }
}

async function readStdin(): Promise<string | null> {
  if (process.stdin.isTTY) return null;
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli(process.argv.slice(2), {
    stdout: (t) => { process.stdout.write(t); },
    stderr: (t) => { process.stderr.write(t); },
    stdin: readStdin,
    env: process.env,
  }).then((code) => { process.exitCode = code; });
}
