import { useEffect, useRef, useState } from 'react';
import { History, Search as SearchIcon } from 'lucide-react';
import { repos, useApp, wsId } from '../../app/state';
import { useT, type MessageKey } from '../../i18n';
import { cx, EmptyState, Spinner, Tabs } from '../../components/ui';
import { search, snippetSegments, type SearchHit, type SearchMode } from '../../search/search';
import type { SearchKind } from '../../core/types';
import { kindIcon, openHit } from './openHit';
import { addRecent, loadRecent, saveRecent } from '../../lib/recentSearches';
import { activeProvider } from '../../app/services';

const KINDS: SearchKind[] = ['page', 'row', 'task', 'notebook', 'note', 'source', 'chunk'];
const PRIVATE_TAG_RE = /<\/?private>/gi;
const MAX_EMBED_QUERY_CHARS = 500;

/**
 * Strips `<private>...</private>` spans (nesting-aware; an unclosed span hides
 * the remainder) and caps the query at 500 characters before sending it to an
 * embedding provider. Returns `''` when nothing remains.
 */
export function sanitizeEmbeddingQuery(query: string): string {
  let out = '';
  let depth = 0;
  let last = 0;
  for (const match of query.matchAll(PRIVATE_TAG_RE)) {
    const idx = match.index!;
    if (depth === 0) out += query.slice(last, idx);
    if (match[0].startsWith('</')) {
      if (depth > 0) depth--;
    } else {
      depth++;
    }
    last = idx + match[0].length;
  }
  if (depth === 0) out += query.slice(last);
  const cleaned = out.replace(/\s+/g, ' ').trim();
  return cleaned.slice(0, MAX_EMBED_QUERY_CHARS).trim();
}

