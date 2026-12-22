import { flushSync } from 'react-dom';
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Editor as TEditor } from '@tiptap/react';
import {
  Archive,
  Copy,
  Download,
  FileText,
  History,
  Image as ImageIcon,
  Layers,
  Link2,
  MoreHorizontal,
  Pin,
  Plus,
  Globe,
  Smile,
  Sparkles,
  Star,
  Lock,
  Unlock,
  Tags as AliasIcon,
  Tag as TagIcon,
  Trash2,
  Upload,
  X,
  FolderInput,
  LayoutTemplate,
  RotateCcw,
  Printer,
  Presentation as PresentIcon,
} from 'lucide-react';
import { repos, useApp, wsId } from '../../app/state';
import { t as tr, useT } from '../../i18n';
import { Badge, Button, confirmDialog, cx, EmptyState, IconButton, MenuButton, Modal, Popover, promptDialog, Spinner, useAsync, type MenuItem } from '../../components/ui';
import { NoteEditor, runAiOnSelection } from '../../editor/Editor';
import type { DocNode } from '../../core/doc';
import { publicText, redactPlainText } from '../../core/privacy';
import { debounce, relativeTime } from '../../lib/util';
import { useSaveStatus } from '../../components/shell/TopBar';
import { createPage, toggleFavorite, togglePinned, trashPage } from '../actions';
import { Presentation } from './Presentation';
import { LocalGraph } from '../graph/LocalGraph';
import { aliasesFromText, parseAliases } from '../../core/aliases';
import { combineWebOrigins } from '../../core/web-origin';
import { flushPageWrites } from '../../app/pendingWrites';
import { blockHighlightKey } from '../../editor/block-id';
import { CommentList } from '../../editor/comments';
import { htmlToMarkdown, markdownToHtml, printHtml, standaloneHtml } from '../../editor/markdown';
import { FootnoteList, withFootnotes } from '../../editor/footnote';
import { openExternal, pickFiles, saveFile } from '../../lib/platform';
import { exportDocx, exportPdf } from './exportDocx';
import { providerWithConsent, reportError } from '../../app/services';
import { generateFlashcards, suggestNewTags, suggestTitle } from '../../ai/assistant';
import type { SourceCoverage } from '../../ai/studio-context';
import { StudioDraftDialog, type StudioDraft } from '../notebooks/NotebookView';
import { buildPageFlashcardsSource } from './page-flashcards';
import { registerFlusher } from '../../app/pendingWrites';
import type { Page, PageMeta } from '../../core/types';
import type { TagSuggestion } from '../../core/tag-suggestions';
import { eligibleLinkText, findMentionRanges, linkedPageIds, type LinkSuggestion } from '../../core/link-suggestions';
import { localHashEmbed, cosine } from '../../search/vectors';
import { openAiPreview } from '../ai/AiPreview';
import { HeadingList } from '../../editor/table-of-contents';

const DatabaseView = lazy(() => import('../databases/DatabaseView'));

const EMOJIS = '📄 📝 📓 📚 🧠 💡 🎯 🚀 ✅ 📌 🗂️ 🧪 🔬 📊 📈 🗓️ 🧭 🌱 🔥 ⭐ 💼 🏠 ✈️ 🎓 🧩 🛠️ 🎨 🎵 ❤️ 🌍 🇹🇷 ☕'.split(' ');
const COVERS = [
  'linear-gradient(135deg,#a5b4fc,#f0abfc)',
  'linear-gradient(135deg,#fde68a,#fca5a5)',
  'linear-gradient(135deg,#99f6e4,#93c5fd)',
  'linear-gradient(135deg,#d9f99d,#6ee7b7)',
  'linear-gradient(135deg,#1e293b,#6366f1)',
  'linear-gradient(135deg,#fbcfe8,#c4b5fd,#93c5fd)',
];

/** Running body saves by page. They run one at a time, and a page opened again waits for them before it loads. */
const bodySaves = new Map<string, Promise<void>>();

