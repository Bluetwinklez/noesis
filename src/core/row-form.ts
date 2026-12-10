import type { CellValue, DbProperty } from './types';

/** Properties a person fills in on the row form (computed, relation and button fields are left out). */
export function formFields(props: DbProperty[]): DbProperty[] {
  const fields = props.filter((p) => !['formula', 'rollup', 'relation', 'button'].includes(p.type));
  return [...fields.filter((p) => p.type === 'title'), ...fields.filter((p) => p.type !== 'title')];
}

export type FormDraft = Record<string, string | boolean | string[]>;

/** Turns what was typed into cell values; reports fields that are wrong. */
export function formValues(props: DbProperty[], draft: FormDraft): { values: Record<string, CellValue>; errors: Record<string, 'required' | 'number' | 'url' | 'date'> } {
  const values: Record<string, CellValue> = {};
  const errors: Record<string, 'required' | 'number' | 'url' | 'date'> = {};
  for (const p of formFields(props)) {
    const raw = draft[p.id];
    switch (p.type) {
      case 'checkbox':
        values[p.id] = raw === true;
        break;
      case 'multi_select': {
        const ids = Array.isArray(raw) ? raw.filter((id) => p.options.options?.some((o) => o.id === id)) : [];
        if (ids.length) values[p.id] = ids;
        break;
      }
      case 'select':
      case 'status':
        if (typeof raw === 'string' && p.options.options?.some((o) => o.id === raw)) values[p.id] = raw;
        break;
      case 'number': {
        const text = typeof raw === 'string' ? raw.trim().replace(',', '.') : '';
        if (!text) break;
        const n = Number(text);
        if (Number.isFinite(n)) values[p.id] = n;
        else errors[p.id] = 'number';
        break;
      }
      case 'date': {
        const text = typeof raw === 'string' ? raw.trim() : '';
        if (!text) break;
        if (/^\d{4}-\d{2}-\d{2}$/.test(text) && !Number.isNaN(Date.parse(text))) values[p.id] = text;
        else errors[p.id] = 'date';
        break;
      }
      case 'url': {
        const text = typeof raw === 'string' ? raw.trim() : '';
        if (!text) break;
        if (/^https?:\/\/\S+$/i.test(text)) values[p.id] = text;
        else errors[p.id] = 'url';
        break;
      }
      default: {
        const text = typeof raw === 'string' ? raw.trim() : '';
        if (text) values[p.id] = text;
        else if (p.type === 'title') errors[p.id] = 'required';
      }
    }
  }
  return { values, errors };
}