export default function SearchPage({ initial }: { initial?: string }) {
  const t = useT();
  const version = useApp((s) => s.version);
  const prefs = useApp((s) => s.prefs);
  const [q, setQ] = useState(initial ?? '');
  const [mode, setMode] = useState<SearchMode>('hybrid');
  const [kinds, setKinds] = useState<SearchKind[]>([]);
  const [hits, setHits] = useState<SearchHit[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const [recent, setRecent] = useState(loadRecent);
  // A search that led somewhere is worth offering again next time.
  const open = (hit: SearchHit) => {
    const next = addRecent(recent, q);
    saveRecent(next);
    setRecent(next);
    void openHit(hit);
  };
  const clearRecent = () => {
    saveRecent([]);
    setRecent([]);
  };
  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    if (!q.trim()) {
      setHits(null);
      return;
    }
    let alive = true;
    setBusy(true);
    const h = setTimeout(async () => {
      try {
        // Query embeddings only use a provider the user already allowed (never prompts while typing).
        const embedQuery =
          mode === 'semantic' || mode === 'hybrid'
            ? async (text: string) => {
                const safeText = sanitizeEmbeddingQuery(text);
                if (!safeText) return null;
                const p = await activeProvider();
                if (!p?.embed || !p.capabilities.embeddings || (p.isCloud && !prefs.cloudConsents.includes(p.id))) return null;
                return { vector: (await p.embed([safeText]))[0], model: p.config.embeddingModel };
              }
            : undefined;
        const r = await search(repos().db, q, { workspaceId: wsId(), mode, kinds, limit: 50, embedQuery });
        if (alive) {
          setHits(r);
          setActive(0);
        }
      } finally {
        if (alive) setBusy(false);
      }
    }, 150);
    return () => {
      alive = false;
      clearTimeout(h);
    };
  }, [q, mode, kinds, version, prefs.cloudConsents]);

  return (
    <div className="mx-auto max-w-[860px] px-4 py-6 sm:px-8 sm:py-10">
      <div className="mb-4 flex items-center gap-3 rounded-xl border border-line-strong bg-elevated px-4 shadow-sm focus-within:border-accent">
        <SearchIcon className="size-5 text-faint" />
        <input
          ref={inputRef}
          type="search"
          enterKeyHint="search"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder={t('search.placeholder')}
          aria-label={t('search.placeholder')}
          className="h-12 flex-1 bg-transparent text-base outline-none"
          onKeyDown={(e) => {
            // On a touch screen the keyboard's Search key hides the keyboard so the results show.
            if (e.key === 'Enter' && window.matchMedia('(pointer: coarse)').matches) {
              e.currentTarget.blur();
              return;
            }
            if (!hits?.length) return;
            if (e.key === 'ArrowDown') {
              e.preventDefault();
              setActive((a) => Math.min(hits.length - 1, a + 1));
            } else if (e.key === 'ArrowUp') {
              e.preventDefault();
              setActive((a) => Math.max(0, a - 1));
            } else if (e.key === 'Enter') open(hits[active]);
          }}
        />
        {busy && <Spinner />}
      </div>
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <Tabs
          value={mode}
          onChange={setMode}
          tabs={(['keyword', 'fulltext', 'semantic', 'hybrid'] as SearchMode[]).map((m) => ({ value: m, label: t(`search.mode.${m}` as MessageKey) }))}
        />
        <div className="flex flex-wrap gap-1">
          {KINDS.map((k) => (
            <button
              key={k}
              aria-pressed={kinds.includes(k)}
              onClick={() => setKinds(kinds.includes(k) ? kinds.filter((x) => x !== k) : [...kinds, k])}
              className={cx('rounded-full border px-2.5 py-0.5 text-xs', kinds.includes(k) ? 'border-accent bg-accent-soft text-accent' : 'border-line text-muted hover:bg-hover')}
            >
              {t(`search.kind.${k}` as MessageKey)}
            </button>
          ))}
        </div>
      </div>
      <p className="mb-5 text-xs text-faint">
        {t('search.hint')} {(mode === 'semantic' || mode === 'hybrid') && t('search.semanticNote')}
      </p>
      {hits === null && recent.length ? (
        <section aria-labelledby="recent-searches">
          <div className="mb-2 flex items-center justify-between">
            <h2 id="recent-searches" className="text-xs font-semibold uppercase tracking-wide text-faint">
              {t('search.recent')}
            </h2>
            <button type="button" onClick={clearRecent} aria-label={t('search.clearRecent')} className="min-h-8 rounded-md px-2 text-xs text-muted hover:bg-hover">
              {t('search.clear')}
            </button>
          </div>
          <div className="flex flex-wrap gap-2">
            {recent.map((r) => (
              <button
                key={r}
                type="button"
                onClick={() => {
                  setQ(r);
                  inputRef.current?.focus();
                }}
                className="flex min-h-9 max-w-full items-center gap-1.5 rounded-full border border-line px-3 text-sm text-muted hover:bg-hover"
              >
                <History className="size-3.5 shrink-0" aria-hidden="true" />
                <span className="truncate">{r}</span>
              </button>
            ))}
          </div>
        </section>
      ) : hits === null ? (
        <EmptyState icon={<SearchIcon className="size-5" />} title={t('nav.search')} body={t('search.hint')} />
      ) : hits.length === 0 ? (
        <p className="py-10 text-center text-sm text-muted">{t('search.noResults', { q })}</p>
      ) : (
        <ul className="space-y-1" role="listbox">
          {hits.map((h, i) => (
            <li key={`${h.kind}-${h.refId}`}>
              <button
                role="option"
                aria-selected={i === active}
                onMouseEnter={() => setActive(i)}
                onClick={() => open(h)}
                className={cx('flex w-full gap-3 rounded-lg px-3 py-2.5 text-left', i === active ? 'bg-hover' : '')}
              >
                <span className="mt-0.5 text-muted">{kindIcon(h.kind)}</span>
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-2">
                    <span className="truncate text-sm font-medium">{h.title || t('common.untitled')}</span>
                    <span className="text-[11px] text-faint">
                      {t(`search.kind.${h.kind}` as MessageKey)}
                      {h.pageNumber ? ` · ${t('search.pageNumber', { n: h.pageNumber })}` : ''}
                    </span>
                  </span>
                  <span className="line-clamp-2 text-[13px] text-muted">
                    {snippetSegments(h.snippet).map((s, j) =>
                      s.match ? (
                        <mark key={j} className="rounded bg-amber-300/50 px-0.5 text-fg dark:bg-amber-500/30">
                          {s.text}
                        </mark>
                      ) : (
                        <span key={j}>{s.text}</span>
                      ),
                    )}
                  </span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