export function PageView({ id }: { id: string }) {
  const t = useT();
  const version = useApp((s) => s.version);
  const reloadNonce = useApp((s) => s.pageReloads[id] ?? 0);
  const bump = useApp((s) => s.bump);
  const prefs = useApp((s) => s.prefs);
  const [page, setPage] = useState<Page | null | undefined>(undefined);
  const targetBlock = useApp((s) => (s.route.name === 'page' && s.route.id === id ? s.route.blockId : undefined));
  const [title, setTitle] = useState('');
  const [bodyRevision, setBodyRevision] = useState(0);
  const lastDbTitleRef = useRef<string | undefined>(undefined);
  const activeIdRef = useRef(id);
  activeIdRef.current = id;
  const editorRef = useRef<TEditor | null>(null);
  const mountedRef = useRef(true);
  /** A typed title that is not in the database yet. */
  const pendingTitleRef = useRef<string | null>(null);
  /**
   * The body as this editor last loaded or saved it (`base`, undefined until loaded), numbered edits
   * (made, handed to a save, saved), and whether `base` was written here since the last load.
   */
  const body = useMemo(() => ({ base: undefined as string | null | undefined, edits: 0, queued: 0, saved: 0, own: false }), [id]); // eslint-disable-line react-hooks/exhaustive-deps
  const [historyOpen, setHistoryOpen] = useState(false);
  const [wordCount, setWordCount] = useState(0);
  const [tocOpen, setTocOpen] = useState(false);
  const [readyEditor, setReadyEditor] = useState<TEditor | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // A link to a block scrolls to it and highlights it briefly.
  useEffect(() => {
    if (!targetBlock || !readyEditor || readyEditor.isDestroyed) return;
    const el = readyEditor.view.dom.querySelector<HTMLElement>(`[data-block-id="${CSS.escape(targetBlock)}"]`);
    if (!el) return;
    el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    const ed = readyEditor;
    ed.view.dispatch(ed.state.tr.setMeta(blockHighlightKey, targetBlock).setMeta('addToHistory', false));
    const timer = setTimeout(() => !ed.isDestroyed && ed.view.dispatch(ed.state.tr.setMeta(blockHighlightKey, null).setMeta('addToHistory', false)), 2400);
    return () => clearTimeout(timer);
  }, [targetBlock, readyEditor]);

  const saveContent = useMemo(
    () =>
      debounce((doc: DocNode, edit: number) => {
        useSaveStatus.setState({ status: 'saving' });
        const json = JSON.stringify(doc);
        const save = async () => {
          for (let attempt = 0; attempt < 3; attempt++) {
            // A newer save is waiting and contains this text; writing it now would only delay or undo that one.
            if (edit < body.queued) return;
            try {
              const conflict = await repos().pages.saveContent(id, doc, undefined, body.base);
              body.base = json;
              body.saved = edit;
              body.own = true;
              useSaveStatus.setState({ status: 'saved' });
              if (conflict)
                useApp.getState().toast(tr('page.externalConflict', { title: lastDbTitleRef.current?.trim() || tr('common.untitled') }), 'info', {
                  label: tr('page.history'),
                  run: () => (mountedRef.current ? setHistoryOpen(true) : useApp.getState().navigate({ name: 'page', id })),
                });
              return;
            } catch (e) {
              useSaveStatus.setState({ status: 'error' });
              if (attempt < 2) await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
              else {
                reportError(e);
                // The body may be refused for good (locked outside): keep the text where it can be found again.
                await repos().pages.saveSnapshot(id, lastDbTitleRef.current ?? '', json).catch(() => undefined);
              }
            }
          }
        };
        body.queued = edit;
        const running = bodySaves.get(id);
        const mine = (running ? running.then(save) : save()).finally(() => {
          if (bodySaves.get(id) === mine) bodySaves.delete(id);
        });
        bodySaves.set(id, mine);
        return mine;
      }, 500),
    [id, body],
  );

  const saveTitle = useMemo(
    () =>
      debounce(async (value: string) => {
        lastDbTitleRef.current = value;
        await repos().pages.updateMeta(id, { title: value });
        if (pendingTitleRef.current === value) pendingTitleRef.current = null;
        bump();
      }, 400),
    [id, bump],
  );

  const applySuggestedTitle = useCallback(
    async (next: string) => {
      saveTitle.cancel();
      pendingTitleRef.current = null;
      await repos().pages.updateMeta(id, { title: next });
      if (activeIdRef.current === id) {
        lastDbTitleRef.current = next;
        setTitle(next);
      }
      bump();
    },
    [id, bump, saveTitle],
  );

  // Loads the page, and compares it again after every change in the app or in another process: details
  // (favorite, icon, title …) refresh in place, and a body changed elsewhere replaces the editor's. Unsaved
  // text is never replaced: its save sees the other version and keeps it in the version history.
  useEffect(() => {
    let alive = true;
    void (async () => {
      await bodySaves.get(id);
      const { edits, saved } = body;
      const p = await repos().pages.get(id);
      if (!alive) return;
      const first = body.base === undefined;
      const clean = edits === saved && body.edits === edits;
      if (!p) {
        if (clean) setPage(null);
        return;
      }
      if (p.title !== lastDbTitleRef.current && pendingTitleRef.current === null) {
        lastDbTitleRef.current = p.title;
        setTitle(p.title);
      }
      if (!first && (!clean || p.content_json === body.base)) {
        setPage((cur) => (cur ? { ...cur, ...p, content_json: cur.content_json } : p));
        return;
      }
      const replaced = body.own ? body.base : null;
      body.base = p.content_json;
      body.own = false;
      const show = () => {
        setPage(p);
        setWordCount(p.content_text.split(/\s+/).filter(Boolean).length);
        if (!first) setBodyRevision((n) => n + 1);
      };
      if (first) {
        show();
        if (!p.deleted_at) void repos().pages.touchRecent(id);
        return;
      }
      // At once: a key pressed in the old editor after this point would save the old text over the new body.
      flushSync(show);
      // The other writer took no snapshot if there was one in the last minutes, so what was typed here may be nowhere else.
      if (replaced) await repos().pages.saveSnapshot(id, p.title, replaced).catch(reportError);
    })();
    return () => {
      alive = false;
    };
  }, [id, body, reloadNonce, version]);

  // Flush pending edits when leaving the page or the window; quitting, updating and external replacements wait for them.
  useEffect(() => {
    const flush = () => saveContent.flush();
    window.addEventListener('beforeunload', flush);
    const unregister = registerFlusher(() => saveContent.settle(), id);
    return () => {
      window.removeEventListener('beforeunload', flush);
      // Still registered while it runs, so quitting right after leaving a page waits for it.
      void saveContent.settle().finally(unregister);
      useSaveStatus.setState({ status: 'idle' });
    };
  }, [saveContent, id]);

  useEffect(() => {
    const unregister = registerFlusher(() => saveTitle.settle(), id);
    return () => {
      unregister();
      saveTitle.flush();
    };
  }, [saveTitle, id]);

  const onChange = useCallback(
    (doc: DocNode, editor: TEditor) => {
      useSaveStatus.setState({ status: 'saving' });
      saveContent(doc, ++body.edits);
      setWordCount(editor.getText().split(/\s+/).filter(Boolean).length);
    },
    [saveContent, body],
  );

  if (page === undefined)
    return (
      <div className="mx-auto max-w-3xl space-y-3 px-16 pt-20">
        <div className="skeleton h-10 w-2/3" />
        <div className="skeleton h-4 w-full" />
        <div className="skeleton h-4 w-5/6" />
      </div>
    );
  if (page === null) return <EmptyState icon={<FileText className="size-5" />} title={t('page.notFound')} />;

  const width = prefs.fullWidth || page.kind === 'database' ? 'max-w-none px-4 sm:px-12' : 'max-w-[760px] px-6 md:px-0';
  const initial = page.content_json ? (JSON.parse(page.content_json) as DocNode) : null;

  return (
    <div className="pb-24">
      {page.deleted_at && (
        <div className="flex items-center justify-center gap-3 bg-danger/10 py-2 text-sm text-danger">
          {t('page.trashed')}
          <Button
            size="sm"
            onClick={async () => {
              await repos().pages.restore(id);
              bump();
              setPage({ ...page, deleted_at: null });
            }}
          >
            {t('common.restore')}
          </Button>
        </div>
      )}
      <Cover page={page} />
      <div className={cx('mx-auto', width)}>
        <PageHeaderBar page={page} title={title} editorRef={editorRef} wordCount={wordCount} historyOpen={historyOpen} setHistoryOpen={setHistoryOpen} />
        <IconPicker page={page} />
        <textarea
          data-page-title
          aria-label={t('page.title')}
          value={title}
          placeholder={t('page.untitled')}
          rows={1}
          readOnly={!!page.deleted_at || !!page.is_locked}
          onChange={(e) => {
            pendingTitleRef.current = e.target.value;
            setTitle(e.target.value);
            saveTitle(e.target.value);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              editorRef.current?.commands.focus('start');
            }
          }}
          className="mt-1 w-full resize-none overflow-hidden bg-transparent font-display text-[38px] font-bold leading-tight tracking-tight outline-none placeholder:text-faint/70"
          style={{ fieldSizing: 'content' } as React.CSSProperties}
        />
        {page.kind === 'page' && !page.deleted_at && (
          <TitleSuggestion
            pageId={id}
            getInput={() => (editorRef.current ? (editorRef.current.getJSON() as DocNode) : initial ?? '')}
            onUse={applySuggestedTitle}
          />
        )}
        {page.is_template ? <p className="mt-1 text-xs text-muted">{t('page.templateHint')}</p> : null}
        {page.is_locked ? (
          <p className="mt-1 flex items-center gap-1.5 text-xs text-muted" role="status">
            <Lock className="size-3.5" /> {t('page.lockedNotice')}
            <button
              className="ml-1 rounded px-1.5 py-0.5 text-accent hover:bg-hover"
              onClick={async () => {
                await repos().pages.updateMeta(page.id, { is_locked: 0 });
                useApp.getState().bump();
              }}
            >
              {t('page.unlock')}
            </button>
          </p>
        ) : null}
        {page.web_origin !== null ? <WebOriginLabel page={page} origin={page.web_origin} /> : null}
        {parseAliases(page.aliases).length ? (
          <p className="mt-1 text-xs text-muted">
            {t('page.aliasesShown', { names: parseAliases(page.aliases).join(', ') })}
          </p>
        ) : null}
        <TagRow pageId={id} title={title} getDoc={() => (editorRef.current?.getJSON() as DocNode | undefined) ?? initial} />
        {page.kind === 'page' && <div className="mt-2"><Button size="sm" onClick={() => setTocOpen((open) => !open)}>{t('toc.title')}</Button>{tocOpen && readyEditor && <aside className="my-2 rounded-lg border border-line bg-elevated p-3 lg:float-right lg:ml-4 lg:w-52"><HeadingList editor={readyEditor} /></aside>}</div>}
        {page.kind === 'database' ? (
          <Suspense fallback={<Spinner />}>
            <DatabaseView databaseId={id} />
          </Suspense>
        ) : (
          <div className="mt-4">
            <NoteEditor
              key={`${id}:${bodyRevision}`}
              pageId={id}
              initialContent={initial}
              onChange={onChange}
              editable={!page.deleted_at && !page.is_locked}
              onReady={(e) => {
                editorRef.current = e;
                setReadyEditor(e);
                if (!title && !initial) setTimeout(() => document.querySelector<HTMLTextAreaElement>('textarea[data-page-title]')?.focus(), 30);
              }}
            />
            <FootnoteList editor={readyEditor} />
            <CommentList editor={readyEditor} />
          </div>
        )}
        <SubPages pageId={id} />
        <Backlinks pageId={id} />
        <LocalGraph pageId={id} />
        {page.kind === 'page' && !page.deleted_at && (
          <LinkSuggestions key={`${id}:${bodyRevision}`} pageId={id} editor={readyEditor} />
        )}
        <RelatedNotes page={page} />
      </div>
    </div>
  );
}

