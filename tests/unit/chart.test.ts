import { describe, expect, it } from 'vitest';
import { chartSeries, donutSlice, niceScale } from '../../src/core/chart';
import type { DbProperty, DbRow } from '../../src/core/types';
import { applyBatches, enableSync, exportBatch, markExported } from '../../src/core/sync/engine';
import { syncTriggerNames, SYNC_TABLES_V11 } from '../../src/core/db/migrations';
import { memoryStore } from '../helpers';

const prop = (id: string, type: DbProperty['type'], extra: Partial<DbProperty['options']> = {}): DbProperty => ({ id, database_id: 'd', name: id, type, options: extra, sort_order: 0 });
const status = prop('status', 'status', {
  options: [
    { id: 'todo', name: 'To do', color: 'gray' },
    { id: 'doing', name: 'Doing', color: 'blue' },
    { id: 'done', name: 'Done', color: 'green' },
  ],
});
const tags = prop('tags', 'multi_select', { options: [{ id: 'a', name: 'Alpha', color: 'red' }, { id: 'b', name: 'Beta', color: 'teal' }] });
const pages = prop('pages', 'number');
const date = prop('date', 'date');
const props = [prop('title', 'title'), status, tags, pages, date];
let n = 0;
const row = (values: DbRow['values']): DbRow => ({ id: `r${++n}`, database_id: 'd', values, sort_order: n, created_at: 0, updated_at: 0 });
const rows = [
  row({ status: 'todo', tags: ['a'], pages: 100, date: '2026-01-05' }),
  row({ status: 'done', tags: ['a', 'b'], pages: 300, date: '2026-01-20' }),
  row({ status: 'done', tags: [], pages: '50', date: '2026-03-02' }),
  row({ status: null, pages: null, date: null }),
];

describe('chart series', () => {
  it('counts rows per select option in option order, with a No value group first', () => {
    const pts = chartSeries(rows, props, { kind: 'bar', aggregate: 'count', groupBy: 'status' }, undefined, 'None');
    expect(pts.map((p) => [p.label, p.value])).toEqual([
      ['None', 1],
      ['To do', 1],
      ['Doing', 0],
      ['Done', 2],
    ]);
    expect(pts[3].color).toBe('green');
  });

  it('sums, averages and takes min/max of a number property, reading numeric text', () => {
    const sum = chartSeries(rows, props, { kind: 'bar', aggregate: 'sum', valueProperty: 'pages', groupBy: 'status', hideEmpty: true });
    expect(sum.map((p) => p.value)).toEqual([100, 0, 350]);
    const avg = chartSeries(rows, props, { kind: 'bar', aggregate: 'average', valueProperty: 'pages', groupBy: 'status', hideEmpty: true });
    expect(avg.find((p) => p.key === 'done')?.value).toBe(175);
    const max = chartSeries(rows, props, { kind: 'bar', aggregate: 'max', valueProperty: 'pages', groupBy: 'status', hideEmpty: true });
    expect(max.find((p) => p.key === 'done')?.value).toBe(300);
  });

  it('counts a row once per multi-select tag', () => {
    const pts = chartSeries(rows, props, { kind: 'bar', aggregate: 'count', groupBy: 'tags' }, undefined, 'None');
    expect(pts.map((p) => [p.label, p.value])).toEqual([
      ['None', 2],
      ['Alpha', 2],
      ['Beta', 1],
    ]);
  });

  it('buckets dates by month or year in time order', () => {
    const month = chartSeries(rows, props, { kind: 'line', aggregate: 'count', groupBy: 'date', hideEmpty: true });
    expect(month.map((p) => [p.label, p.value])).toEqual([
      ['2026-01', 2],
      ['2026-03', 1],
    ]);
    const year = chartSeries(rows, props, { kind: 'line', aggregate: 'count', groupBy: 'date', dateBucket: 'year', hideEmpty: true });
    expect(year.map((p) => [p.label, p.value])).toEqual([['2026', 3]]);
  });

  it('drops empty slices from donuts and can order by value', () => {
    const pts = chartSeries(rows, props, { kind: 'donut', aggregate: 'count', groupBy: 'status', order: 'value', hideEmpty: true });
    expect(pts.map((p) => p.label)).toEqual(['Done', 'To do']);
  });
});

describe('chart geometry', () => {
  it('rounds axis maxima to friendly steps', () => {
    expect(niceScale(0)).toEqual({ max: 1, step: 1 });
    expect(niceScale(7)).toEqual({ max: 8, step: 2 });
    expect(niceScale(350)).toEqual({ max: 400, step: 100 });
  });
  it('draws donut slices, including a full ring', () => {
    expect(donutSlice(110, 110, 100, 60, 0, Math.PI)).toMatch(/^M110,10 A100,100 0 0 1 110,210 L110,170/);
    expect(donutSlice(110, 110, 100, 60, 0, Math.PI * 2)).toContain(' 1 1 ');
  });
});

describe('chart views in the database', () => {
  it('can be stored after the migration and still sync to another PC', async () => {
    const a = await memoryStore();
    const b = await memoryStore();
    await enableSync(a.db, { deviceName: 'A' });
    await enableSync(b.db, { deviceName: 'B' });
    const triggers = await a.db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'db_views'");
    const expected = syncTriggerNames(SYNC_TABLES_V11.filter((t) => t.name === 'db_views'));
    expect(triggers.map((t) => t.name).sort()).toEqual([...expected].sort());

    const ws = (await a.workspaces.create('Main')).id;
    const dbPage = await a.databases.createDatabase(ws, 'Books');
    const view = await a.databases.addView(dbPage.id, 'Chart', 'chart', { chart: { kind: 'donut', aggregate: 'count' } });
    expect((await a.databases.views(dbPage.id)).find((v) => v.id === view.id)?.type).toBe('chart');

    const batch = await exportBatch(a.db);
    expect(batch).toBeTruthy();
    await markExported(a.db, batch!.seqTo);
    await applyBatches(b.db, [batch!]);
    const synced = (await b.databases.views(dbPage.id)).find((v) => v.id === view.id);
    expect(synced?.type).toBe('chart');
    expect(synced?.config.chart).toEqual({ kind: 'donut', aggregate: 'count' });
  });
});
