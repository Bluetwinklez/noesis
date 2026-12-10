import { Node } from '@tiptap/core';
import { NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from '@tiptap/react';
import { useEffect, useId, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { Download, ExternalLink, FilePlus2, Maximize2, Minus, Plus, StickyNote, Trash2, Upload } from 'lucide-react';
import {
  addCard,
  canvasText,
  cardAt,
  CARD_COLORS,
  connect,
  edgeEnds,
  emptyCanvas,
  fitView,
  fromJsonCanvas,
  normalizeCanvas,
  removeItems,
  toJsonCanvas,
  updateCard,
  type CanvasCard,
  type CanvasData,
  type CardColor,
} from '../core/canvas';
import { PAGE_LINK_PREFIX } from '../core/doc';
import type { PageMeta } from '../core/types';
import { repos, useApp, wsId } from '../app/state';
import { useT } from '../i18n';
import { cx, IconButton, Input, Popover } from '../components/ui';
import { pickFiles, saveFile } from '../lib/platform';
import { reportError } from '../app/services';
import { embedCandidates } from './page-embed';

declare module '@tiptap/core' {
  interface Commands<ReturnType> {
    canvas: { insertCanvas: () => ReturnType };
  }
}

const CARD_BG: Record<CardColor, string> = {
  none: 'var(--color-elevated)',
  red: 'color-mix(in srgb, #ef4444 14%, var(--color-elevated))',
  amber: 'color-mix(in srgb, #f59e0b 16%, var(--color-elevated))',
  green: 'color-mix(in srgb, #10b981 14%, var(--color-elevated))',
  blue: 'color-mix(in srgb, #3b82f6 14%, var(--color-elevated))',
  violet: 'color-mix(in srgb, #8b5cf6 14%, var(--color-elevated))',
};
const SWATCH: Record<CardColor, string> = { none: 'transparent', red: '#ef4444', amber: '#f59e0b', green: '#10b981', blue: '#3b82f6', violet: '#8b5cf6' };

type Drag =
  | { kind: 'pan'; sx: number; sy: number; ox: number; oy: number }
  | { kind: 'move'; sx: number; sy: number; start: Map<string, { x: number; y: number }>; moved: boolean }
  | { kind: 'resize'; id: string; sx: number; sy: number; w: number; h: number }
  | { kind: 'connect'; from: string; x: number; y: number }
  | { kind: 'height'; sy: number; h: number };

function usePageTitles(ids: string[]) {
  const version = useApp((s) => s.version);
  const key = [...new Set(ids)].sort().join(',');
  const [titles, setTitles] = useState<Map<string, PageMeta | null>>(new Map());
  useEffect(() => {
    let alive = true;
    void Promise.all(key ? key.split(',').map((id) => repos().pages.get(id).then((p) => [id, p && !p.deleted_at ? p : null] as const)) : []).then((entries) => {
      if (alive) setTitles(new Map(entries));
    });
    return () => {
      alive = false;
    };
  }, [key, version]);
  return titles;
}

function PagePicker({ onPick }: { onPick: (p: PageMeta) => void }) {
  const t = useT();
  const [q, setQ] = useState('');
  const [pages, setPages] = useState<PageMeta[]>([]);
  useEffect(() => {
    void repos()
      .pages.listTree(wsId())
      .then((all) => setPages(all.filter((p) => p.kind === 'page' || p.kind === 'database')));
  }, []);
  return (
    <div className="w-72 space-y-2 p-2">
      <Input autoFocus placeholder={t('embed.search')} aria-label={t('embed.search')} value={q} onChange={(e) => setQ(e.target.value)} />
      <div className="max-h-56 overflow-auto">
        {embedCandidates(pages, q)
          .slice(0, 8)
          .map((p) => (
            <button key={p.id} className="flex w-full items-center gap-2 rounded px-2 py-1 text-left text-sm hover:bg-hover" onClick={() => onPick(p)}>
              <span>{p.icon ?? '📄'}</span>
              <span className="truncate">{p.title || t('common.untitled')}</span>
            </button>
          ))}
      </div>
    </div>
  );
}

function CanvasView({ node, updateAttributes, editor, selected: nodeSelected }: NodeViewProps) {
  const t = useT();
  const editable = editor.isEditable;
  const stored = useMemo(() => normalizeCanvas(node.attrs.data), [node.attrs.data]);
  const [data, setData] = useState<CanvasData>(stored);
  const [view, setView] = useState({ x: 0, y: 0, zoom: 1 });
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [editing, setEditing] = useState<string | null>(null);
  const [pickerAt, setPickerAt] = useState<HTMLElement | null>(null);
  const [connectLine, setConnectLine] = useState<{ x1: number; y1: number; x2: number; y2: number } | null>(null);
  const board = useRef<HTMLDivElement>(null);
  const markerId = `arrow-${useId().replace(/[^a-zA-Z0-9]/g, '')}`;
  const drag = useRef<Drag | null>(null);
  const dataRef = useRef(data);
  dataRef.current = data;
  const titles = usePageTitles(data.cards.filter((c) => c.kind === 'page').map((c) => c.pageId!));

  // Follow outside changes (undo, sync, another view) unless a drag is in progress.
  useEffect(() => {
    if (!drag.current) setData(stored);
  }, [stored]);

  const commit = (next: CanvasData) => {
    setData(next);
    updateAttributes({ data: next });
  };

  const toBoard = (clientX: number, clientY: number) => {
    const r = board.current!.getBoundingClientRect();
    return { x: (clientX - r.left - view.x) / view.zoom, y: (clientY - r.top - view.y) / view.zoom };
  };

  const center = () => {
    const r = board.current?.getBoundingClientRect();
    return r ? toBoard(r.left + r.width / 2, r.top + r.height / 2) : { x: 0, y: 0 };
  };

  const addNote = (at = center()) => {
    const { data: next, card } = addCard(data, { kind: 'text', x: Math.round(at.x - 110), y: Math.round(at.y - 55), text: '' });
    commit(next);
    setSel(new Set([card.id]));
    setEditing(card.id);
  };

  const addPage = (p: PageMeta) => {
    const at = center();
    const { data: next, card } = addCard(data, { kind: 'page', pageId: p.id, label: p.title, x: Math.round(at.x - 110), y: Math.round(at.y - 40), h: 80 });
    commit(next);
    setSel(new Set([card.id]));
    setPickerAt(null);
  };

  const fit = () => {
    const r = board.current?.getBoundingClientRect();
    if (r) setView(fitView(data.cards, r.width, r.height));
  };

  useEffect(() => {
    // Show existing boards whole when they first appear.
    if (data.cards.length) requestAnimationFrame(fit);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const zoomBy = (factor: number, clientX?: number, clientY?: number) => {
    const r = board.current!.getBoundingClientRect();
    const px = (clientX ?? r.left + r.width / 2) - r.left;
    const py = (clientY ?? r.top + r.height / 2) - r.top;
    setView((v) => {
      const zoom = Math.min(2.5, Math.max(0.2, v.zoom * factor));
      return { zoom, x: px - ((px - v.x) / v.zoom) * zoom, y: py - ((py - v.y) / v.zoom) * zoom };
    });
  };

  useEffect(() => {
    const el = board.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      zoomBy(e.deltaY < 0 ? 1.1 : 1 / 1.1, e.clientX, e.clientY);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  });

  const onPointerMove = (e: ReactPointerEvent) => {
    const d = drag.current;
    if (!d) return;
    if (d.kind === 'pan') setView((v) => ({ ...v, x: d.ox + e.clientX - d.sx, y: d.oy + e.clientY - d.sy }));
    else if (d.kind === 'move') {
      const dx = (e.clientX - d.sx) / view.zoom;
      const dy = (e.clientY - d.sy) / view.zoom;
      if (Math.abs(dx) + Math.abs(dy) > 2) d.moved = true;
      setData((cur) => ({ ...cur, cards: cur.cards.map((c) => (d.start.has(c.id) ? { ...c, x: Math.round(d.start.get(c.id)!.x + dx), y: Math.round(d.start.get(c.id)!.y + dy) } : c)) }));
    } else if (d.kind === 'resize') {
      setData((cur) => updateCard(cur, d.id, { w: d.w + (e.clientX - d.sx) / view.zoom, h: d.h + (e.clientY - d.sy) / view.zoom }));
    } else if (d.kind === 'connect') {
      const p = toBoard(e.clientX, e.clientY);
      setConnectLine({ x1: d.x, y1: d.y, x2: p.x, y2: p.y });
    } else if (d.kind === 'height') {
      setData((cur) => ({ ...cur, height: Math.min(4000, Math.max(240, Math.round(d.h + e.clientY - d.sy))) }));
    }
  };

  const onPointerUp = (e: ReactPointerEvent) => {
    const d = drag.current;
    drag.current = null;
    if (!d) return;
    if (d.kind === 'connect') {
      setConnectLine(null);
      const p = toBoard(e.clientX, e.clientY);
      const target = cardAt(dataRef.current, p.x, p.y);
      if (target) commit(connect(dataRef.current, d.from, target.id).data);
      return;
    }
    if (d.kind === 'move' && !d.moved) return;
    if (d.kind !== 'pan') commit(dataRef.current);
  };

  const startCardDrag = (e: ReactPointerEvent, card: CanvasCard) => {
    e.stopPropagation();
    board.current?.focus({ preventScroll: true });
    const next = e.shiftKey ? new Set(sel).add(card.id) : sel.has(card.id) ? sel : new Set([card.id]);
    setSel(next);
    if (!editable || editing === card.id) return;
    (e.target as Element).setPointerCapture?.(e.pointerId);
    drag.current = { kind: 'move', sx: e.clientX, sy: e.clientY, moved: false, start: new Map(data.cards.filter((c) => next.has(c.id)).map((c) => [c.id, { x: c.x, y: c.y }])) };
  };

  const deleteSelected = () => {
    if (!sel.size) return;
    commit(removeItems(data, sel));
    setSel(new Set());
    setEditing(null);
  };

  const selectedCards = data.cards.filter((c) => sel.has(c.id));
  const byId = new Map(data.cards.map((c) => [c.id, c]));
  const title = (c: CanvasCard) => {
    const p = titles.get(c.pageId!);
    return p ? (p.icon ? p.icon + ' ' : '') + (p.title || t('common.untitled')) : c.label || t('embed.missing');
  };

  return (
    <NodeViewWrapper data-type="canvas" className="my-3">
      <div contentEditable={false} className={cx('overflow-hidden rounded-lg border border-line bg-inset', nodeSelected && 'ring-2 ring-accent')}>
        <div className="flex flex-wrap items-center gap-1 border-b border-line bg-elevated px-2 py-1 text-xs text-muted" role="toolbar" aria-label={t('canvas.toolbar')}>
          {editable ? (
            <>
              <IconButton size="sm" label={t('canvas.addNote')} onClick={() => addNote()}>
                <StickyNote className="size-4" />
              </IconButton>
              <IconButton size="sm" label={t('canvas.addPage')} onClick={(e) => setPickerAt(e.currentTarget)}>
                <FilePlus2 className="size-4" />
              </IconButton>
              <span className="mx-1 h-4 w-px bg-line" />
              {CARD_COLORS.map((c) => (
                <button
                  key={c}
                  aria-label={t('canvas.color', { color: t(`canvas.color.${c}` as never) })}
                  disabled={!selectedCards.length}
                  className="size-4 rounded-full border border-line disabled:opacity-30"
                  style={{ background: SWATCH[c] }}
                  onClick={() => commit(selectedCards.reduce((d, card) => updateCard(d, card.id, { color: c === 'none' ? undefined : c }), data))}
                />
              ))}
              <IconButton size="sm" label={t('canvas.deleteSelected')} disabled={!sel.size} onClick={deleteSelected}>
                <Trash2 className="size-4" />
              </IconButton>
              <span className="mx-1 h-4 w-px bg-line" />
            </>
          ) : null}
          <IconButton size="sm" label={t('canvas.zoomOut')} onClick={() => zoomBy(1 / 1.2)}>
            <Minus className="size-4" />
          </IconButton>
          <span className="w-10 text-center tabular-nums">{Math.round(view.zoom * 100)}%</span>
          <IconButton size="sm" label={t('canvas.zoomIn')} onClick={() => zoomBy(1.2)}>
            <Plus className="size-4" />
          </IconButton>
          <IconButton size="sm" label={t('canvas.fit')} onClick={fit}>
            <Maximize2 className="size-4" />
          </IconButton>
          <span className="flex-1" />
          <IconButton
            size="sm"
            label={t('canvas.export')}
            onClick={() =>
              void saveFile('board.canvas', toJsonCanvas(data, (c) => `[${title(c)}](${PAGE_LINK_PREFIX}${c.pageId})`), [{ name: 'JSON Canvas', extensions: ['canvas'] }]).catch(reportError)
            }
          >
            <Download className="size-4" />
          </IconButton>
          {editable ? (
            <IconButton
              size="sm"
              label={t('canvas.import')}
              onClick={async () => {
                try {
                  const [file] = await pickFiles('.canvas,application/json', false);
                  if (!file) return;
                  const imported = fromJsonCanvas(new TextDecoder().decode(file.bytes));
                  commit({ ...imported, height: data.height });
                  requestAnimationFrame(() => {
                    const r = board.current?.getBoundingClientRect();
                    if (r) setView(fitView(imported.cards, r.width, r.height));
                  });
                } catch (e) {
                  reportError(e);
                }
              }}
            >
              <Upload className="size-4" />
            </IconButton>
          ) : null}
        </div>
        <Popover anchor={pickerAt} open={!!pickerAt} onClose={() => setPickerAt(null)}>
          <PagePicker onPick={addPage} />
        </Popover>
        <div
          ref={board}
          tabIndex={0}
          role="application"
          aria-label={t('canvas.board')}
          className="relative touch-none select-none outline-none"
          style={{
            height: data.height,
            backgroundImage: 'radial-gradient(var(--color-line) 1px, transparent 1px)',
            backgroundSize: `${20 * view.zoom}px ${20 * view.zoom}px`,
            backgroundPosition: `${view.x}px ${view.y}px`,
            cursor: drag.current?.kind === 'pan' ? 'grabbing' : 'grab',
          }}
          onPointerDown={(e) => {
            if (e.button !== 0) return;
            board.current?.focus({ preventScroll: true });
            setSel(new Set());
            setEditing(null);
            (e.target as Element).setPointerCapture?.(e.pointerId);
            drag.current = { kind: 'pan', sx: e.clientX, sy: e.clientY, ox: view.x, oy: view.y };
          }}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onDoubleClick={(e) => {
            if (!editable || e.target !== e.currentTarget) return;
            addNote(toBoard(e.clientX, e.clientY));
          }}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (editing) return;
            if ((e.key === 'Delete' || e.key === 'Backspace') && editable) {
              e.preventDefault();
              deleteSelected();
            } else if (e.key === 'Escape') setSel(new Set());
          }}
        >
          <div className="absolute left-0 top-0 origin-top-left" style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.zoom})` }}>
            <svg className="pointer-events-none absolute left-0 top-0 overflow-visible" width={1} height={1}>
              <defs>
                <marker id={markerId} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                  <path d="M0,0 L10,5 L0,10 z" fill="var(--color-muted)" />
                </marker>
              </defs>
              {data.edges.map((edge) => {
                const a = byId.get(edge.from);
                const b = byId.get(edge.to);
                if (!a || !b) return null;
                const { x1, y1, x2, y2 } = edgeEnds(a, b);
                const on = sel.has(edge.id);
                return (
                  <g key={edge.id} data-edge={`${edge.from}>${edge.to}`}>
                    <line
                      x1={x1}
                      y1={y1}
                      x2={x2}
                      y2={y2}
                      stroke="transparent"
                      strokeWidth={12}
                      className="pointer-events-auto cursor-pointer"
                      onPointerDown={(e) => {
                        e.stopPropagation();
                        board.current?.focus({ preventScroll: true });
                        setSel(new Set([edge.id]));
                      }}
                    />
                    <line x1={x1} y1={y1} x2={x2} y2={y2} stroke={on ? 'var(--color-accent)' : 'var(--color-muted)'} strokeWidth={on ? 2.5 : 1.5} markerEnd={`url(#${markerId})`} />
                    {edge.label ? (
                      <text x={(x1 + x2) / 2} y={(y1 + y2) / 2 - 4} fontSize={11} textAnchor="middle" fill="var(--color-muted)">
                        {edge.label}
                      </text>
                    ) : null}
                  </g>
                );
              })}
              {connectLine ? <line {...connectLine} stroke="var(--color-accent)" strokeWidth={2} strokeDasharray="5 4" /> : null}
            </svg>
            {data.cards.map((card) => {
              const on = sel.has(card.id);
              return (
                <div
                  key={card.id}
                  data-card={card.kind === 'page' ? title(card) : card.text?.split('\n')[0] || '…'}
                  className={cx('absolute flex flex-col rounded-lg border text-[13px] shadow-sm', on ? 'border-accent ring-2 ring-accent/40' : 'border-line')}
                  style={{ left: card.x, top: card.y, width: card.w, height: card.h, background: CARD_BG[card.color ?? 'none'], cursor: editable ? 'move' : 'default' }}
                  onPointerDown={(e) => startCardDrag(e, card)}
                  onDoubleClick={(e) => {
                    e.stopPropagation();
                    if (card.kind === 'text' && editable) setEditing(card.id);
                    if (card.kind === 'page') useApp.getState().navigate({ name: 'page', id: card.pageId! });
                  }}
                >
                  {card.kind === 'page' ? (
                    <div className="flex min-h-0 flex-1 items-start gap-2 p-3">
                      <span className="min-w-0 flex-1 font-medium">{title(card)}</span>
                      <button
                        aria-label={t('embed.open')}
                        className="rounded p-0.5 text-muted hover:bg-hover"
                        onPointerDown={(e) => e.stopPropagation()}
                        onClick={() => useApp.getState().navigate({ name: 'page', id: card.pageId! })}
                      >
                        <ExternalLink className="size-3.5" />
                      </button>
                    </div>
                  ) : editing === card.id ? (
                    <textarea
                      autoFocus
                      aria-label={t('canvas.cardText')}
                      className="min-h-0 flex-1 resize-none bg-transparent p-3 outline-none"
                      defaultValue={card.text}
                      onPointerDown={(e) => e.stopPropagation()}
                      onKeyDown={(e) => {
                        e.stopPropagation();
                        if (e.key === 'Escape') (e.target as HTMLTextAreaElement).blur();
                      }}
                      onBlur={(e) => {
                        setEditing(null);
                        if (e.target.value !== card.text) commit(updateCard(dataRef.current, card.id, { text: e.target.value }));
                      }}
                    />
                  ) : (
                    <div className="min-h-0 flex-1 overflow-hidden whitespace-pre-wrap break-words p-3">{card.text || <span className="text-faint">{t('canvas.emptyCard')}</span>}</div>
                  )}
                  {editable ? (
                    <>
                      <span
                        role="button"
                        aria-label={t('canvas.connect')}
                        title={t('canvas.connect')}
                        className="absolute -right-2 top-1/2 size-3.5 -translate-y-1/2 cursor-crosshair rounded-full border-2 border-elevated bg-accent opacity-0 hover:opacity-100 [div:hover>&]:opacity-80"
                        onPointerDown={(e) => {
                          e.stopPropagation();
                          (e.target as Element).setPointerCapture?.(e.pointerId);
                          drag.current = { kind: 'connect', from: card.id, x: card.x + card.w, y: card.y + card.h / 2 };
                        }}
                      />
                      <span
                        aria-hidden
                        className="absolute bottom-0 right-0 size-3 cursor-nwse-resize"
                        onPointerDown={(e) => {
                          e.stopPropagation();
                          (e.target as Element).setPointerCapture?.(e.pointerId);
                          drag.current = { kind: 'resize', id: card.id, sx: e.clientX, sy: e.clientY, w: card.w, h: card.h };
                        }}
                      />
                    </>
                  ) : null}
                </div>
              );
            })}
          </div>
          {!data.cards.length ? <p className="pointer-events-none absolute inset-0 flex items-center justify-center text-sm text-faint">{editable ? t('canvas.emptyHint') : t('canvas.empty')}</p> : null}
        </div>
        {editable ? (
          <div
            aria-hidden
            className="h-2 cursor-ns-resize border-t border-line bg-elevated hover:bg-hover"
            onPointerDown={(e) => {
              (e.target as Element).setPointerCapture?.(e.pointerId);
              drag.current = { kind: 'height', sy: e.clientY, h: data.height };
            }}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
          />
        ) : null}
      </div>
    </NodeViewWrapper>
  );
}