/** "From the web" with the source link. Only the user can remove the mark; no MCP tool can. */
function WebOriginLabel({ page, origin }: { page: Page; origin: string }) {
  const t = useT();
  const host = /^https?:\/\//i.test(origin) && URL.canParse(origin) ? new URL(origin).host : null;
  return (
    <p className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-muted" role="note" aria-label={t('page.web')}>
      <Globe className="size-3.5" /> {t('page.web')}
      {host ? (
        <a
          href={origin}
          title={origin}
          className="max-w-60 truncate text-accent hover:underline"
          onClick={(e) => {
            e.preventDefault();
            void openExternal(origin);
          }}
        >
          {host}
        </a>
      ) : null}
      {!page.deleted_at ? (
        <button
          className="ml-1 rounded px-1.5 py-0.5 hover:bg-hover"
          onClick={async () => {
            if (!(await confirmDialog(t('page.webRemove'), t('page.webRemoveHint'), { confirmLabel: t('page.webRemoveOk') }))) return;
            await repos().pages.updateMeta(page.id, { web_origin: null });
            useApp.getState().bump();
          }}
        >
          {t('page.webChecked')}
        </button>
      ) : null}
    </p>
  );
}

function Cover({ page }: { page: Page }) {
  const t = useT();
  const bump = useApp((s) => s.bump);
  if (!page.cover) return <div className="h-14" />;
  return (
    <div className="group relative h-44 w-full" style={{ background: page.cover }}>
      <div className="absolute bottom-3 right-6 hidden gap-2 group-hover:flex">
        <Button
          size="sm"
          onClick={async () => {
            const idx = COVERS.indexOf(page.cover!);
            await repos().pages.updateMeta(page.id, { cover: COVERS[(idx + 1) % COVERS.length] });
            bump();
          }}
        >
          {t('page.changeCover')}
        </Button>
        <Button
          size="sm"
          onClick={async () => {
            await repos().pages.updateMeta(page.id, { cover: null });
            bump();
          }}
        >
          {t('page.removeCover')}
        </Button>
      </div>
    </div>
  );
}

function IconPicker({ page }: { page: Page }) {
  const t = useT();
  const bump = useApp((s) => s.bump);
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const setIcon = async (icon: string | null) => {
    await repos().pages.updateMeta(page.id, { icon });
    bump();
    setAnchor(null);
  };
  return (
    <div className={cx('group flex items-end gap-2', page.cover ? '-mt-10' : 'mt-6')}>
      {page.icon ? (
        <button className="rounded-lg text-[56px] leading-none hover:bg-hover" onClick={(e) => setAnchor(e.currentTarget)} aria-label={t('page.changeIcon')}>
          {page.icon}
        </button>
      ) : null}
      <div className="flex gap-1 pb-1 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
        {!page.icon && (
          <Button size="sm" variant="ghost" icon={<Smile className="size-3.5" />} onClick={(e) => setAnchor(e.currentTarget)}>
            {t('page.addIcon')}
          </Button>
        )}
        {!page.cover && (
          <Button
            size="sm"
            variant="ghost"
            icon={<ImageIcon className="size-3.5" />}
            onClick={async () => {
              await repos().pages.updateMeta(page.id, { cover: COVERS[Math.floor(Math.random() * COVERS.length)] });
              bump();
            }}
          >
            {t('page.addCover')}
          </Button>
        )}
      </div>
      <Popover anchor={anchor} open={!!anchor} onClose={() => setAnchor(null)}>
        <div className="grid w-[280px] grid-cols-8 gap-0.5 p-1">
          {EMOJIS.map((e) => (
            <button key={e} className="rounded p-1 text-xl hover:bg-hover" onClick={() => void setIcon(e)}>
              {e}
            </button>
          ))}
        </div>
        {page.icon && (
          <button className="w-full rounded px-2 py-1 text-left text-sm text-muted hover:bg-hover" onClick={() => void setIcon(null)}>
            {t('common.remove')}
          </button>
        )}
      </Popover>
    </div>
  );
}

