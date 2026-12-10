import type { CellValue, ChartAggregate, ChartConfig, DateBucket, DbProperty, DbRow, ViewConfig } from './types';

export type { ChartAggregate, ChartConfig, ChartKind, DateBucket } from './types';
import { computedValue, displayValue, groupRows, type RelatedData } from './repos/databases';

/** Chart view of a database: rows grouped by one property, each group summarised to one number. */

export const DEFAULT_CHART: ChartConfig = { kind: 'bar', aggregate: 'count' };

export interface ChartPoint {
  key: string;
  label: string;
  value: number;
  /** Colour name from the select option, when there is one. */
  color: string;
  count: number;
}

export const CHART_COLORS: Record<string, string> = {
  gray: '#8a8578',
  blue: '#3b82f6',
  green: '#10b981',
  amber: '#f59e0b',
  red: '#ef4444',
  violet: '#8b5cf6',
  pink: '#ec4899',
  teal: '#14b8a6',
};
const CYCLE = ['blue', 'green', 'amber', 'violet', 'red', 'teal', 'pink', 'gray'];

export function chartConfigOf(config: ViewConfig): ChartConfig {
  return { ...DEFAULT_CHART, ...(config.chart ?? {}) };
}

/** Properties a chart can group by. */
export function groupableForChart(props: DbProperty[]): DbProperty[] {
  return props.filter((p) => ['select', 'status', 'multi_select', 'checkbox', 'date', 'text', 'title', 'number', 'url', 'formula', 'rollup'].includes(p.type));
}

/** Properties whose values can be summed. */
export function numericForChart(props: DbProperty[]): DbProperty[] {
  return props.filter((p) => ['number', 'formula', 'rollup'].includes(p.type));
}

function bucketDate(value: CellValue, bucket: DateBucket): string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}/.test(value)) return '';
  return bucket === 'year' ? value.slice(0, 4) : bucket === 'month' ? value.slice(0, 7) : value.slice(0, 10);
}

function summarise(values: number[], agg: ChartAggregate, count: number): number {
  if (agg === 'count') return count;
  if (!values.length) return 0;
  const round = (n: number) => Math.round(n * 100) / 100;
  switch (agg) {
    case 'sum':
      return round(values.reduce((a, b) => a + b, 0));
    case 'average':
      return round(values.reduce((a, b) => a + b, 0) / values.length);
    case 'min':
      return Math.min(...values);
    case 'max':
      return Math.max(...values);
  }
}

/** Groups the (already filtered) rows and summarises each group. Pure. */
export function chartSeries(rows: DbRow[], props: DbProperty[], cfg: ChartConfig, related?: RelatedData, noValueLabel = 'No value'): ChartPoint[] {
  const groupProp = props.find((p) => p.id === cfg.groupBy);
  const valueProp = cfg.aggregate === 'count' ? undefined : props.find((p) => p.id === cfg.valueProperty);
  const numberOf = (r: DbRow): number | null => {
    if (!valueProp) return null;
    const v = computedValue(valueProp, r, props, related);
    const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v.replace(/%$/, '')) : NaN;
    return Number.isFinite(n) ? n : null;
  };

  let groups: { key: string; label: string; color: string; rows: DbRow[] }[];
  if (!groupProp) {
    groups = [{ key: 'all', label: 'All', color: 'blue', rows }];
  } else if (groupProp.type === 'multi_select') {
    // A row with several tags counts once for each of them.
    const opts = groupProp.options.options ?? [];
    groups = opts.map((o) => ({ key: o.id, label: o.name, color: o.color, rows: rows.filter((r) => Array.isArray(r.values[groupProp.id]) && (r.values[groupProp.id] as string[]).includes(o.id)) }));
    const none = rows.filter((r) => !Array.isArray(r.values[groupProp.id]) || !(r.values[groupProp.id] as string[]).some((id) => opts.some((o) => o.id === id)));
    if (none.length) groups.unshift({ key: '', label: noValueLabel, color: 'gray', rows: none });
  } else if (groupProp.type === 'date') {
    const bucket = cfg.dateBucket ?? 'month';
    const map = new Map<string, DbRow[]>();
    for (const r of rows) {
      const k = bucketDate(r.values[groupProp.id] ?? null, bucket);
      map.set(k, [...(map.get(k) ?? []), r]);
    }
    groups = [...map.entries()]
      .sort(([a], [b]) => (a === '' ? -1 : b === '' ? 1 : a.localeCompare(b)))
      .map(([k, rs]) => ({ key: k, label: k || noValueLabel, color: 'blue', rows: rs }));
  } else if (groupProp.type === 'formula' || groupProp.type === 'rollup') {
    const map = new Map<string, DbRow[]>();
    for (const r of rows) {
      const k = displayValue(groupProp, computedValue(groupProp, r, props, related));
      map.set(k, [...(map.get(k) ?? []), r]);
    }
    groups = [...map.entries()].map(([k, rs]) => ({ key: k, label: k || noValueLabel, color: 'gray', rows: rs }));
  } else {
    groups = groupRows(rows, groupProp).map((g) => ({ ...g, label: g.key === '' ? noValueLabel : g.label }));
  }

  let points = groups.map((g, i) => {
    const nums = g.rows.map(numberOf).filter((n): n is number => n !== null);
    const color = g.color && g.color !== 'gray' ? g.color : g.key === '' ? 'gray' : CYCLE[i % CYCLE.length];
    return { key: g.key, label: g.label, value: summarise(nums, cfg.aggregate, g.rows.length), color, count: g.rows.length };
  });
  if (cfg.hideEmpty) points = points.filter((p) => p.key !== '');
  // Options with no rows stay visible in bar charts (a zero is information) but not as slices.
  if (cfg.kind === 'donut') points = points.filter((p) => p.value > 0);
  if (cfg.order === 'value') points = [...points].sort((a, b) => b.value - a.value);
  return points;
}

/** A "nice" axis maximum and tick step for values up to `max`. */
export function niceScale(max: number, ticks = 5): { max: number; step: number } {
  if (!(max > 0)) return { max: 1, step: 1 };
  const rough = max / ticks;
  const pow = 10 ** Math.floor(Math.log10(rough));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * pow).find((s) => s >= rough) ?? 10 * pow;
  return { max: Math.ceil(max / step) * step, step };
}

/** SVG arc path for a donut slice from angle a0 to a1 (radians, 0 = 12 o'clock). */
export function donutSlice(cx: number, cy: number, r: number, inner: number, a0: number, a1: number): string {
  const full = a1 - a0 >= Math.PI * 2 - 1e-9;
  if (full) a1 = a0 + Math.PI * 2 - 1e-4;
  const pt = (rad: number, a: number) => [cx + rad * Math.sin(a), cy - rad * Math.cos(a)].map((n) => Math.round(n * 100) / 100);
  const large = a1 - a0 > Math.PI ? 1 : 0;
  const [x0, y0] = pt(r, a0);
  const [x1, y1] = pt(r, a1);
  const [x2, y2] = pt(inner, a1);
  const [x3, y3] = pt(inner, a0);
  return `M${x0},${y0} A${r},${r} 0 ${large} 1 ${x1},${y1} L${x2},${y2} A${inner},${inner} 0 ${large} 0 ${x3},${y3} Z`;
}
