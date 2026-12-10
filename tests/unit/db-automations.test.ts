import { describe, expect, it } from 'vitest';
import { actionValue, applyActions, localDay, runAutomations, triggerMatches } from '../../src/core/automations';
import { createBackup, restoreBackup } from '../../src/core/backup';
import { applyBatches, enableSync, exportBatch, markExported } from '../../src/core/sync/engine';
import type { DbAutomation, DbProperty } from '../../src/core/types';
import { memoryStore } from '../helpers';
import { Database } from '../../src/core/db/driver';
import { NodeDriver } from '../../src/core/db/node-driver';
import { migrate, migrations } from '../../src/core/db/migrations';

const prop = (id: string, type: DbProperty['type'], extra: Partial<DbProperty['options']> = {}): DbProperty => ({
  id, database_id: 'db', name: id, type, options: extra, sort_order: 0,
});
const props: DbProperty[] = [
  prop('name', 'title'),
  prop('status', 'status', { options: [{ id: 'todo', name: 'To do', color: 'gray' }, { id: 'done', name: 'Done', color: 'green' }] }),
  prop('done', 'checkbox'),
  prop('count', 'number'),
  prop('note', 'text'),
  prop('due', 'date'),
  prop('link', 'url'),
  prop('tags', 'multi_select', { options: [] }),
];
const now = new Date(2026, 11, 10, 15, 30);
const auto = (id: string, trigger: DbAutomation['config']['trigger'], actions: DbAutomation['config']['actions'], enabled = true): DbAutomation => ({
  id, database_id: 'db', enabled, sort_order: 0, created_at: 0, config: { trigger, actions },
});

describe('button actions', () => {
  it('coerce values to the property type and skip what does not fit', () => {
    const p = (id: string) => props.find((x) => x.id === id)!;
    expect(actionValue(p('status'), { type: 'set', propertyId: 'status', value: 'done' }, now)).toBe('done');
    expect(actionValue(p('status'), { type: 'set', propertyId: 'status', value: 'gone' }, now)).toBeUndefined();
    expect(actionValue(p('done'), { type: 'set', propertyId: 'done', value: true }, now)).toBe(true);
    expect(actionValue(p('count'), { type: 'set', propertyId: 'count', value: '42' }, now)).toBe(42);
    expect(actionValue(p('count'), { type: 'set', propertyId: 'count', value: 'abc' }, now)).toBeUndefined();
    expect(actionValue(p('note'), { type: 'set', propertyId: 'note', value: 'hi' }, now)).toBe('hi');
    expect(actionValue(p('due'), { type: 'now', propertyId: 'due' }, now)).toBe('2026-12-10');
    expect(actionValue(p('note'), { type: 'now', propertyId: 'note' }, now)).toBeUndefined();
    expect(actionValue(p('tags'), { type: 'set', propertyId: 'tags', value: 'x' }, now)).toBeUndefined();
    expect(localDay(new Date(2026, 0, 5))).toBe('2026-01-05');
  });

  it('run in order, report real changes and the URLs to open', () => {
    const res = applyActions(
      { status: 'todo', link: 'https://old.example', note: 'same' },
      [
        { type: 'open_url', propertyId: 'link' },
        { type: 'set', propertyId: 'link', value: 'https://new.example' },
        { type: 'open_url', propertyId: 'link' },
        { type: 'set', propertyId: 'status', value: 'done' },
        { type: 'set', propertyId: 'note', value: 'same' },
        { type: 'now', propertyId: 'due' },
        { type: 'set', propertyId: 'missing', value: 'x' },
      ],
      props,
      now,
    );
    expect(res.urls).toEqual(['https://old.example', 'https://new.example']);
    expect(res.values).toMatchObject({ status: 'done', due: '2026-12-10', link: 'https://new.example', note: 'same' });
    expect(res.changes.map((c) => c.propertyId).sort()).toEqual(['due', 'link', 'status']);
    expect(res.changes.find((c) => c.propertyId === 'status')).toEqual({ propertyId: 'status', before: 'todo', after: 'done' });
  });
});