function PageHeaderBar({
  page,
  title,
  editorRef,
  wordCount,
  historyOpen,
  setHistoryOpen,
}: {
  page: Page;
  title: string;
  editorRef: React.RefObject<TEditor | null>;
  wordCount: number;
  historyOpen: boolean;
  setHistoryOpen: (open: boolean) => void;
}) {
  const showWordCount = useApp((s) => s.prefs.showWordCount);
  const hasAi = useApp((s) => s.ai.provider !== 'none');
  const lang = useApp((s) => s.lang);
  const t = useT();
  const bump = useApp((s) => s.bump);
  const navigate = useApp((s) => s.navigate);
  const [presenting, setPresenting] = useState<DocNode | null>(null);
  const [moveOpen, setMoveOpen] = useState(false);
  const [makingCards, setMakingCards] = useState(false);
  const [cardDraft, setCardDraft] = useState<StudioDraft | null>(null);
  const cardsCtrlRef = useRef<AbortController | null>(null);

  useEffect(() => {
    cardsCtrlRef.current?.abort();
    cardsCtrlRef.current = null;
    setMakingCards(false);
    setCardDraft(null);
    return () => {
      cardsCtrlRef.current?.abort();
    };
  }, [page.id]);

  const makeFlashcards = async () => {
    if (makingCards || page.kind !== 'page') return;
    const doc = (editorRef.current?.getJSON() as DocNode | undefined) ?? (page.content_json ? (JSON.parse(page.content_json) as DocNode) : null);
    const sourceDoc = buildPageFlashcardsSource({ id: page.id, title }, doc, t('page.untitled'));
    if (!sourceDoc) {
      useApp.getState().toast(t('page.flashcards.empty'), 'error');
      return;
    }
    cardsCtrlRef.current?.abort();
    const ctrl = new AbortController();
    cardsCtrlRef.current = ctrl;
    setMakingCards(true);
    try {
      const provider = await providerWithConsent(ctrl.signal);
      if (ctrl.signal.aborted) return;
      let completedCoverage: SourceCoverage[] = [];
      const cards = await generateFlashcards(provider, [sourceDoc], lang, 12, ctrl.signal, {
        onCoverage: (items) => {
          completedCoverage = items;
        },
      });
      if (ctrl.signal.aborted) return;
      const draftTitle = redactPlainText(title).trim() || t('nb.studio.flashcards');
      setCardDraft({
        kind: 'flashcards',
        title: draftTitle,
        content_md: cards.map((x) => `**${x.front}**\n\n${x.back}`).join('\n\n---\n\n'),
        data: { cards, coverage: completedCoverage },
        citations: [],
      });
    } catch (e) {
      if (!ctrl.signal.aborted) reportError(e);
    } finally {
      if (cardsCtrlRef.current === ctrl) setMakingCards(false);
    }
  };

  const html = () => editorRef.current?.getHTML() ?? '';
  const name = title || page.title || t('page.untitled');
  const items = (): MenuItem[] => [
    { label: page.is_favorite ? t('page.unfavorite') : t('page.favorite'), icon: <Star className="size-3.5" />, onSelect: () => void toggleFavorite(page.id, !!page.is_favorite) },
    { label: page.is_pinned ? t('page.unpin') : t('page.pin'), icon: <Pin className="size-3.5" />, onSelect: () => void togglePinned(page.id, !!page.is_pinned) },
    {
      label: t('ai.summarize'),
      icon: <Sparkles className="size-3.5" />,
      disabled: page.kind !== 'page',
      onSelect: () => {
        const e = editorRef.current;
        if (!e) return;
        openAiPreview({
          action: 'summarize',
          label: t('ai.summarize'),
          original: publicText(e.getJSON() as DocNode),
          onInsert: (md) => e.chain().focus('end').insertContent(markdownToHtml(`## ${t('nb.studio.summary')}\n\n${md}`)).run(),
        });
      },
    },
    {
      label: t('ai.action_items'),
      icon: <Sparkles className="size-3.5" />,
      disabled: page.kind !== 'page',
      onSelect: () => {
        const e = editorRef.current;
        if (!e) return;
        e.commands.selectAll();
        runAiOnSelection(e, 'action_items');
      },
    },
    ...(hasAi
      ? [
          {
            label: t('page.makeFlashcards'),
            icon: <Layers className="size-3.5" />,
            disabled: page.kind !== 'page' || makingCards,
            onSelect: () => void makeFlashcards(),
          },
        ]
      : []),
    {
      label: t('slides.present'),
      icon: <PresentIcon className="size-3.5" />,
      disabled: page.kind !== 'page',
      onSelect: () => setPresenting((editorRef.current?.getJSON() ?? null) as DocNode | null),
    },
    { separator: true, label: '' },
    {
      label: t('page.copyMd'),
      icon: <Copy className="size-3.5" />,
      disabled: page.kind !== 'page',
      onSelect: () =>
        void navigator.clipboard
          .writeText(`# ${name}\n\n${htmlToMarkdown(html())}`)
          .then(() => useApp.getState().toast(t('page.copiedMd'), 'success'))
          .catch(reportError),
    },
    { label: t('page.exportMd'), icon: <Download className="size-3.5" />, disabled: page.kind !== 'page', onSelect: () => void saveFile(`${name}.md`, `# ${name}\n\n${htmlToMarkdown(html())}`, [{ name: 'Markdown', extensions: ['md'] }]).catch(reportError) },
    { label: t('page.exportHtml'), icon: <Download className="size-3.5" />, disabled: page.kind !== 'page', onSelect: () => void saveFile(`${name}.html`, standaloneHtml(name, withFootnotes(html())), [{ name: 'HTML', extensions: ['html'] }]).catch(reportError) },
    {
      label: t('page.exportDocx'),
      icon: <Download className="size-3.5" />,
      disabled: page.kind !== 'page',
      onSelect: () => void exportDocx(name, (editorRef.current?.getJSON() ?? null) as DocNode).catch(reportError),
    },
    {
      label: t('page.exportPdf'),
      icon: <Download className="size-3.5" />,
      disabled: page.kind !== 'page',
      onSelect: () => void exportPdf(name, (editorRef.current?.getJSON() ?? null) as DocNode).catch(reportError),
    },
    { label: t('page.print'), icon: <Printer className="size-3.5" />, disabled: page.kind !== 'page', onSelect: () => printHtml(standaloneHtml(name, withFootnotes(html()))) },
    {
      label: t('page.importMd'),
      icon: <Upload className="size-3.5" />,
      disabled: page.kind !== 'page' || !!page.deleted_at,
      onSelect: async () => {
        const [f] = await pickFiles('.md,.markdown,.txt', false);
        if (!f || !editorRef.current) return;
        const md = new TextDecoder().decode(f.bytes);
        editorRef.current.chain().focus('end').insertContent(markdownToHtml(md)).run();
      },
    },
    { separator: true, label: '' },
    { label: t('page.history'), icon: <History className="size-3.5" />, onSelect: () => setHistoryOpen(true) },
    { label: t('page.moveTo'), icon: <FolderInput className="size-3.5" />, onSelect: () => setMoveOpen(true) },
    {
      label: page.is_locked ? t('page.unlock') : t('page.lock'),
      icon: page.is_locked ? <Unlock className="size-3.5" /> : <Lock className="size-3.5" />,
      disabled: !!page.deleted_at,
      onSelect: async () => {
        await flushPageWrites(page.id);
        await repos().pages.updateMeta(page.id, { is_locked: page.is_locked ? 0 : 1 });
        bump();
      },
    },
    {
      label: t('page.aliases'),
      icon: <AliasIcon className="size-3.5" />,
      disabled: !!page.deleted_at,
      onSelect: async () => {
        const text = await promptDialog(t('page.aliases'), parseAliases(page.aliases).join(', '), t('page.aliasesHint'));
        if (text === null) return;
        await repos().pages.updateMeta(page.id, { aliases: aliasesFromText(text, page.title) });
        bump();
      },
    },
    {
      label: page.is_template ? `✓ ${t('page.saveAsTemplate')}` : t('page.saveAsTemplate'),
      icon: <LayoutTemplate className="size-3.5" />,
      onSelect: async () => {
        await repos().pages.updateMeta(page.id, { is_template: page.is_template ? 0 : 1 });
        bump();
      },
    },
    {
      label: t('common.duplicate'),
      icon: <Copy className="size-3.5" />,
      onSelect: async () => {
        const p = await repos().pages.duplicate(page.id);
        bump();
        navigate({ name: 'page', id: p.id });
      },
    },
    {
      label: page.archived_at ? t('page.unarchive') : t('page.archive'),
      icon: <Archive className="size-3.5" />,
      onSelect: async () => {
        await repos().pages.setArchived(page.id, !page.archived_at);
        bump();
      },
    },
    { label: t('page.moveToTrash'), icon: <Trash2 className="size-3.5" />, danger: true, onSelect: () => void trashPage(page.id) },
  ];
  return (
    <div className="flex h-9 items-center justify-end gap-1 text-xs text-faint">
      {makingCards && (
        <span className="mr-2 flex items-center gap-1.5 text-xs text-muted">
          <Spinner className="size-3.5" />
          {t('ai.generating')}
          <Button size="sm" variant="ghost" onClick={() => cardsCtrlRef.current?.abort()}>
            {t('common.stop')}
          </Button>
        </span>
      )}
      <span className="mr-2">
        {page.kind === 'page' && showWordCount && `${t('page.words', { n: wordCount })} · `}
        {relativeTime(page.updated_at, useApp.getState().lang)}
      </span>
      <IconButton label={page.is_favorite ? t('page.unfavorite') : t('page.favorite')} onClick={() => void toggleFavorite(page.id, !!page.is_favorite)}>
        <Star className={cx('size-4', !!page.is_favorite && 'fill-amber-400 text-amber-400')} />
      </IconButton>
      <MenuButton items={items} label={t('page.menu')} align="end">
        <MoreHorizontal className="size-4" />
      </MenuButton>
      {presenting ? <Presentation pageId={page.id} title={name} doc={presenting} onClose={() => setPresenting(null)} /> : null}
      <HistoryDialog open={historyOpen} onClose={() => setHistoryOpen(false)} page={page} editorRef={editorRef} />
      <MoveDialog open={moveOpen} onClose={() => setMoveOpen(false)} page={page} />
      {cardDraft && (
        <StudioDraftDialog
          draft={cardDraft}
          onDiscard={() => setCardDraft(null)}
          onSaved={(note) => {
            setCardDraft(null);
            useApp.getState().toast(t('page.flashcards.saved'), 'success', {
              label: t('common.open'),
              run: () => navigate({ name: 'notebook', id: note.notebook_id }),
            });
          }}
        />
      )}
    </div>
  );
}

