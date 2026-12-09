import { useMemo, useState } from 'react';
import { BarChart3 } from 'lucide-react';
import { CHART_COLORS, chartConfigOf, chartSeries, donutSlice, groupableForChart, niceScale, numericForChart, type ChartConfig, type ChartPoint } from '../../core/chart';
import type { DbProperty, DbRow, DbView } from '../../core/types';
import type { RelatedData } from '../../core/repos/databases';
import { repos } from '../../app/state';
import { useT, type MessageKey } from '../../i18n';
import { Button, Popover, Select } from '../../components/ui';
import { reportError } from '../../app/services';

const fmt = (n: number) => (Number.isInteger(n) ? n.toLocaleString() : n.toLocaleString(undefined, { maximumFractionDigits: 2 }));
const colorOf = (p: ChartPoint) => CHART_COLORS[p.color] ?? CHART_COLORS.blue;
const short = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

function BarChart({ points, horizontal, label }: { points: ChartPoint[]; horizontal: boolean; label: string }) {
  const { max, step } = niceScale(Math.max(0, ...points.map((p) => p.value)));
  const ticks = Array.from({ length: Math.round(max / step) + 1 }, (_, i) => i * step);
  if (horizontal) {
    const rowH = 30;
    const left = 150;
    const width = 720;
    const plot = width - left - 60;
    const height = points.length * rowH + 30;
    return (
      <svg role="img" aria-label={label} viewBox={`0 0 ${width} ${height}`} width="100%" style={{ maxWidth: width }}>
        {ticks.map((v) => (
          <g key={v}>
            <line x1={left + (v / max) * plot} x2={left + (v / max) * plot} y1={0} y2={height - 24} stroke="var(--color-line)" />
            <text x={left + (v / max) * plot} y={height - 8} fontSize={11} textAnchor="middle" fill="var(--color-muted)">
              {fmt(v)}
            </text>
          </g>
        ))}
        {points.map((p, i) => {
          const w = max ? (p.value / max) * plot : 0;
          return (
            <g key={p.key} data-point={p.label}>
              <title>{`${p.label}: ${fmt(p.value)}`}</title>
              <text x={left - 8} y={i * rowH + rowH / 2 + 4} fontSize={12} textAnchor="end" fill="var(--color-fg)">
                {short(p.label, 22)}
              </text>
              <rect x={left} y={i * rowH + 6} width={Math.max(w, p.value ? 2 : 0)} height={rowH - 12} rx={3} fill={colorOf(p)} />
              <text x={left + w + 6} y={i * rowH + rowH / 2 + 4} fontSize={11} fill="var(--color-muted)">
                {fmt(p.value)}
              </text>
            </g>
          );
        })}
      </svg>
    );
  }
  const height = 300;
  const top = 16;
  const bottom = 56;
  const left = 48;
  const slot = Math.max(36, Math.min(90, 640 / Math.max(points.length, 1)));
  const width = left + points.length * slot + 16;
  const plot = height - top - bottom;
  const y = (v: number) => top + plot - (max ? (v / max) * plot : 0);
  return (
    <svg role="img" aria-label={label} viewBox={`0 0 ${width} ${height}`} width={width} height={height}>
      {ticks.map((v) => (
        <g key={v}>
          <line x1={left} x2={width - 8} y1={y(v)} y2={y(v)} stroke="var(--color-line)" />
          <text x={left - 6} y={y(v) + 4} fontSize={11} textAnchor="end" fill="var(--color-muted)">
            {fmt(v)}
          </text>
        </g>
      ))}
      {points.map((p, i) => {
        const x = left + i * slot + slot * 0.15;
        const w = slot * 0.7;
        return (
          <g key={p.key} data-point={p.label}>
            <title>{`${p.label}: ${fmt(p.value)}`}</title>
            <rect x={x} y={y(p.value)} width={w} height={top + plot - y(p.value)} rx={3} fill={colorOf(p)} />
            <text x={x + w / 2} y={y(p.value) - 4} fontSize={11} textAnchor="middle" fill="var(--color-muted)">
              {fmt(p.value)}
            </text>
            <text x={x + w / 2} y={top + plot + 16} fontSize={11} textAnchor="middle" fill="var(--color-fg)">
              {short(p.label, Math.max(4, Math.floor(slot / 7)))}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

function LineChart({ points, label }: { points: ChartPoint[]; label: string }) {
  const { max, step } = niceScale(Math.max(0, ...points.map((p) => p.value)));
  const ticks = Array.from({ length: Math.round(max / step) + 1 }, (_, i) => i * step);
  const height = 300;
  const top = 16;
  const bottom = 56;
  const left = 48;
  const slot = Math.max(40, Math.min(90, 640 / Math.max(points.length, 1)));
  const width = left + points.length * slot + 16;
  const plot = height - top - bottom;
  const y = (v: number) => top + plot - (max ? (v / max) * plot : 0);
  const x = (i: number) => left + i * slot + slot / 2;
  const d = points.map((p, i) => `${i ? 'L' : 'M'}${x(i)},${y(p.value)}`).join(' ');
  return (
    <svg role="img" aria-label={label} viewBox={`0 0 ${width} ${height}`} width={width} height={height}>
      {ticks.map((v) => (
        <g key={v}>
          <line x1={left} x2={width - 8} y1={y(v)} y2={y(v)} stroke="var(--color-line)" />
          <text x={left - 6} y={y(v) + 4} fontSize={11} textAnchor="end" fill="var(--color-muted)">
            {fmt(v)}
          </text>
        </g>
      ))}
      <path d={d} fill="none" stroke={CHART_COLORS.blue} strokeWidth={2} />
      {points.map((p, i) => (
        <g key={p.key} data-point={p.label}>
          <title>{`${p.label}: ${fmt(p.value)}`}</title>
          <circle cx={x(i)} cy={y(p.value)} r={4} fill={CHART_COLORS.blue} />
          <text x={x(i)} y={y(p.value) - 8} fontSize={11} textAnchor="middle" fill="var(--color-muted)">
            {fmt(p.value)}
          </text>
          <text x={x(i)} y={top + plot + 16} fontSize={11} textAnchor="middle" fill="var(--color-fg)">
            {short(p.label, Math.max(4, Math.floor(slot / 7)))}
          </text>
        </g>
      ))}
    </svg>
  );
}

function DonutChart({ points, label, totalLabel }: { points: ChartPoint[]; label: string; totalLabel: string }) {
  const total = points.reduce((a, p) => a + p.value, 0);
  let angle = 0;
  return (
    <div className="flex flex-wrap items-center gap-6">
      <svg role="img" aria-label={label} viewBox="0 0 220 220" width={220} height={220}>
        {points.map((p) => {
          const a0 = angle;
          angle += total ? (p.value / total) * Math.PI * 2 : 0;
          return (
            <path key={p.key} data-point={p.label} d={donutSlice(110, 110, 100, 62, a0, angle)} fill={colorOf(p)}>
              <title>{`${p.label}: ${fmt(p.value)}`}</title>
            </path>
          );
        })}
        <text x={110} y={108} textAnchor="middle" fontSize={22} fontWeight={600} fill="var(--color-fg)">
          {fmt(total)}
        </text>
        <text x={110} y={128} textAnchor="middle" fontSize={11} fill="var(--color-muted)">
          {totalLabel}
        </text>
      </svg>
      <ul className="space-y-1 text-sm">
        {points.map((p) => (
          <li key={p.key} className="flex items-center gap-2">
            <span className="inline-block size-3 rounded-sm" style={{ background: colorOf(p) }} />
            <span>{p.label}</span>
            <span className="text-faint">
              {fmt(p.value)} · {total ? Math.round((p.value / total) * 100) : 0}%
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function ChartSettings({ view, props, reload }: { view: DbView; props: DbProperty[]; reload: () => void }) {
  const t = useT();
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const cfg = chartConfigOf(view.config);
  const groupProp = props.find((p) => p.id === cfg.groupBy);
  const save = async (patch: Partial<ChartConfig>) => {
    try {
      await repos().databases.updateView(view.id, { config: { ...view.config, chart: { ...cfg, ...patch } } });
      reload();
    } catch (e) {
      reportError(e);
    }
  };
  const numeric = numericForChart(props);
  return (
    <>
      <Button size="sm" variant="ghost" icon={<BarChart3 className="size-3.5" />} onClick={(e) => setAnchor(e.currentTarget)}>
        {t('db.chart.settings')}
      </Button>
      <Popover anchor={anchor} open={!!anchor} onClose={() => setAnchor(null)} align="end">
        <div className="grid w-[320px] grid-cols-[110px_1fr] items-center gap-2 p-3 text-xs">
          <span>{t('db.chart.type')}</span>
          <Select
            ariaLabel={t('db.chart.type')}
            value={cfg.kind}
            onChange={(v) => void save({ kind: v })}
            options={(['bar', 'horizontal_bar', 'line', 'donut'] as const).map((k) => ({ value: k, label: t(`db.chart.kind.${k}` as MessageKey) }))}
          />
          <span>{t('db.chart.groupBy')}</span>
          <Select
            ariaLabel={t('db.chart.groupBy')}
            value={cfg.groupBy ?? ''}
            onChange={(v) => void save({ groupBy: v || undefined })}
            options={[{ value: '', label: '—' }, ...groupableForChart(props).map((p) => ({ value: p.id, label: p.name }))]}
          />
          {groupProp?.type === 'date' ? (
            <>
              <span>{t('db.chart.bucket')}</span>
              <Select
                ariaLabel={t('db.chart.bucket')}
                value={cfg.dateBucket ?? 'month'}
                onChange={(v) => void save({ dateBucket: v })}
                options={(['day', 'month', 'year'] as const).map((b) => ({ value: b, label: t(`db.chart.bucket.${b}` as MessageKey) }))}
              />
            </>
          ) : null}
          <span>{t('db.chart.value')}</span>
          <Select
            ariaLabel={t('db.chart.value')}
            value={cfg.aggregate}
            onChange={(v) => void save({ aggregate: v, valueProperty: v === 'count' ? cfg.valueProperty : (cfg.valueProperty ?? numeric[0]?.id) })}
            options={(['count', 'sum', 'average', 'min', 'max'] as const)
              .filter((a) => a === 'count' || numeric.length)
              .map((a) => ({ value: a, label: t(`db.chart.agg.${a}` as MessageKey) }))}
          />
          {cfg.aggregate !== 'count' ? (
            <>
              <span>{t('db.property')}</span>
              <Select ariaLabel={t('db.chart.valueProperty')} value={cfg.valueProperty ?? ''} onChange={(v) => void save({ valueProperty: v || undefined })} options={numeric.map((p) => ({ value: p.id, label: p.name }))} />
            </>
          ) : null}
          <span>{t('db.chart.order')}</span>
          <Select
            ariaLabel={t('db.chart.order')}
            value={cfg.order ?? 'natural'}
            onChange={(v) => void save({ order: v })}
            options={[
              { value: 'natural', label: t('db.chart.order.natural') },
              { value: 'value', label: t('db.chart.order.value') },
            ]}
          />
          <span />
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={!!cfg.hideEmpty} onChange={(e) => void save({ hideEmpty: e.target.checked })} />
            {t('db.chart.hideEmpty')}
          </label>
        </div>
      </Popover>
    </>
  );
}

export function ChartView({ rows, props, related, view }: { rows: DbRow[]; props: DbProperty[]; related: RelatedData; view: DbView }) {
  const t = useT();
  const cfg = chartConfigOf(view.config);
  const points = useMemo(() => chartSeries(rows, props, cfg, related, t('db.chart.noValue')), [rows, props, cfg, related, t]);
  const groupProp = props.find((p) => p.id === cfg.groupBy);
  const valueProp = props.find((p) => p.id === cfg.valueProperty);
  if (!groupProp) return <p className="py-8 text-center text-sm text-muted">{t('db.chart.pickGroup')}</p>;
  if (!rows.length || !points.length) return <p className="py-8 text-center text-sm text-muted">{t('db.chart.empty')}</p>;
  const what = cfg.aggregate === 'count' ? t('db.chart.agg.count') : `${t(`db.chart.agg.${cfg.aggregate}` as MessageKey)} · ${valueProp?.name ?? ''}`;
  const label = t('db.chart.label', { what, by: groupProp.name });
  return (
    <div className="overflow-x-auto rounded-lg border border-line bg-elevated p-4">
      <div className="mb-3 text-xs text-muted">{label}</div>
      {cfg.kind === 'donut' ? (
        <DonutChart points={points} label={label} totalLabel={what} />
      ) : cfg.kind === 'line' ? (
        <LineChart points={points} label={label} />
      ) : (
        <BarChart points={points} horizontal={cfg.kind === 'horizontal_bar'} label={label} />
      )}
    </div>
  );
}
