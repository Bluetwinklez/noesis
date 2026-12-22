import { useEffect, useState, type ReactNode } from 'react';
import { CheckCircle2, Clock, Copy, Layers, RefreshCw, Tag as TagIcon, Unlink, Wrench } from 'lucide-react';
import { repos, useApp, wsId } from '../../app/state';
import { useT, type MessageKey } from '../../i18n';
import { Badge, Button, EmptyState, ErrorBox, Input, PageHeader, Select, Spinner, useAsync, cx } from '../../components/ui';
import { flushAllWrites } from '../../app/pendingWrites';
import { relativeTime } from '../../lib/util';
import {
  addTagToPages,
  buildMaintenanceReport,
  DEFAULT_STALE_DAYS,
  MAX_TAGGED_PAGES,
  STALE_DAY_CHOICES,
  type MaintenanceNote,
} from '../../core/note-maintenance';
import type { PageMeta } from '../../core/types';
import { MergePageDialog } from '../pages/MergePageDialog';
import { mergePageInto } from '../actions';

const PAGE_SIZE = 10;

/** One section: heading with a count, a short explanation, the rows of the current page and a pager. */
function Section<T>({
  id,
  icon,
  title,
  hint,
  items,
  okText,
  header,
  renderRow,
  footer,
}: {
  id: string;
  icon: ReactNode;
  title: string;
  hint: string;
  items: readonly T[];
  okText: string;
  header?: ReactNode;
  renderRow: (item: T) => ReactNode;
  footer?: ReactNode;
}) {
  const t = useT();
  const [offset, setOffset] = useState(0);
  // Stay on a page that exists when the list gets shorter (after a refresh or an action).
  const lastOffset = Math.max(0, Math.floor((items.length - 1) / PAGE_SIZE) * PAGE_SIZE);
  const start = Math.min(offset, lastOffset);
  const visible = items.slice(start, start + PAGE_SIZE);
  return (
    <section aria-labelledby={`maint-${id}`} className="mb-6 rounded-xl border border-line bg-elevated">
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-line px-4 py-3">
        <div className="min-w-0 flex-1">
          <h2 id={`maint-${id}`} className="flex items-center gap-2 text-sm font-semibold">
            <span className="text-muted">{icon}</span>
            {title}
            <Badge color={items.length ? 'amber' : 'green'} className="tabular-nums">
              <span data-testid={`maint-count-${id}`}>{items.length}</span>
            </Badge>
          </h2>
          <p className="mt-1 text-xs text-muted">{hint}</p>
        </div>
        {header}
      </div>
      {items.length === 0 ? (
        <p className="flex items-center gap-2 px-4 py-3 text-sm text-muted">
          <CheckCircle2 className="size-4 text-success" />
          {okText}
        </p>
      ) : (
        <>
          <ul aria-label={title}>
            {visible.map((item, i) => (
              <li key={i} className={cx('px-4 py-2', i > 0 && 'border-t border-line')}>
                {renderRow(item)}
              </li>
            ))}
          </ul>
          {items.length > PAGE_SIZE && (
            <nav aria-label={title} className="flex items-center justify-between gap-2 border-t border-line px-4 py-2">
              <span className="text-xs text-muted">
                {t('maint.range', { from: start + 1, to: Math.min(items.length, start + PAGE_SIZE), total: items.length })}
              </span>
              <span className="flex gap-2">
                <Button size="sm" variant="ghost" disabled={start === 0} onClick={() => setOffset(Math.max(0, start - PAGE_SIZE))}>
                  {t('maint.previous')}
                </Button>
                <Button size="sm" variant="ghost" disabled={start + PAGE_SIZE >= items.length} onClick={() => setOffset(start + PAGE_SIZE)}>
                  {t('common.next')}
                </Button>
              </span>
            </nav>
          )}
        </>
      )}
      {footer}
    </section>
  );
}

function OpenLink({ id, title }: { id: string; title: string }) {
  const t = useT();
  const navigate = useApp((s) => s.navigate);
  return (
    <button type="button" onClick={() => navigate({ name: 'page', id })} className="min-w-0 truncate text-left text-sm font-medium hover:underline">
      {title || t('common.untitled')}
    </button>
  );
}