function HistoryDialog({ open, onClose, page, editorRef }: { open: boolean; onClose: () => void; page: Page; editorRef: React.RefObject<TEditor | null> }) {
  const t = useT();
  const { data } = useAsync(async () => (open ? repos().pages.listSnapshots(page.id) : []), [open, page.id]);
  return (
    <Modal open={open} onClose={onClose} title={t('page.history')} width={560}>
      {!data?.length && <p className="text-sm text-muted">—</p>}
      <ul className="divide-y divide-line">
        {data?.map((s) => (
          <li key={s.id} className="flex items-center justify-between py-2 text-sm">
            <span>
              {new Date(s.created_at).toLocaleString()} · <span className="text-muted">{s.title || t('common.untitled')}</span>
            </span>
            <Button
              size="sm"
              icon={<RotateCcw className="size-3.5" />}
              onClick={async () => {
                if (!(await confirmDialog(t('page.restoreVersion')))) return;
                const editor = editorRef.current;
                if (!editor) return;
                try {
                  // The periodic snapshot is often too recent to be taken again; the text being replaced must stay in the list.
                  await repos().pages.saveSnapshot(page.id, page.title, JSON.stringify(editor.getJSON()));
                  // Text of a version that came from the web brings its mark back, even if the page was checked since.
                  if (s.web_origin !== null) {
                    await repos().pages.updateMeta(page.id, { web_origin: combineWebOrigins([page.web_origin, s.web_origin]) });
                    useApp.getState().bump();
                  }
                  editorRef.current?.commands.setContent(JSON.parse(s.content_json), { emitUpdate: true });
                  onClose();
                } catch (e) {
                  reportError(e);
                }
              }}
            >
              {t('common.restore')}
            </Button>
          </li>
        ))}
      </ul>
    </Modal>
  );
}

