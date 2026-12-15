import { useCallback, useRef, useState, type PointerEvent } from 'react';
import { FileText, MoreHorizontal, Pin, Star, Table2, Trash2 } from 'lucide-react';
import type { PageMeta } from '../../core/types';
import { useApp } from '../../app/state';
import { toggleFavorite, togglePinned, trashPage } from '../../features/actions';
import { useT } from '../../i18n';
import { relativeTime } from '../../lib/util';
import { TRASH_DISTANCE, swipeIntent, swipeOffset, type SwipeIntent } from '../../lib/rowSwipe';
import { MenuList, Popover, cx, type MenuItem } from '../ui';

/** How long a finger rests on a row before its menu opens. */
export const LONG_PRESS_MS = 500;
/** A finger that moves further than this is scrolling, not pressing. */
const MOVE_SLOP = 10;

/**
 * One note in the phone's list. Tap opens it; holding it, or the ⋯ button, offers favorite and trash,
 * as the context menu does in the desktop sidebar. Swiping it left past the red trash mark moves it
 * to the trash, with Undo in the toast.
 */
export function NoteRow({ page: p, snippet }: { page: PageMeta; snippet?: string }) {
  const t = useT();
  const lang = useApp((s) => s.lang);
  const navigate = useApp((s) => s.navigate);
  const row = useRef<HTMLLIElement>(null);
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  const press = useRef<{ x: number; y: number; timer: number } | null>(null);
  const opened = useRef(false);
  const drag = useRef<{ x: number; y: number; intent: SwipeIntent } | null>(null);
  const [offset, setOffset] = useState(0);

  const cancel = () => {
    if (press.current) window.clearTimeout(press.current.timer);
    press.current = null;
  };
  const down = (e: PointerEvent) => {
    if (e.pointerType === 'mouse') return;
    opened.current = false;
    cancel();
    drag.current = { x: e.clientX, y: e.clientY, intent: 'undecided' };
    press.current = {
      x: e.clientX,
      y: e.clientY,
      timer: window.setTimeout(() => {
        opened.current = true;
        press.current = null;
        setOpen(true);
      }, LONG_PRESS_MS),
    };
  };
  const move = (e: PointerEvent) => {
    if (press.current && Math.hypot(e.clientX - press.current.x, e.clientY - press.current.y) > MOVE_SLOP) cancel();
    const d = drag.current;
    if (!d) return;
    const dx = e.clientX - d.x;
    if (d.intent === 'undecided') d.intent = swipeIntent(dx, e.clientY - d.y);
    if (d.intent === 'swipe') setOffset(swipeOffset(dx));
  };
  const up = () => {
    cancel();
    const d = drag.current;
    drag.current = null;
    if (d?.intent !== 'swipe') return;
    // The click that follows lifting the finger must not open the note.
    opened.current = true;
    setOffset(0);
    if (offset <= -TRASH_DISTANCE) void trashPage(p.id);
  };
  const lost = () => {
    cancel();
    drag.current = null;
    setOffset(0);
  };

  const items: MenuItem[] = [
    { label: p.is_favorite ? t('page.unfavorite') : t('page.favorite'), icon: <Star className="size-4" />, onSelect: () => void toggleFavorite(p.id, !!p.is_favorite) },
    { label: p.is_pinned ? t('page.unpin') : t('page.pin'), icon: <Pin className="size-4" />, onSelect: () => void togglePinned(p.id, !!p.is_pinned) },
    { label: t('page.moveToTrash'), icon: <Trash2 className="size-4" />, danger: true, onSelect: () => void trashPage(p.id) },
  ];

  return (
    <li ref={row} className="relative -mx-4 overflow-hidden [contain-intrinsic-size:auto_4rem] [content-visibility:auto]">
      <div
        aria-hidden="true"
        className={cx('absolute inset-0 flex items-center justify-end pr-5 text-white', offset <= -TRASH_DISTANCE ? 'bg-danger' : 'bg-danger/70', offset === 0 && 'hidden')}
      >
        <Trash2 className="size-5" />
      </div>
      <div
        className={cx('relative flex items-center bg-bg px-4', offset === 0 && 'transition-transform duration-150 motion-reduce:transition-none')}
        style={offset ? { transform: `translateX(${offset}px)` } : undefined}
        data-testid="note-row-content"
      >
        <button
          type="button"
          className="flex min-w-0 flex-1 touch-pan-y select-none items-center gap-3 py-3 text-left [-webkit-touch-callout:none]"
          onPointerDown={down}
          onPointerMove={move}
          onPointerUp={up}
          onPointerCancel={lost}
          onContextMenu={(e) => {
            // A long press also fires contextmenu on Android; the menu is already ours.
            e.preventDefault();
            if (!open) {
              cancel();
              opened.current = true;
              setOpen(true);
            }
          }}
          onClick={() => {
            if (opened.current) {
              opened.current = false;
              return;
            }
            navigate({ name: 'page', id: p.id });
          }}
        >
          <span className="w-6 shrink-0 text-center text-faint" aria-hidden="true">
            {p.icon ?? (p.kind === 'database' ? <Table2 className="mx-auto size-4" /> : <FileText className="mx-auto size-4" />)}
          </span>
          <span className="min-w-0 flex-1">
            <span className="block truncate font-medium">{p.title || t('page.untitled')}</span>
            <span className="block truncate text-xs text-muted">
              {p.kind === 'database' ? `${t('mobile.database')} · ` : ''}
              {relativeTime(p.updated_at, lang)}
              {snippet ? <span className="text-faint"> · {snippet}</span> : null}
            </span>
          </span>
          {p.is_pinned ? <Pin className="size-4 shrink-0 text-faint" aria-label={t('nav.pinned')} /> : null}
          {p.is_favorite ? <Star className="size-4 shrink-0 fill-amber-400 text-amber-400" aria-label={t('nav.favorites')} /> : null}
        </button>
        <button
          type="button"
          aria-label={t('page.actions')}
          aria-haspopup="menu"
          aria-expanded={open}
          className="-mr-2 flex size-11 shrink-0 items-center justify-center rounded-md text-faint"
          onClick={() => setOpen((o) => !o)}
        >
          <MoreHorizontal className="size-5" aria-hidden="true" />
        </button>
      </div>
      <Popover anchor={row.current} open={open} onClose={close} align="end">
        <MenuList items={items} onClose={close} />
      </Popover>
    </li>
  );
}