export default function NoteMaintenancePage() {
  const t = useT();
  const lang = useApp((s) => s.lang);
  const workspaceId = useApp((s) => s.workspaceId);
  const [staleDays, setStaleDays] = useState<number>(DEFAULT_STALE_DAYS);
  const { data, error, loading, reload } = useAsync(
    async () => {
      const ws = wsId();
      const [report, tree, tags] = await Promise.all([
        buildMaintenanceReport(repos(), ws, { staleDays }),
        repos().pages.listTree(ws),
        repos().pages.listTags(ws),
      ]);
      return { report, tree, tags };
    },
    [workspaceId, staleDays],
  );
  const report = data?.report;

  // Untagged pages: selection and the tag to add.
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [tag, setTag] = useState('');
  const [tagging, setTagging] = useState(false);
  const [undoable, setUndoable] = useState<{ batchId: string; tag: string; pages: number } | null>(null);
  const [undoing, setUndoing] = useState(false);
  const [mergeSource, setMergeSource] = useState<PageMeta | null>(null);

  // Forget the selection of pages that are no longer in the list (refresh, other workspace).
  useEffect(() => {
    if (!report) return;
    const present = new Set(report.untagged.map((n) => n.id));
    setSelected((prev) => (prev.size && [...prev].some((id) => !present.has(id)) ? new Set([...prev].filter((id) => present.has(id))) : prev));
  }, [report]);
  useEffect(() => {
    setSelected(new Set());
    setUndoable(null);
    setMergeSource(null);
  }, [workspaceId]);

  const toggle = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else if (next.size < MAX_TAGGED_PAGES) next.add(id);
      return next;
    });

  const undo = async (batchId: string) => {
    if (undoing) return;
    const st = useApp.getState();
    setUndoing(true);
    try {
      await flushAllWrites();
      const result = await repos().pageBatches.undo(wsId(), batchId);
      st.toast(t('mcp.batch.undoResult', { n: result.restored_pages, skipped: result.skipped.length }), 'info');
      setUndoable((u) => (u?.batchId === batchId ? null : u));
      st.bump();
      reload();
    } catch (e) {
      console.warn('maintenance undo', e);
      st.toast(t('mcp.batch.undoFailed'), 'error');
    } finally {
      setUndoing(false);
    }
  };

  const addTag = async () => {
    const name = tag.trim();
    if (!name || !selected.size || tagging) return;
    const st = useApp.getState();
    setTagging(true);
    try {
      await flushAllWrites();
      const result = await addTagToPages(repos(), wsId(), [...selected], name);
      if (!result.batchId) {
        st.toast(t('maint.tagNothing', { tag: name }), 'info');
      } else {
        const batchId = result.batchId;
        setUndoable({ batchId, tag: name, pages: result.changedPages });
        st.toast(t('maint.tagged', { tag: name, n: result.changedPages }), 'success', { label: t('maint.undo'), run: () => void undo(batchId) });
        st.bump();
      }
      setSelected(new Set());
      setTag('');
      reload();
    } catch (e) {
      console.warn('maintenance tag', e);
      st.toast(t('maint.tagFailed'), 'error');
    } finally {
      setTagging(false);
    }
  };

  const total = report?.counts.total ?? 0;
  const excluded = report?.excluded;

  const noteMeta = (n: MaintenanceNote, key: 'maint.edited' | 'maint.created') => (
    <span className="shrink-0 text-xs text-faint">{t(key, { time: relativeTime(key === 'maint.edited' ? n.updatedAt : n.createdAt, lang) })}</span>
  );

  return (
    <div className="mx-auto max-w-[820px] px-4 py-6 sm:px-8 sm:py-10">
      <PageHeader
        icon={<Wrench className="size-5" />}
        title={t('maint.title')}
        subtitle={t('maint.subtitle')}
        actions={
          <>
            {report && <span className="text-xs text-faint">{t('maint.checked', { time: relativeTime(report.generatedAt, lang) })}</span>}
            <Button icon={<RefreshCw className="size-4" />} loading={loading} onClick={reload}>
              {t('maint.refresh')}
            </Button>
          </>
        }
      />

      {undoable && (
        <div role="status" className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line bg-elevated px-4 py-2 text-sm">
          <span>{t('maint.tagged', { tag: undoable.tag, n: undoable.pages })}</span>
          <span className="flex gap-2">
            <Button size="sm" loading={undoing} onClick={() => void undo(undoable.batchId)}>
              {t('maint.undo')}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setUndoable(null)}>
              {t('common.close')}
            </Button>
          </span>
        </div>
      )}

      {error ? (
        <ErrorBox message={t('maint.error')} onRetry={reload} />
      ) : !report ? (
        <div role="status" className="flex flex-col items-center gap-3 py-16 text-sm text-muted">
          <Spinner />
          {t('maint.loading')}
        </div>
      ) : (
        <div className={cx(loading && 'opacity-60 transition-opacity')} aria-busy={loading}>
          {total === 0 && (
            <EmptyState icon={<CheckCircle2 className="size-5" />} title={t('maint.allGood')} body={t('maint.allGoodBody')} />
          )}
          {total > 0 && <p className="mb-4 text-sm text-muted">{t('maint.summary', { n: total })}</p>}

          {total > 0 && (
            <>
              <Section
                id="brokenLinks"
                icon={<Unlink className="size-4" />}
                title={t('maint.brokenLinks')}
                hint={t('maint.brokenLinks.hint')}
                okText={t('maint.ok.brokenLinks')}
                items={report.brokenLinks}
                renderRow={(b) => (
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex min-w-0 flex-1 items-center gap-1.5">
                      <OpenLink id={b.source_id} title={b.source_title} />
                      <span className="text-faint">→</span>
                      <span className="truncate text-sm text-muted">{b.target_title !== null ? b.target_title || t('common.untitled') : b.target_id}</span>
                    </div>
                    <Badge color={b.reason === 'trashed' ? 'amber' : 'red'}>
                      {b.reason === 'trashed' ? t('linkHealth.reason.trashed') : t('linkHealth.reason.missing')}
                    </Badge>
                  </div>
                )}
              />

              <Section
                id="orphans"
                icon={<Layers className="size-4" />}
                title={t('maint.orphans')}
                hint={t('maint.orphans.hint')}
                okText={t('maint.ok.orphans')}
                items={report.orphans}
                renderRow={(o) => (
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex min-w-0 flex-1 items-center gap-1.5">
                      <OpenLink id={o.id} title={o.title} />
                      {o.parentTitle !== null && <span className="truncate text-xs text-faint">· {t('linkHealth.parent')}: {o.parentTitle || t('common.untitled')}</span>}
                    </div>
                    <Badge color={o.reason === 'unlinked' ? 'gray' : o.reason === 'trashed' ? 'amber' : 'red'}>
                      {t(`maint.reason.${o.reason}` as MessageKey)}
                    </Badge>
                  </div>
                )}
              />

              <Section
                id="duplicates"
                icon={<Copy className="size-4" />}
                title={t('maint.duplicates')}
                hint={t('maint.duplicates.hint')}
                okText={t('maint.ok.duplicates')}
                items={report.duplicates}
                renderRow={(g) => (
                  <div>
                    <div className="mb-1 flex items-center gap-2 text-xs text-muted">
                      <Badge color={g.sameTitle ? 'blue' : 'violet'}>{g.sameTitle ? t('maint.dupSame') : t('maint.dupDifferent')}</Badge>
                      {t('maint.dupCharacters', { n: g.characters })}
                    </div>
                    <ul className="space-y-1">
                      {g.pages.map((p) => (
                        <li key={p.id} className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex min-w-0 flex-1 items-center gap-1.5">
                            <OpenLink id={p.id} title={p.title} />
                            {p.parentPath.length > 0 && <span className="truncate text-xs text-faint">· {p.parentPath.join(' / ')}</span>}
                            <span className="shrink-0 text-xs text-faint">· {t('maint.created', { time: relativeTime(p.createdAt, lang) })}</span>
                          </div>
                          <Button
                            size="sm"
                            variant="ghost"
                            aria-label={`${t('page.mergeInto')} ${p.title || t('common.untitled')}`}
                            onClick={() => setMergeSource(data!.tree.find((x) => x.id === p.id) ?? null)}
                          >
                            {t('page.mergeInto')}
                          </Button>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              />

              <Section
                id="untagged"
                icon={<TagIcon className="size-4" />}
                title={t('maint.untagged')}
                hint={t('maint.untagged.hint')}
                okText={t('maint.ok.untagged')}
                items={report.untagged}
                header={
                  report.untagged.length > 0 && (
                    <form
                      className="flex flex-wrap items-center gap-2"
                      onSubmit={(e) => {
                        e.preventDefault();
                        void addTag();
                      }}
                    >
                      <span className="text-xs text-muted">{selected.size > 0 ? t('maint.selected', { n: selected.size }) : t('maint.limitHint', { n: MAX_TAGGED_PAGES })}</span>
                      {selected.size > 0 ? (
                        <Button type="button" size="sm" variant="ghost" onClick={() => setSelected(new Set())}>
                          {t('maint.clearSelection')}
                        </Button>
                      ) : (
                        <Button type="button" size="sm" variant="ghost" onClick={() => setSelected(new Set(report.untagged.slice(0, MAX_TAGGED_PAGES).map((n) => n.id)))}>
                          {t('maint.selectFirst', { n: Math.min(MAX_TAGGED_PAGES, report.untagged.length) })}
                        </Button>
                      )}
                      <Input
                        list="maint-tags"
                        aria-label={t('maint.tagName')}
                        placeholder={t('maint.tagPlaceholder')}
                        value={tag}
                        maxLength={60}
                        onChange={(e) => setTag(e.target.value)}
                        className="h-7 w-36 text-[13px]"
                      />
                      <datalist id="maint-tags">
                        {data!.tags.map((x) => (
                          <option key={x.id} value={x.name} />
                        ))}
                      </datalist>
                      <Button type="submit" size="sm" variant="primary" loading={tagging} disabled={!selected.size || !tag.trim()}>
                        {t('maint.addTag')}
                      </Button>
                    </form>
                  )
                }
                renderRow={(n) => (
                  <div className="flex items-center gap-3">
                    <input
                      type="checkbox"
                      aria-label={t('maint.selectPage', { title: n.title })}
                      checked={selected.has(n.id)}
                      onChange={() => toggle(n.id)}
                      className="size-4 shrink-0 accent-[var(--accent,#6366f1)]"
                    />
                    <span className="flex min-w-0 flex-1 items-center gap-2">
                      <OpenLink id={n.id} title={n.title} />
                    </span>
                    {noteMeta(n, 'maint.edited')}
                  </div>
                )}
              />

              <Section
                id="stale"
                icon={<Clock className="size-4" />}
                title={t('maint.stale')}
                hint={t('maint.stale.hint')}
                okText={t('maint.ok.stale')}
                items={report.stale}
                header={
                  <label className="flex items-center gap-2 text-xs text-muted">
                    {t('maint.staleAfter')}
                    <Select
                      ariaLabel={t('maint.staleAfter')}
                      value={String(staleDays)}
                      onChange={(v) => setStaleDays(Number(v))}
                      options={STALE_DAY_CHOICES.map((n) => ({ value: String(n), label: t('maint.days', { n }) }))}
                      className="h-7 text-[13px]"
                    />
                  </label>
                }
                renderRow={(n) => (
                  <div className="flex items-center justify-between gap-3">
                    <OpenLink id={n.id} title={n.title} />
                    {noteMeta(n, 'maint.edited')}
                  </div>
                )}
              />
            </>
          )}

          {excluded && (
            <p className="text-xs text-faint">
              {t('maint.excluded', {
                templates: excluded.templates,
                daily: excluded.dailyNotes,
                archived: excluded.archived,
                databases: excluded.databases,
                clips: excluded.webClips,
                containers: excluded.containers,
              })}
            </p>
          )}
        </div>
      )}

      <MergePageDialog
        source={mergeSource}
        pages={data?.tree ?? []}
        onClose={() => setMergeSource(null)}
        onSelectTarget={(source, target) => {
          setMergeSource(null);
          void mergePageInto(source, target, { stay: true }).then((merged) => merged && reload());
        }}
      />
    </div>
  );
}