function MoveDialog({ open, onClose, page }: { open: boolean; onClose: () => void; page: Page }) {
  const t = useT();
  const bump = useApp((s) => s.bump);
  const [q, setQ] = useState('');
  const { data } = useAsync(async () => (open ? repos().pages.listTree(wsId()) : []), [open]);
  const list = (data ?? []).filter((p) => p.id !== page.id && (p.title || '').toLowerCase().includes(q.toLowerCase())).slice(0, 30);
  const move = async (parent: string | null) => {
    try {
      await repos().pages.move(page.id, parent);
      bump();
      onClose();
    } catch (e) {
      reportError(e);
    }
  };
  return (
    <Modal open={open} onClose={onClose} title={t('page.moveTo')} width={440}>
      <input className="mb-2 h-9 w-full rounded-lg border border-line-strong bg-elevated px-3 text-sm outline-none" placeholder={t('common.search')} value={q} onChange={(e) => setQ(e.target.value)} autoFocus />
      <button className="w-full rounded px-2 py-1.5 text-left text-sm hover:bg-hover" onClick={() => void move(null)}>
        ⌂ {t('page.moveRoot')}
      </button>
      {list.map((p) => (
        <button key={p.id} className="w-full truncate rounded px-2 py-1.5 text-left text-sm hover:bg-hover" onClick={() => void move(p.id)}>
          {p.icon ?? '📄'} {p.title || t('common.untitled')}
        </button>
      ))}
    </Modal>
  );
}

export function TitleSuggestion({
  pageId,
  getInput,
  onUse,
}: {
  pageId: string;
  getInput: () => DocNode | string;
  onUse: (title: string) => Promise<void> | void;
}) {
  const t = useT();
  const lang = useApp((s) => s.lang);
  const aiProvider = useApp((s) => s.ai.provider);
  const [suggestion, setSuggestion] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const ctrlRef = useRef<AbortController | null>(null);
  const pageIdRef = useRef(pageId);
  pageIdRef.current = pageId;

  useEffect(() => {
    ctrlRef.current?.abort();
    ctrlRef.current = null;
    setSuggestion(null);
    setBusy(false);
    setSaving(false);
    return () => {
      ctrlRef.current?.abort();
    };
  }, [pageId]);

  if (aiProvider === 'none') return null;

  const run = async () => {
    ctrlRef.current?.abort();
    const ctrl = new AbortController();
    ctrlRef.current = ctrl;
    setBusy(true);
    try {
      const provider = await providerWithConsent(ctrl.signal);
      if (ctrl.signal.aborted) return;
      const next = await suggestTitle(provider, getInput(), lang, ctrl.signal);
      if (!ctrl.signal.aborted) setSuggestion(next);
    } catch (e) {
      if (!ctrl.signal.aborted) reportError(e);
    } finally {
      if (ctrlRef.current === ctrl) setBusy(false);
    }
  };

  const apply = async () => {
    if (suggestion === null || saving) return;
    const accepted = suggestion;
    const activePageId = pageId;
    setSaving(true);
    try {
      await onUse(accepted);
      if (pageIdRef.current === activePageId) {
        setSuggestion((cur) => (cur === accepted ? null : cur));
      }
    } catch (e) {
      reportError(e);
    } finally {
      if (pageIdRef.current === activePageId) setSaving(false);
    }
  };

  return (
    <div className="mt-1 flex flex-wrap items-center gap-1.5">
      <button
        type="button"
        disabled={busy || saving}
        aria-busy={busy || undefined}
        className="flex items-center gap-1 rounded px-1.5 py-0.5 text-xs text-faint hover:bg-hover hover:text-muted disabled:opacity-50"
        onClick={() => void run()}
      >
        <Sparkles className="size-3" aria-hidden="true" /> {busy ? t('ai.generating') : t('page.suggestTitle')}
      </button>
      {suggestion !== null && (
        <div
          role="group"
          aria-label={t('page.suggestTitle')}
          className="flex flex-wrap items-center gap-2 rounded-lg border border-dashed border-line bg-elevated px-2.5 py-1 text-xs"
        >
          <span role="status" className="font-medium">{suggestion}</span>
          <Button
            type="button"
            size="sm"
            variant="primary"
            disabled={saving}
            onClick={() => void apply()}
          >
            {t('page.suggestTitle.use')}
          </Button>
          <Button type="button" size="sm" variant="ghost" disabled={saving} onClick={() => setSuggestion(null)}>
            {t('page.suggestTitle.dismiss')}
          </Button>
        </div>
      )}
    </div>
  );
}

const TAG_COLORS = ['blue', 'green', 'amber', 'violet', 'pink', 'teal', 'red'];