describe('automations', () => {
  it('match a property changing to a value, or any change', () => {
    const toDone = auto('a', { propertyId: 'status', value: 'done' }, []);
    const any = auto('b', { propertyId: 'note', any: true }, []);
    expect(triggerMatches(toDone, { propertyId: 'status', before: 'todo', after: 'done' })).toBe(true);
    expect(triggerMatches(toDone, { propertyId: 'status', before: 'done', after: 'todo' })).toBe(false);
    expect(triggerMatches(toDone, { propertyId: 'status', before: 'done', after: 'done' })).toBe(false);
    expect(triggerMatches(any, { propertyId: 'note', before: 'a', after: 'b' })).toBe(true);
    expect(triggerMatches(any, { propertyId: 'note', before: '', after: null })).toBe(false);
    expect(triggerMatches({ ...toDone, enabled: false }, { propertyId: 'status', before: 'todo', after: 'done' })).toBe(false);
    const unchecked = auto('c', { propertyId: 'done', value: false }, []);
    expect(triggerMatches(unchecked, { propertyId: 'done', before: true, after: false })).toBe(true);
  });

  it('loop guard: changes made by automations never trigger automations', () => {
    const autos = [
      // done -> set count; count changing would trigger the next one, and note would trigger itself.
      auto('a', { propertyId: 'status', value: 'done' }, [{ type: 'set', propertyId: 'count', value: 1 }, { type: 'now', propertyId: 'due' }]),
      auto('b', { propertyId: 'count', any: true }, [{ type: 'set', propertyId: 'note', value: 'from b' }]),
      auto('c', { propertyId: 'note', any: true }, [{ type: 'set', propertyId: 'note', value: 'again' }]),
      auto('d', { propertyId: 'status', any: true }, [{ type: 'set', propertyId: 'status', value: 'todo' }, { type: 'open_url', propertyId: 'link' }]),
    ];
    const res = runAutomations({ status: 'done', count: 0 }, [{ propertyId: 'status', before: 'todo', after: 'done' }], autos, props, now);
    expect(res.fired).toEqual(['a', 'd']);
    expect(res.values).toEqual({ status: 'todo', count: 1, due: '2026-12-10' });
    expect(res.changes.map((c) => c.propertyId).sort()).toEqual(['count', 'due', 'status']);
  });
});

describe('buttons and automations in the database', () => {
  async function setup() {
    const r = await memoryStore();
    const ws = (await r.workspaces.create('Main')).id;
    const db = await r.databases.createDatabase(ws, 'Tasks');
    const all = await r.databases.properties(db.id);
    const title = all.find((p) => p.type === 'title')!;
    const status = all.find((p) => p.type === 'status')!;
    const finished = await r.databases.addProperty(db.id, 'Finished', 'date');
    const link = await r.databases.addProperty(db.id, 'Link', 'url');
    const row = await r.databases.addRow(db.id, { [title.id]: 'Write report', [status.id]: 'not_started', [link.id]: 'https://example.com' });
    return { r, ws, db, title, status, finished, link, row };
  }

  it('a new button property gets a label, and stores its actions', async () => {
    const { r, db, status, link } = await setup();
    const btn = await r.databases.addProperty(db.id, 'Finish', 'button');
    expect(btn.options.button).toEqual({ label: 'Finish', actions: [] });
    await r.databases.updateProperty(btn.id, { options: { button: { label: 'Done!', actions: [{ type: 'set', propertyId: status.id, value: 'done' }, { type: 'open_url', propertyId: link.id }] } } });
    const stored = (await r.databases.properties(db.id)).find((p) => p.id === btn.id)!;
    expect(stored.type).toBe('button');
    expect(stored.options.button?.actions).toHaveLength(2);
  });

  it('clicking a button sets values, returns URLs, and starts automations', async () => {
    const { r, db, status, finished, link, row } = await setup();
    const btn = await r.databases.addProperty(db.id, 'Finish', 'button', {
      button: { label: 'Finish', actions: [{ type: 'set', propertyId: status.id, value: 'done' }, { type: 'open_url', propertyId: link.id }] },
    });
    await r.databases.addAutomation(db.id, { trigger: { propertyId: status.id, value: 'done' }, actions: [{ type: 'now', propertyId: finished.id }] });
    const res = await r.databases.runButton(row.id, btn.id);
    expect(res.urls).toEqual(['https://example.com']);
    const after = (await r.databases.rows(db.id))[0];
    expect(after.values[status.id]).toBe('done');
    expect(after.values[finished.id]).toBe(localDay(new Date()));
    await expect(r.databases.runButton(row.id, status.id)).rejects.toThrow(/button/);
  });

  it('cell edits run automations once; disabled and removed automations do not run', async () => {
    const { r, db, status, finished, title, row } = await setup();
    const a = await r.databases.addAutomation(db.id, { trigger: { propertyId: status.id, value: 'done' }, actions: [{ type: 'set', propertyId: finished.id, value: '2026-01-02' }] });
    // Would loop forever if automation changes triggered automations.
    await r.databases.addAutomation(db.id, { trigger: { propertyId: title.id, any: true }, actions: [{ type: 'set', propertyId: title.id, value: 'renamed' }] });
    await r.databases.updateCell(row.id, title.id, 'New title');
    expect((await r.databases.rows(db.id))[0].values[title.id]).toBe('renamed');

    await r.databases.updateAutomation(a.id, { enabled: false });
    await r.databases.updateCell(row.id, status.id, 'done');
    expect((await r.databases.rows(db.id))[0].values[finished.id]).toBeUndefined();
    await r.databases.updateCell(row.id, status.id, 'in_progress');
    await r.databases.updateAutomation(a.id, { enabled: true });
    await r.databases.updateCell(row.id, status.id, 'done');
    expect((await r.databases.rows(db.id))[0].values[finished.id]).toBe('2026-01-02');
    // Setting the same value again is not a change.
    await r.databases.updateCell(row.id, finished.id, null);
    await r.databases.updateCell(row.id, status.id, 'done');
    expect((await r.databases.rows(db.id))[0].values[finished.id]).toBeNull();

    await r.databases.removeAutomation(a.id);
    expect((await r.databases.automations(db.id)).map((x) => x.config.trigger.propertyId)).toEqual([title.id]);
  });

  it('buttons and automations survive a backup restore', async () => {
    const { r, db, status } = await setup();
    await r.databases.addProperty(db.id, 'Finish', 'button', { button: { label: 'Finish', actions: [] } });
    await r.databases.addAutomation(db.id, { trigger: { propertyId: status.id, any: true }, actions: [] });
    const bytes = await createBackup(r.db, null);
    const fresh = await memoryStore();
    await restoreBackup(fresh.db, bytes, null);
    expect((await fresh.databases.properties(db.id)).some((p) => p.type === 'button')).toBe(true);
    expect(await fresh.databases.automations(db.id)).toHaveLength(1);
  });

  it('button properties and automations sync to another PC', async () => {
    const a = await memoryStore();
    const b = await memoryStore();
    await enableSync(a.db, { deviceName: 'A' });
    await enableSync(b.db, { deviceName: 'B' });
    const ws = (await a.workspaces.create('Main')).id;
    const db = await a.databases.createDatabase(ws, 'Tasks');
    const status = (await a.databases.properties(db.id)).find((p) => p.type === 'status')!;
    const btn = await a.databases.addProperty(db.id, 'Finish', 'button', { button: { label: 'Finish', actions: [{ type: 'set', propertyId: status.id, value: 'done' }] } });
    const auto1 = await a.databases.addAutomation(db.id, { trigger: { propertyId: status.id, value: 'done' }, actions: [] });
    await a.databases.updateAutomation(auto1.id, { enabled: false });
    const batch = (await exportBatch(a.db))!;
    await markExported(a.db, batch.seqTo);
    await applyBatches(b.db, [batch]);
    const there = (await b.databases.properties(db.id)).find((p) => p.id === btn.id);
    expect(there).toMatchObject({ type: 'button', options: { button: { label: 'Finish' } } });
    const autos = await b.databases.automations(db.id);
    expect(autos).toHaveLength(1);
    expect(autos[0]).toMatchObject({ id: auto1.id, enabled: false, config: { trigger: { propertyId: status.id, value: 'done' } } });

    await a.databases.removeAutomation(auto1.id);
    const batch2 = (await exportBatch(a.db))!;
    await markExported(a.db, batch2.seqTo);
    await applyBatches(b.db, [batch2]);
    expect(await b.databases.automations(db.id)).toHaveLength(0);
  });
});

