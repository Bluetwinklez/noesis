import { expect, it } from 'vitest';
import { memoryStore } from '../helpers';
import { buildMaintenanceReport } from '../../src/core/note-maintenance';

// Rough timing of the note maintenance report on 5,000 seeded pages (node:sqlite, in-memory).
// Run with `npx vitest run --config vitest.bench.config.ts tests/bench/maintenance.bench.test.ts`.
// The budget is generous on purpose: it catches an accidental N+1 query or quadratic pass, not noise.

const PAGES = 5_000;
const BUDGET_MS = 5_000;

it('builds the report for 5,000 pages quickly', { timeout: 120_000 }, async () => {
  const repos = await memoryStore();
  const ws = (await repos.workspaces.create('Bench')).id;
  const now = Date.now();
  await repos.db.transaction(async (tx) => {
    await tx.run('INSERT INTO tags(id, workspace_id, name, color) VALUES (?,?,?,?)', ['bench-tag', ws, 'bench', 'gray']);
    for (let i = 0; i < PAGES; i++) {
      const id = `bp-${i}`;
      // 10% of the pages sit under 50 containers, 4% repeat the text of an earlier page, a quarter are old.
      const parent = i >= 50 && i % 10 === 0 ? `bp-${i % 50}` : null;
      const text = `Benchmark note number ${i % 25 === 1 ? i - 1 : i} with some body text.`;
      await tx.run(
        `INSERT INTO pages(id, workspace_id, parent_id, kind, title, content_json, content_text, sort_order, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?)`,
        [id, ws, parent, 'page', `Note ${i}`, null, text, i, now - i, i % 4 === 0 ? now - 400 * 86_400_000 : now - i],
      );
      if (i % 3 === 0) await tx.run('INSERT INTO page_tags(page_id, tag_id) VALUES (?,?)', [id, 'bench-tag']);
    }
    // Two of three pages link to a neighbour; every 50th page is then trashed, which breaks the links to it.
    for (let i = 0; i < PAGES; i++) if (i % 3 !== 2) await tx.run('INSERT INTO page_links(source_id, target_id) VALUES (?,?)', [`bp-${i}`, `bp-${(i + 1) % PAGES}`]);
    await tx.run("UPDATE pages SET deleted_at = ? WHERE CAST(substr(id, 4) AS INTEGER) % 50 = 7", [now]);
  });

  const samples: number[] = [];
  let report = await buildMaintenanceReport(repos, ws);
  for (let i = 0; i < 5; i++) {
    const started = performance.now();
    report = await buildMaintenanceReport(repos, ws);
    samples.push(performance.now() - started);
  }
  samples.sort((a, b) => a - b);
  const publicStarted = performance.now();
  await buildMaintenanceReport(repos, ws, { publicOnly: true });
  const publicMs = performance.now() - publicStarted;
  console.log(
    `maintenance report, ${PAGES} pages: median ${samples[2].toFixed(0)} ms, max ${samples[4].toFixed(0)} ms, public-only ${publicMs.toFixed(0)} ms; counts ${JSON.stringify(report.counts)}`,
  );
  expect(report.counts.untagged).toBeGreaterThan(0);
  expect(report.counts.stale).toBeGreaterThan(0);
  expect(report.counts.brokenLinks).toBeGreaterThan(0);
  expect(report.counts.duplicateGroups).toBeGreaterThan(0);
  expect(samples[2]).toBeLessThan(BUDGET_MS);
});
