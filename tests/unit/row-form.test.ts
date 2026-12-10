import { describe, expect, it } from 'vitest';
import { formFields, formValues } from '../../src/core/row-form';
import type { DbProperty } from '../../src/core/types';
import { memoryStore } from '../helpers';

const P = (id: string, type: DbProperty['type'], options: DbProperty['options'] = {}): DbProperty => ({ id, database_id: 'd', name: id, type, options, sort_order: 0 });
const props = [
  P('notes', 'text'),
  P('title', 'title'),
  P('pages', 'number'),
  P('read', 'checkbox'),
  P('genre', 'select', { options: [{ id: 'g1', name: 'Novel', color: 'blue' }] }),
  P('tags', 'multi_select', { options: [{ id: 't1', name: 'A', color: 'red' }, { id: 't2', name: 'B', color: 'red' }] }),
  P('when', 'date'),
  P('link', 'url'),
  P('total', 'formula'),
  P('rel', 'relation'),
  P('mark', 'button'),
];

describe('row form', () => {
  it('lists editable fields with the title first', () => {
    expect(formFields(props).map((p) => p.id)).toEqual(['title', 'notes', 'pages', 'read', 'genre', 'tags', 'when', 'link']);
  });

  it('converts input to cell values and skips empty fields', () => {
    const { values, errors } = formValues(props, { title: '  Dune ', pages: '412,5', read: true, genre: 'g1', tags: ['t2', 'zzz'], when: '2026-03-01', link: 'https://example.com/dune', notes: '' });
    expect(errors).toEqual({});
    expect(values).toEqual({ title: 'Dune', pages: 412.5, read: true, genre: 'g1', tags: ['t2'], when: '2026-03-01', link: 'https://example.com/dune' });
  });

  it('reports a missing title and malformed numbers, dates and links', () => {
    const { errors } = formValues(props, { title: ' ', pages: 'lots', when: 'tomorrow', link: 'example.com', genre: 'nope' });
    expect(errors).toEqual({ title: 'required', pages: 'number', when: 'date', link: 'url' });
  });

  it('adds the row to the database', async () => {
    const r = await memoryStore();
    const ws = (await r.workspaces.create('Main')).id;
    const db = await r.databases.createDatabase(ws, 'Books');
    const dbProps = await r.databases.properties(db.id);
    const title = dbProps.find((p) => p.type === 'title')!;
    const { values } = formValues(dbProps, { [title.id]: 'Solaris' });
    await r.databases.addRow(db.id, values);
    expect((await r.databases.rows(db.id)).some((row) => row.values[title.id] === 'Solaris')).toBe(true);
  });
});
