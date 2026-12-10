import type { CellValue, DbAction, DbAutomation, DbProperty, PropertyType } from './types';

/**
 * Database buttons and automations. Pure functions over a row's values, so the repository can run
 * them inside its write transaction and the tests can call them directly.
 *
 * Loop guard: automations only look at the changes the person (or an MCP client, or a button) made.
 * What an automation changes is written with the row but never checked against triggers again, so
 * an automation cannot trigger itself or another automation, and each fires at most once per edit.
 */

export interface CellChange {
  propertyId: string;
  before: CellValue | undefined;
  after: CellValue;
}

/** Property types an action can write. */
export const SETTABLE_TYPES: PropertyType[] = ['title', 'text', 'number', 'date', 'checkbox', 'select', 'status', 'url'];
/** Property types an automation can watch. */
export const TRIGGER_TYPES: PropertyType[] = SETTABLE_TYPES;

export const settableProps = (props: DbProperty[]) => props.filter((p) => SETTABLE_TYPES.includes(p.type));

/** YYYY-MM-DD in local time, the format of date cells. */
export function localDay(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** Empty, unchecked and missing are the same "no value"; lists compare by content. */
function norm(v: CellValue | undefined): string | number | boolean | null {
  if (v === undefined || v === null || v === '' || v === false) return null;
  if (Array.isArray(v)) return v.length ? JSON.stringify([...v].sort()) : null;
  return v;
}
export const sameValue = (a: CellValue | undefined, b: CellValue | undefined) => norm(a) === norm(b);

/**
 * The value an action writes into a property of the given type, or undefined when the action does
 * not fit the property (a deleted option, text for a number, `now` for a text property).
 */
export function actionValue(prop: DbProperty, action: DbAction, now: Date): CellValue | undefined {
  if (!SETTABLE_TYPES.includes(prop.type)) return undefined;
  if (action.type === 'now') return prop.type === 'date' ? localDay(now) : undefined;
  if (action.type !== 'set') return undefined;
  const v = action.value;
  const empty = v === null || v === undefined || v === '';
  switch (prop.type) {
    case 'checkbox':
      return v === true || v === 'true';
    case 'number': {
      if (empty) return null;
      const n = Number(v);
      return Number.isFinite(n) ? n : undefined;
    }
    case 'select':
    case 'status':
      if (empty) return null;
      return prop.options.options?.some((o) => o.id === v) ? String(v) : undefined;
    case 'date':
      if (empty) return null;
      return /^\d{4}-\d{2}-\d{2}/.test(String(v)) ? String(v).slice(0, 10) : undefined;
    default:
      return empty ? '' : Array.isArray(v) ? v.join(', ') : String(v);
  }
}

export interface ActionResult {
  values: Record<string, CellValue>;
  /** One entry per property that really changed (first value before, last value after). */
  changes: CellChange[];
  /** URLs to open, in order (from `open_url` steps, read after the steps before them). */
  urls: string[];
}

/** Runs actions on a copy of a row's values, in order. */
export function applyActions(
  values: Record<string, CellValue>,
  actions: DbAction[],
  props: DbProperty[],
  now: Date,
): ActionResult {
  const out = { ...values };
  const byId = new Map(props.map((p) => [p.id, p]));
  const urls: string[] = [];
  const touched: string[] = [];
  for (const a of actions) {
    const p = byId.get(a.propertyId);
    if (!p) continue;
    if (a.type === 'open_url') {
      const url = out[p.id];
      if (typeof url === 'string' && url.trim()) urls.push(url.trim());
      continue;
    }
    const v = actionValue(p, a, now);
    if (v === undefined) continue;
    out[p.id] = v;
    if (!touched.includes(p.id)) touched.push(p.id);
  }
  const changes = touched
    .filter((id) => !sameValue(values[id], out[id]))
    .map((id) => ({ propertyId: id, before: values[id], after: out[id] }));
  return { values: out, changes, urls };
}

/** Whether a change of one cell sets off an automation. */
export function triggerMatches(auto: Pick<DbAutomation, 'enabled' | 'config'>, change: CellChange): boolean {
  const tr = auto.config.trigger;
  if (!auto.enabled || !tr || tr.propertyId !== change.propertyId) return false;
  if (sameValue(change.before, change.after)) return false;
  if (tr.any || tr.value === undefined) return true;
  return sameValue(change.after, tr.value);
}

export interface AutomationResult {
  values: Record<string, CellValue>;
  /** Ids of the automations that ran, in order. */
  fired: string[];
  /** What the automations changed (never fed back into triggers). */
  changes: CellChange[];
}

/**
 * Runs every enabled automation whose trigger matches one of `changes` (the edit that was just
 * made), in order, on a copy of `values`. Only `set` and `now` steps run; `open_url` is for buttons.
 */
export function runAutomations(
  values: Record<string, CellValue>,
  changes: CellChange[],
  automations: DbAutomation[],
  props: DbProperty[],
  now: Date,
): AutomationResult {
  let out = values;
  const fired: string[] = [];
  for (const auto of automations) {
    if (!changes.some((c) => triggerMatches(auto, c))) continue;
    const steps = auto.config.actions.filter((a) => a.type !== 'open_url');
    out = applyActions(out, steps, props, now).values;
    fired.push(auto.id);
  }
  const ids = new Set(Object.keys(out).concat(Object.keys(values)));
  const autoChanges = [...ids]
    .filter((id) => !sameValue(values[id], out[id]))
    .map((id) => ({ propertyId: id, before: values[id], after: out[id] ?? null }));
  return { values: out, fired, changes: autoChanges };
}