function TagRow({ pageId, title, getDoc }: { pageId: string; title: string; getDoc: () => DocNode | null }) {
  const t = useT();
  const version = useApp((s) => s.version);
  const bump = useApp((s) => s.bump);
  const lang = useApp((s) => s.lang);
  const hasAi = useApp((s) => s.ai.provider !== 'none');
  const { data: tags } = useAsync(() => repos().pages.pageTags(pageId), [pageId, version]);
  // null = not asked yet; suggestions belong to one page, so they are dropped when the page changes.
  const [suggested, setSuggested] = useState<TagSuggestion[] | null>(null);
  const [aiSuggested, setAiSuggested] = useState<string[] | null>(null);
  const [aiLoading, setAiLoading] = useState(false);
  const aiAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    aiAbortRef.current?.abort();
    aiAbortRef.current = null;
    setSuggested(null);
    setAiSuggested(null);
    setAiLoading(false);
    return () => {
      aiAbortRef.current?.abort();
    };
  }, [pageId]);

  const lower = (s: string) => (lang === 'tr' ? s.toLocaleLowerCase('tr') : s.toLocaleLowerCase('en').replace(/\u0307/g, ''));

  const addTagByName = async (name: string, color?: string) => {
    const clean = name.trim();
    if (!clean) return;
    await repos().pages.addTag(pageId, clean, color ?? TAG_COLORS[clean.length % TAG_COLORS.length]).catch(reportError);
    const key = lower(clean.replace(/^#/, ''));
    setSuggested((list) => list?.filter((x) => lower(x.name) !== key) ?? null);
    setAiSuggested((list) => list?.filter((x) => lower(x) !== key) ?? null);
    bump();
  };

  const askAi = async () => {
    aiAbortRef.current?.abort();
    const ctrl = new AbortController();
    aiAbortRef.current = ctrl;
    setAiLoading(true);
    try {
      const provider = await providerWithConsent();
      const [wsTags, ownTags] = await Promise.all([
        repos().pages.listTags(wsId()),
        repos().pages.pageTags(pageId),
      ]);
      const names = await suggestNewTags(
        provider,
        getDoc() ?? '',
        wsTags.map((x) => x.name),
        lang,
        ctrl.signal,
        ownTags.map((x) => x.name),
        title,
      );
      if (ctrl.signal.aborted) return;
      const localKeys = new Set((suggested ?? []).map((x) => lower(x.name)));
      setAiSuggested(names.filter((n) => !localKeys.has(lower(n))));
    } catch (e) {
      if (!ctrl.signal.aborted) reportError(e);
    } finally {
      if (aiAbortRef.current === ctrl) setAiLoading(false);
    }
  };

  const hasAnyChip = (suggested?.length ?? 0) > 0 || (aiSuggested?.length ?? 0) > 0;

  return (
    <div className="mt-1 flex flex-wrap items-center gap-1.5">
      {tags?.map((tag) => (
        <Badge key={tag.id} color={tag.color}>
          #{tag.name}
          <button
            type="button"
            aria-label={t('page.removeTag', { name: tag.name })}
            onClick={async () => {
              await repos().pages.removeTag(pageId, tag.id);
              bump();
            }}
          >
            <X className="size-3" aria-hidden="true" />
          </button>
        </Badge>
      ))}
      <button
        type="button"
        className="flex items-center gap-1 rounded px-1.5 py-0.5 text-xs text-faint hover:bg-hover hover:text-muted"
        onClick={async () => {
          const name = await promptDialog(t('page.addTag'));
          if (!name?.trim()) return;
          await addTagByName(name);
        }}
      >
        <TagIcon className="size-3" aria-hidden="true" /> {t('page.addTag')}
      </button>
      <button
        type="button"
        className="flex items-center gap-1 rounded px-1.5 py-0.5 text-xs text-faint hover:bg-hover hover:text-muted"
        onClick={async () => {
          setAiSuggested(null);
          setSuggested(await repos().pages.suggestTags(pageId).catch((e) => (reportError(e), [])));
        }}
      >
        <Sparkles className="size-3" aria-hidden="true" /> {t('page.suggestTags')}
      </button>
      {suggested !== null && (
        <div
          className="flex w-full flex-wrap items-center gap-1.5"
          role="group"
          aria-label={t('page.suggestTags')}
          aria-live="polite"
          aria-busy={aiLoading || undefined}
        >
          {!hasAnyChip && !aiLoading && (
            <span role="status" className="text-xs text-muted">{aiSuggested !== null ? t('page.suggestTags.aiNone') : t('page.suggestTags.none')}</span>
          )}
          {suggested.map((tag) => (
            <button
              type="button"
              key={tag.id}
              title={t('page.suggestTags.hint')}
              aria-label={t('page.suggestTags.add', { name: tag.name })}
              className="flex items-center gap-1 rounded-full border border-dashed border-line px-2 py-0.5 text-xs text-muted hover:bg-hover"
              onClick={() => void addTagByName(tag.name, tag.color)}
            >
              <Plus className="size-3" aria-hidden="true" /> #{tag.name}
            </button>
          ))}
          {aiSuggested?.map((name) => (
            <button
              type="button"
              key={`ai:${name}`}
              title={t('page.suggestTags.aiHint')}
              aria-label={t('page.suggestTags.add', { name })}
              className="flex items-center gap-1 rounded-full border border-dashed border-accent/50 px-2 py-0.5 text-xs text-accent hover:bg-hover"
              onClick={() => void addTagByName(name)}
            >
              <Sparkles className="size-3" aria-hidden="true" /> #{name}
            </button>
          ))}
          {hasAi && (
            <button
              type="button"
              disabled={aiLoading}
              aria-busy={aiLoading || undefined}
              title={t('page.suggestTags.askAiHint')}
              className="flex items-center gap-1 rounded-full border border-line px-2 py-0.5 text-xs text-accent hover:bg-hover disabled:opacity-50"
              onClick={() => void askAi()}
            >
              <Sparkles className="size-3" aria-hidden="true" /> {aiLoading ? t('ai.generating') : t('ai.ask')}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function PageLinkList({ title, pages, extra }: { title: string; pages: PageMeta[]; extra?: React.ReactNode }) {
  const t = useT();
  const navigate = useApp((s) => s.navigate);
  return (
    <section className="mt-10 border-t border-line pt-4">
      <h2 className="mb-2 flex items-center justify-between text-xs font-semibold uppercase tracking-wide text-faint">
        {title}
        {extra}
      </h2>
      <div className="grid gap-1 sm:grid-cols-2">
        {pages.map((p) => (
          <button key={p.id} onClick={() => navigate({ name: 'page', id: p.id })} className="flex items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-hover">
            <span>{p.icon ?? <FileText className="size-4 text-muted" />}</span>
            <span className="truncate">{p.title || t('common.untitled')}</span>
          </button>
        ))}
      </div>
    </section>
  );
}

function SubPages({ pageId }: { pageId: string }) {
  const t = useT();
  const version = useApp((s) => s.version);
  const { data } = useAsync(async () => (await repos().pages.listTree(wsId())).filter((p) => p.parent_id === pageId), [pageId, version]);
  if (!data?.length) return null;
  return (
    <PageLinkList
      title={t('page.subpages')}
      pages={data}
      extra={
        <IconButton size="sm" label={t('page.addSubpage')} onClick={() => void createPage(pageId)}>
          <Plus className="size-3.5" />
        </IconButton>
      }
    />
  );
}

function Backlinks({ pageId }: { pageId: string }) {
  const t = useT();
  const version = useApp((s) => s.version);
  const { data } = useAsync(() => repos().pages.backlinks(pageId), [pageId, version]);
  if (!data?.length) return null;
  return <PageLinkList title={`${t('page.backlinks')} · ${data.length}`} pages={data} extra={<Link2 className="size-3.5" />} />;
}

function LinkSuggestions({ pageId, editor }: { pageId: string; editor: TEditor | null }) {
  const t = useT();
  const navigate = useApp((s) => s.navigate);
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [items, setItems] = useState<LinkSuggestion[]>([]);

  const refresh = async () => {
    if (!editor || editor.isDestroyed) return;
    setLoading(true);
    setItems([]);
    try {
      const index = await repos().pages.linkTitleIndex(pageId);
      if (editor.isDestroyed) return;
      const { doc } = editor.state;
      const linked = linkedPageIds(doc);
      linked.add(pageId);
      setItems(index.suggestions(eligibleLinkText(doc), linked));
    } catch (e) {
      reportError(e);
    } finally {
      setLoading(false);
    }
  };

  const linkOne = (suggestion: LinkSuggestion) => {
    if (!editor || editor.isDestroyed || !editor.isEditable) return;
    const { doc } = editor.state;
    const [range] = findMentionRanges(eligibleLinkText(doc), suggestion.title);
    if (!range || linkedPageIds(doc).has(suggestion.id)) {
      void refresh();
      return;
    }
    const inserted = editor.chain().insertContentAt(range, {
      type: 'pageMention',
      attrs: { id: suggestion.id, label: suggestion.title },
    }).focus().run();
    if (inserted) setItems((current) => current.filter((item) => item.id !== suggestion.id));
    else void refresh();
  };

  return (
    <section className="mt-10 border-t border-line pt-4" aria-label={t('page.linkSuggestions')}>
      <div className="mb-2 flex items-center justify-between">
        <Button
          type="button"
          size="sm"
          aria-expanded={open}
          disabled={loading || !editor}
          onClick={() => {
            setOpen(!open);
            if (!open) void refresh();
          }}
        >
          <Link2 className="size-3.5" aria-hidden="true" /> {t('page.linkSuggestions')}
        </Button>
        {open && (
          <Button type="button" size="sm" disabled={loading} onClick={() => void refresh()}>
            {t('page.linkSuggestions.refresh')}
          </Button>
        )}
      </div>
      {open && (
        <div className="space-y-1" aria-live="polite" aria-busy={loading}>
          {loading && (
            <span role="status" className="inline-flex items-center gap-1.5 text-xs text-muted">
              <Spinner />
              <span className="sr-only">{t('common.loading')}</span>
            </span>
          )}
          {!loading && !items.length && <p role="status" className="text-xs text-muted">{t('page.linkSuggestions.none')}</p>}
          {items.map((it) => (
            <div key={it.id} className="flex items-center gap-2 rounded-md px-2 py-1 text-sm hover:bg-hover">
              <button
                type="button"
                className="flex min-w-0 flex-1 items-center gap-2 text-left hover:underline"
                onClick={() => navigate({ name: 'page', id: it.id })}
              >
                <FileText className="size-4 shrink-0 text-muted" aria-hidden="true" />
                <span className="truncate">{it.title}</span>
              </button>
              <span className="text-xs text-faint">{t('page.linkSuggestions.count', { n: it.count })}</span>
              <Button type="button" size="sm" onClick={() => linkOne(it)} aria-label={t('page.linkSuggestions.linkPage', { title: it.title })}>
                {t('page.linkSuggestions.link')}
              </Button>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

/** Local, offline similarity suggestions; links are only stored after approval. */
function RelatedNotes({ page }: { page: Page }) {
  const t = useT();
  const navigate = useApp((s) => s.navigate);
  const bump = useApp((s) => s.bump);
  const [items, setItems] = useState<{ id: string; title: string; icon: string | null; score: number }[] | null>(null);
  const run = async () => {
    const all = await repos().db.all<{ id: string; title: string; icon: string | null; content_text: string }>(
      "SELECT id, title, icon, content_text FROM pages WHERE workspace_id = ? AND deleted_at IS NULL AND id != ? AND kind = 'page'",
      [page.workspace_id, page.id],
    );
    const me = localHashEmbed(`${page.title}\n${page.content_text}`);
    const linked = new Set((await repos().pages.backlinks(page.id)).map((p) => p.id));
    setItems(
      all
        .map((p) => ({ id: p.id, title: p.title, icon: p.icon, score: cosine(me, localHashEmbed(`${p.title}\n${p.content_text.slice(0, 5000)}`)) }))
        .filter((p) => p.score > 0.2 && !linked.has(p.id))
        .sort((a, b) => b.score - a.score)
        .slice(0, 5),
    );
  };
  if (page.kind !== 'page' || page.deleted_at) return null;
  return (
    <section className="mt-6">
      {items === null ? (
        <Button size="sm" variant="ghost" icon={<Sparkles className="size-3.5" />} onClick={() => void run()}>
          {t('page.relatedNotes')}
        </Button>
      ) : (
        <div className="rounded-lg border border-line p-3">
          <div className="mb-2 text-xs font-semibold uppercase tracking-wide text-faint">{t('graph.suggestions')}</div>
          {!items.length && <div className="text-sm text-muted">{t('graph.noSuggestions')}</div>}
          {items.map((it) => (
            <div key={it.id} className="flex items-center gap-2 py-1 text-sm">
              <button className="flex-1 truncate text-left hover:underline" onClick={() => navigate({ name: 'page', id: it.id })}>
                {it.icon ?? '📄'} {it.title || t('common.untitled')}
              </button>
              <span className="text-xs text-faint">{Math.round(it.score * 100)}%</span>
              <Button
                size="sm"
                onClick={async () => {
                  await repos().links.suggest('page', page.id, 'page', it.id, it.score);
                  const [link] = (await repos().links.forItem('page', page.id)).filter((l) => l.to_id === it.id || l.from_id === it.id);
                  if (link) await repos().links.setStatus(link.id, 'approved');
                  setItems(items.filter((x) => x.id !== it.id));
                  bump();
                }}
              >
                {t('graph.approve')}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                onClick={async () => {
                  await repos().links.suggest('page', page.id, 'page', it.id, it.score);
                  const [link] = (await repos().links.forItem('page', page.id)).filter((l) => l.to_id === it.id);
                  if (link) await repos().links.setStatus(link.id, 'rejected');
                  setItems(items.filter((x) => x.id !== it.id));
                }}
              >
                {t('graph.reject')}
              </Button>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