describe('migration v14', () => {
  it('keeps the properties and rows of a v13 database and then accepts button properties', async () => {
    const db = new Database(new NodeDriver(':memory:'));
    await migrate(db, migrations.filter((m) => m.version <= 13));
    await db.run("INSERT INTO workspaces(id, name, created_at, updated_at) VALUES ('w','W',0,0)");
    await db.run("INSERT INTO pages(id, workspace_id, title, created_at, updated_at) VALUES ('db','w','Tasks',0,0)");
    await db.run(`INSERT INTO db_properties(id, database_id, name, type, options_json, sort_order) VALUES ('name','db','Name','title','{}',0), ('status','db','Status','status','{"options":[]}',1)`);
    await db.run(`INSERT INTO db_rows(id, database_id, values_json, sort_order, created_at, updated_at) VALUES ('r1','db','{"name":"Write","status":"todo"}',0,1,1)`);
    await expect(db.run("INSERT INTO db_properties(id, database_id, name, type) VALUES ('b','db','Go','button')")).rejects.toThrow();

    expect(await migrate(db)).toBe(migrations.filter((m) => m.version > 13).length);
    expect(await db.all('SELECT id, name, type, options_json, sort_order FROM db_properties ORDER BY sort_order')).toEqual([
      { id: 'name', name: 'Name', type: 'title', options_json: '{}', sort_order: 0 },
      { id: 'status', name: 'Status', type: 'status', options_json: '{"options":[]}', sort_order: 1 },
    ]);
    expect((await db.get<{ values_json: string }>("SELECT values_json FROM db_rows WHERE id = 'r1'"))?.values_json).toBe('{"name":"Write","status":"todo"}');
    await db.run("INSERT INTO db_properties(id, database_id, name, type) VALUES ('b','db','Go','button')");
    await db.run("INSERT INTO db_automations(id, database_id, created_at) VALUES ('a','db',0)");
  });
});