export const Canvas = Node.create({
  name: 'canvas',
  group: 'block',
  atom: true,
  draggable: false,
  selectable: true,
  addAttributes() {
    return {
      data: {
        default: emptyCanvas(),
        parseHTML: (el) => {
          try {
            return normalizeCanvas(JSON.parse((el as HTMLElement).getAttribute('data-canvas') ?? '{}'));
          } catch {
            return emptyCanvas();
          }
        },
        renderHTML: (a) => ({ 'data-canvas': JSON.stringify(normalizeCanvas(a.data)) }),
      },
    };
  },
  parseHTML() {
    return [{ tag: 'div[data-type="canvas"]' }];
  },
  renderHTML({ node, HTMLAttributes }) {
    const data = normalizeCanvas(node.attrs.data);
    const lines = canvasText(data).split('\n').filter(Boolean);
    return ['div', { ...HTMLAttributes, 'data-type': 'canvas' }, ['ul', {}, ...lines.map((l) => ['li', {}, l])]];
  },
  renderText({ node }) {
    return canvasText(normalizeCanvas(node.attrs.data));
  },
  addNodeView() {
    return ReactNodeViewRenderer(CanvasView);
  },
  addCommands() {
    return {
      insertCanvas:
        () =>
        ({ commands }) =>
          commands.insertContent({ type: this.name, attrs: { data: emptyCanvas() } }),
    };
  },
});
