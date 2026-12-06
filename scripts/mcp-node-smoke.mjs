// End-to-end smoke test of the built Node MCP sidecar over real stdio.
//   npm run build:mcp
//   node scripts/mcp-node-smoke.mjs --fresh                      (CI: a new temporary database at the current schema)
//   node scripts/mcp-node-smoke.mjs --db <COPY of noesis.db> [--readonly]
// Always point --db at a COPY of the database (the run writes a test page and a backup).
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const arg = (n) => { const i = process.argv.indexOf(n); return i >= 0 ? process.argv[i + 1] : undefined; };
const fresh = process.argv.includes('--fresh');
let db = arg('--db');
if (!fresh && (!db || !existsSync(db))) { console.error('usage: node scripts/mcp-node-smoke.mjs --fresh | --db <copy of noesis.db> [--readonly]'); process.exit(2); }
const readonly = process.argv.includes('--readonly');
const bundle = path.resolve(import.meta.dirname, '..', 'dist-mcp', 'noesis-mcp.mjs');
if (!existsSync(bundle)) { console.error('dist-mcp/noesis-mcp.mjs missing: run npm run build:mcp'); process.exit(2); }

const work = mkdtempSync(path.join(tmpdir(), 'noesis-smoke-'));
if (fresh) {
  // The sidecar never migrates a database, so the test database is created here at the current schema.
  const { DatabaseSync } = await import('node:sqlite');
  const { migrations, splitSql } = await import('../src/core/db/migrations.ts');
  db = path.join(work, 'noesis.db');
  const raw = new DatabaseSync(db);
  raw.exec('PRAGMA foreign_keys = ON');
  raw.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL)');
  for (const m of migrations) {
    for (const statement of splitSql(m.sql)) raw.exec(statement);
    raw.prepare('INSERT INTO schema_migrations(version, name, applied_at) VALUES (?,?,?)').run(m.version, m.name, Date.now());
  }
  raw.exec("INSERT INTO workspaces(id, name, created_at, updated_at) VALUES ('w','Smoke',0,0)");
  raw.exec("INSERT INTO pages(id, workspace_id, title, created_at, updated_at) VALUES ('p','w','Existing note',0,0)");
  raw.close();
}
const args = [bundle, '--db', db, '--backup-dir', path.join(work, 'backups'), '--proposals-dir', path.join(work, 'proposals')];
if (readonly) args.push('--readonly');

const t0 = Date.now();
const child = spawn(process.execPath, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
let out = ''; let err = ''; const waiters = new Map();
child.stdout.on('data', (d) => {
  out += d;
  let i;
  while ((i = out.indexOf('\n')) >= 0) {
    const line = out.slice(0, i); out = out.slice(i + 1);
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    waiters.get(msg.id)?.(msg);
  }
});
child.stderr.on('data', (d) => { err += d; });

let nextId = 1;
const rpc = (method, params) => new Promise((resolve, reject) => {
  const id = nextId++;
  const timer = setTimeout(() => reject(new Error(`timeout: ${method}\n${err}`)), 30000);
  waiters.set(id, (m) => { clearTimeout(timer); resolve(m); });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
});
const tool = async (name, a = {}) => {
  const r = (await rpc('tools/call', { name, arguments: a })).result;
  const text = r.content[0].text;
  return { isError: !!r.isError, text, json: () => JSON.parse(text) };
};

const results = [];
const check = (name, ok, detail = '') => { results.push(ok); console.log(`${ok ? 'OK  ' : 'FAIL'} ${name}${detail ? '  ' + detail : ''}`); };

try {
  const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-code', version: '0' } });
  check('initialize', init.result?.serverInfo?.name === 'noesis', `${Date.now() - t0} ms until answer, protocol ${init.result?.protocolVersion}`);
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

  const list = await rpc('tools/list');
  const names = list.result.tools.map((t) => t.name);
  check('tools/list', names.length >= 10, names.join(', '));

  const listed = (await tool('list_pages', { limit: 5 })).json();
  const pages = listed.pages;
  check('list_pages', Array.isArray(pages) && pages.length > 0 && typeof listed.total === 'number', `${pages?.length} of ${listed.total} pages`);

  const hits = (await tool('search_notes', { query: pages[0].title.split(/\s+/)[0] || 'a', limit: 5 })).json();
  check('search_notes', Array.isArray(hits), `${hits.length} hits`);
  if (hits.length) {
    const page = (await tool('read_page', { page_id: hits[0].id })).json();
    check('read_page', typeof page.markdown === 'string' || typeof page.title === 'string', `"${String(page.title).slice(0, 40)}"`);
  }

  const marker = `MCP sidecar smoke ${new Date().toISOString()}`;
  const fake = 'sk-' + 'smoke0123456789ABCDEFGHIJ';
  const w = await tool('create_page', { title: marker, markdown: `# Smoke\n\nWritten by the Node sidecar. API_KEY=${fake}` });
  if (readonly) {
    check('create_page refused in read-only mode', w.isError && /read-only/i.test(w.text));
  } else {
    check('create_page', !w.isError, w.isError ? w.text : '');
    if (!w.isError) {
      const created = w.json();
      const back = await tool('read_page', { page_id: created.id });
      check('written page reads back', !back.isError && back.text.includes('Smoke'));
      check('secret masked before storage', !back.text.includes('smoke0123456789') && back.text.includes('REDACTED'));
      const found = (await tool('search_notes', { query: 'sidecar smoke' })).json();
      check('new page is searchable', found.some((h) => h.id === created.id));
    }
    const dir = path.join(work, 'backups');
    check('backup written before the first write', existsSync(dir) && readdirSync(dir).length === 1);
  }
  const unknown = await rpc('tools/call', { name: 'rm_rf', arguments: {} });
  check('unknown tool rejected', unknown.error?.code === -32602);
} catch (e) {
  results.push(false);
  console.log('FAIL exception:', e.message);
} finally {
  child.stdin.end();
  await new Promise((r) => child.on('close', r));
  console.log('--- server stderr:\n' + err.trim());
  console.log(`--- ${results.filter(Boolean).length}/${results.length} checks passed, total ${Date.now() - t0} ms`);
  process.exit(results.every(Boolean) ? 0 : 1);
}
