import { useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, Waypoints } from 'lucide-react';
import { buildLocalGraph, type LocalEdge } from '../../core/local-graph';
import { repos, useApp, wsId } from '../../app/state';
import { useT } from '../../i18n';
import { cx, Select, useAsync } from '../../components/ui';

const W = 560;
const H = 360;

async function loadLinks() {
  const ws = wsId();
  const db = repos().db;
  const pages = await db.all<{ id: string; title: string; icon: string | null; kind: string; parent_id: string | null }>(
    'SELECT id, title, icon, kind, parent_id FROM pages WHERE workspace_id = ? AND deleted_at IS NULL',
    [ws],
  );
  const live = new Set(pages.map((p) => p.id));
  const links = await db.all<{ source_id: string; target_id: string }>(
    'SELECT l.source_id, l.target_id FROM page_links l JOIN pages p ON p.id = l.source_id WHERE p.workspace_id = ?',
    [ws],
  );
  const edges: LocalEdge[] = links.filter((l) => live.has(l.source_id) && live.has(l.target_id)).map((l) => ({ source: l.source_id, target: l.target_id, kind: 'link' }));
  for (const p of pages) if (p.parent_id && live.has(p.parent_id)) edges.push({ source: p.parent_id, target: p.id, kind: 'parent' });
  return { pages: new Map(pages.map((p) => [p.id, p])), edges };
}

/** Pages within one or two links of this page, drawn around it; click one to open it. */
export function LocalGraph({ pageId }: { pageId: string }) {
  const t = useT();
  const version = useApp((s) => s.version);
  const navigate = useApp((s) => s.navigate);
  const [open, setOpen] = useState(false);
  const [depth, setDepth] = useState<'1' | '2'>('1');
  const [withParents, setWithParents] = useState(true);
  const { data } = useAsync(() => (open ? loadLinks() : Promise.resolve(null)), [open, version]);
  const graph = useMemo(() => {
    if (!data) return null;
    const edges = withParents ? data.edges : data.edges.filter((e) => e.kind === 'link');
    return buildLocalGraph(pageId, edges, { depth: Number(depth), maxNodes: 40, radius: depth === '1' ? 130 : 80 });
  }, [data, pageId, depth, withParents]);
  const pos = new Map(graph?.nodes.map((n) => [n.id, n]) ?? []);
  const label = (id: string) => {
    const p = data?.pages.get(id);
    const text = p ? (p.icon ? p.icon + ' ' : '') + (p.title || t('common.untitled')) : '?';
    return text.length > 22 ? text.slice(0, 21) + '…' : text;
  };

  return (
    <section className="mt-6" aria-label={t('localGraph.title')}>
      <button className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-faint hover:text-muted" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        {open ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
        <Waypoints className="size-3.5" /> {t('localGraph.title')}
      </button>
      {open && graph ? (
        <div className="mt-2 rounded-lg border border-line bg-elevated p-2">
          <div className="mb-1 flex items-center gap-3 text-xs text-muted">
            <Select
              ariaLabel={t('localGraph.depth')}
              value={depth}
              onChange={setDepth}
              className="h-7 text-xs"
              options={[
                { value: '1', label: t('localGraph.depth1') },
                { value: '2', label: t('localGraph.depth2') },
              ]}
            />
            <label className="flex items-center gap-1.5">
              <input type="checkbox" checked={withParents} onChange={(e) => setWithParents(e.target.checked)} />
              {t('localGraph.parents')}
            </label>
            <span className="flex-1" />
            {graph.hidden ? <span>{t('localGraph.hidden', { n: graph.hidden })}</span> : null}
          </div>
          {graph.nodes.length < 2 ? (
            <p className="py-6 text-center text-sm text-faint">{t('localGraph.empty')}</p>
          ) : (
            <svg role="img" aria-label={t('localGraph.title')} viewBox={`${-W / 2} ${-H / 2} ${W} ${H}`} className="block h-[360px] w-full">
              {graph.edges.map((e) => {
                const a = pos.get(e.source)!;
                const b = pos.get(e.target)!;
                return <line key={`${e.source}-${e.target}-${e.kind}`} x1={a.x} y1={a.y} x2={b.x} y2={b.y} stroke="var(--color-line-strong)" strokeWidth={1.2} strokeDasharray={e.kind === 'parent' ? '4 3' : undefined} />;
              })}
              {graph.nodes.map((n) => {
                const center = n.level === 0;
                return (
                  <g
                    key={n.id}
                    data-node={n.id}
                    transform={`translate(${n.x},${n.y})`}
                    role={center ? undefined : 'link'}
                    tabIndex={center ? undefined : 0}
                    aria-label={center ? undefined : label(n.id)}
                    className={cx(!center && 'cursor-pointer')}
                    onClick={() => !center && navigate({ name: 'page', id: n.id })}
                    onKeyDown={(e) => e.key === 'Enter' && !center && navigate({ name: 'page', id: n.id })}
                  >
                    {/* Hit area covering the dot and its label, so the whole name is clickable. */}
                    <rect x={-70} y={center ? -28 : -24} width={140} height={center ? 40 : 32} fill="transparent" />
                    <circle r={center ? 9 : n.level === 1 ? 6 : 4.5} fill={center ? 'var(--color-accent)' : n.level === 1 ? 'var(--color-accent-soft, #c7c7f5)' : 'var(--color-line-strong)'} stroke="var(--color-accent)" strokeWidth={center ? 0 : 1} />
                    <text y={center ? -14 : -10} textAnchor="middle" fontSize={center ? 12 : 11} fontWeight={center ? 600 : 400} fill="var(--color-fg)">
                      {label(n.id)}
                    </text>
                  </g>
                );
              })}
            </svg>
          )}
        </div>
      ) : null}
    </section>
  );
}
