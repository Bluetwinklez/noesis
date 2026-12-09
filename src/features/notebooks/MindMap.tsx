import { useMemo, useState } from 'react';
import { ChevronsDownUp, ChevronsUpDown, Download } from 'lucide-react';
import { branchIds, layoutMindMap, parseOutline, type MindNode } from '../../core/mind-map';
import type { Citation } from '../../core/types';
import { useT } from '../../i18n';
import { Button } from '../../components/ui';
import { saveFile } from '../../lib/platform';
import { safeFileName } from '../../lib/util';
import { reportError } from '../../app/services';

const CHAR_W = 7.2;
const NODE_H = 28;

function fit(label: string, width: number) {
  const max = Math.max(4, Math.floor((width - 24) / CHAR_W));
  return label.length > max ? label.slice(0, max - 1).trimEnd() + '…' : label;
}

/** Self-contained SVG markup for saving the visible map as a file. */
function standaloneSvg(svg: SVGSVGElement): string {
  const clone = svg.cloneNode(true) as SVGSVGElement;
  clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
  const style = document.createElementNS('http://www.w3.org/2000/svg', 'style');
  style.textContent =
    'text{font:12px "Segoe UI",system-ui,sans-serif;fill:#23211d}.mm-edge{fill:none;stroke:#b9b4aa;stroke-width:1.5}.mm-node rect{fill:#fff;stroke:#d6d3cc}.mm-root rect{fill:#5b5bd6;stroke:#5b5bd6}.mm-root text{fill:#fff;font-weight:600}.mm-ref{fill:#5b5bd6}';
  clone.insertBefore(style, clone.firstChild);
  return '<?xml version="1.0" encoding="UTF-8"?>\n' + new XMLSerializer().serializeToString(clone);
}

/**
 * Draws a notebook mind map from its Markdown outline. Click a branch to fold or
 * unfold it; citation badges open the cited source passage.
 */
export function MindMap({ markdown, title, citations, onOpenCitation }: { markdown: string; title: string; citations: Citation[]; onOpenCitation?: (c: Citation) => void }) {
  const t = useT();
  const root = useMemo(() => parseOutline(markdown, title), [markdown, title]);
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const layout = useMemo(() => layoutMindMap(root, { collapsed, charWidth: CHAR_W }), [root, collapsed]);
  const byN = useMemo(() => new Map(citations.map((c) => [c.n, c])), [citations]);
  const [svgEl, setSvgEl] = useState<SVGSVGElement | null>(null);

  const toggle = (n: MindNode) => {
    if (!n.children.length) return;
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(n.id)) next.delete(n.id);
      else next.add(n.id);
      return next;
    });
  };

  if (!root.children.length) return <p className="text-sm text-muted">{t('nb.mindMap.empty')}</p>;

  return (
    <div>
      <div className="mb-2 flex flex-wrap gap-2">
        <Button size="sm" variant="ghost" icon={<ChevronsUpDown className="size-3.5" />} onClick={() => setCollapsed(new Set())}>
          {t('nb.mindMap.expandAll')}
        </Button>
        <Button size="sm" variant="ghost" icon={<ChevronsDownUp className="size-3.5" />} onClick={() => setCollapsed(new Set(root.children.flatMap((c) => branchIds(c))))}>
          {t('nb.mindMap.collapseAll')}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          icon={<Download className="size-3.5" />}
          disabled={!svgEl}
          onClick={() => svgEl && void saveFile(`${safeFileName(title || 'mind-map')}.svg`, standaloneSvg(svgEl), [{ name: 'SVG', extensions: ['svg'] }]).catch(reportError)}
        >
          {t('nb.mindMap.exportSvg')}
        </Button>
      </div>
      <div className="max-h-[60vh] overflow-auto rounded-lg border border-line bg-inset">
        <svg
          ref={setSvgEl}
          role="img"
          aria-label={t('nb.mindMap.label', { title: root.label })}
          width={layout.width}
          height={layout.height}
          viewBox={`0 0 ${layout.width} ${layout.height}`}
          className="block"
        >
          {layout.edges.map(({ from, to }) => {
            const x1 = from.x + from.width;
            const x2 = to.x;
            const mid = (x1 + x2) / 2;
            return <path key={to.node.id} className="mm-edge" d={`M${x1},${from.y} C${mid},${from.y} ${mid},${to.y} ${x2},${to.y}`} fill="none" stroke="var(--color-line-strong, #b9b4aa)" strokeWidth={1.5} />;
          })}
          {layout.nodes.map((p) => {
            const isRoot = p.depth === 0;
            const refs = p.node.refs.filter((r) => byN.has(r));
            const refW = refs.length * 18;
            const labelW = p.width - refW;
            return (
              <g
                key={p.node.id}
                className={isRoot ? 'mm-node mm-root' : 'mm-node'}
                transform={`translate(${p.x},${p.y - NODE_H / 2})`}
                data-node={p.node.label}
                role={p.hasChildren ? 'button' : undefined}
                aria-expanded={p.hasChildren ? !p.collapsed : undefined}
                aria-label={p.node.label}
                tabIndex={p.hasChildren ? 0 : undefined}
                onClick={() => toggle(p.node)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    toggle(p.node);
                  }
                }}
                style={{ cursor: p.hasChildren ? 'pointer' : 'default' }}
              >
                <title>{p.node.label}</title>
                <rect
                  width={p.width}
                  height={NODE_H}
                  rx={8}
                  fill={isRoot ? 'var(--accent, #5b5bd6)' : 'var(--color-elevated, #fff)'}
                  stroke={isRoot ? 'var(--accent, #5b5bd6)' : p.collapsed ? 'var(--accent, #5b5bd6)' : 'var(--color-line, #d6d3cc)'}
                  strokeDasharray={p.collapsed ? '4 3' : undefined}
                />
                <text x={12} y={NODE_H / 2 + 4} fontSize={12} fontWeight={isRoot ? 600 : 400} fill={isRoot ? '#fff' : 'var(--color-fg, #23211d)'}>
                  {fit(p.node.label, labelW)}
                  {p.collapsed ? ` (+${p.node.children.length})` : ''}
                </text>
                {refs.map((r, i) => (
                  <g
                    key={r}
                    transform={`translate(${labelW + i * 18 - 4},${NODE_H / 2})`}
                    role="button"
                    aria-label={t('nb.mindMap.openCitation', { n: r })}
                    tabIndex={0}
                    onClick={(e) => {
                      e.stopPropagation();
                      const c = byN.get(r);
                      if (c) onOpenCitation?.(c);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.stopPropagation();
                        const c = byN.get(r);
                        if (c) onOpenCitation?.(c);
                      }
                    }}
                    style={{ cursor: 'pointer' }}
                  >
                    <circle className="mm-ref" r={8} cx={8} fill="var(--accent, #5b5bd6)" opacity={0.9} />
                    <text x={8} y={3.5} fontSize={9} textAnchor="middle" fill="#fff">
                      {r}
                    </text>
                  </g>
                ))}
              </g>
            );
          })}
        </svg>
      </div>
    </div>
  );
}
