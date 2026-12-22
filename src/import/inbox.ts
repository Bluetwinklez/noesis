/**
 * Inbox folder (Settings → Inbox folder): turns `.md` files dropped into a folder into new notes.
 * This file holds the parsing and one scan; the timer, state and toasts are in
 * src/app/inbox-folder.ts, the file access in src-tauri/src/inboxfolder.rs.
 *
 * Rules that keep notes and files safe:
 * - A scan only creates notes; it never changes one. Files are only moved, never deleted.
 * - A file is read once its size and time stayed the same for a while (`SETTLE_MS`).
 * - The note and a marker (name, content hash, planned name in the processed folder) are saved in
 *   one transaction, before the move. While the marker exists, the same file is only moved, never
 *   imported again. This covers a crash and a move that keeps failing.
 * - Planned names are unique. If the planned name is already taken in the processed folder, the
 *   earlier move did happen, so the file in the inbox was dropped again and is imported again.
 */
import type { Repos } from '../core/store';
import type { Executor } from '../core/db/driver';
import type { Page } from '../core/types';
import { extractDoc, type DocNode } from '../core/doc';
import { hasPrivateMarkers, redactPlainText } from '../core/privacy';
import { privateMarkdownToHtml } from '../editor/markdown';
import { htmlToDoc } from '../editor/serialize';
import { sha256Hex } from '../lib/util';
import type { InboxFile, InboxFolderFiles, InboxRead } from '../lib/inbox-files';
import { splitFrontMatter } from './importer';

export const INBOX_PENDING_KEY = 'inbox-folder:pending';
/** Settings key of a workspace's "Inbox" page; the page can be renamed and moved freely. */
export const inboxPageKey = (workspaceId: string) => `inboxPage:${workspaceId}`;
/** How long a file must look the same before it is read. */
export const SETTLE_MS = 2_000;
/** Notes created by one scan; the rest follow in the next one. */
export const MAX_PER_SCAN = 50;

export type InboxFailure = 'link' | 'size' | 'name' | 'encoding' | 'empty' | 'convert' | 'read' | 'save' | 'move';

export interface FailedFile {
  name: string;
  reason: InboxFailure;
  /** Size and time of the file, so that a changed file counts as a new problem. */
  sig: string;
}

export interface PendingMove {
  hash: string;
  /** Size and time of the file that was imported. */
  sig: string;
  /** The name it gets in the processed folder. */
  target: string;
}

/** Imported files that are not known to be moved yet, for one folder. */
export interface PendingMoves {
  root: string;
  files: Record<string, PendingMove>;
}

export interface ScanResult {
  imported: number;
  /** Files seen that were not still for long enough, or that changed again. */
  waiting: number;
  /** True when more files are left for the next scan. */
  more: boolean;
  failed: FailedFile[];
}

export interface InboxNote {
  title: string;
  content: DocNode | null;
  tags: string[];
  /** Set when the front matter names the web page the text came from. */
  webOrigin: string | null;
}

// ------------------------------------------------------------ one file → one note

const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();

/** A plain `key: value` of the front matter, unquoted; lists, maps and multi-line text give null. */
function frontMatterValue(raw: string, key: string): string | null {
  const line = raw.match(new RegExp(`^${key}[ \\t]*:[ \\t]+(.*)$`, 'im'))?.[1].trim();
  if (!line) return null;
  const quoted = line.match(/^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*')(?:\s+#.*)?$/)?.[1];
  if (quoted?.startsWith("'")) return quoted.slice(1, -1).replace(/''/g, "'");
  if (quoted) {
    try {
      return JSON.parse(quoted) as string;
    } catch {
      return quoted.slice(1, -1);
    }
  }
  if (/^[|>[{&*!%@`#"']/.test(line)) return null;
  return line.replace(/\s+#.*$/, '');
}

function sourceUrl(raw: string): string | null {
  for (const key of ['source', 'source_url', 'source-url', 'url']) {
    const value = frontMatterValue(raw, key)?.trim();
    if (value && value.length <= 4000 && /^https?:\/\/[^\s/]/i.test(value)) return value;
  }
  return null;
}

/** Decodes a file as UTF-8 (a byte order mark is dropped); null when it is something else. */
export function decodeUtf8(bytes: Uint8Array): string | null {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    // UTF-16 without a byte order mark is valid UTF-8 full of NULs.
    return text.includes('\0') ? null : text;
  } catch {
    return null;
  }
}

/**
 * Title: `title` in the front matter, else the first top-level `#` heading, else the file name.
 * A heading at the very top that only repeats the title is left out of the body. Front matter is
 * not kept in the note, except for title, tags and source.
 */
export function parseInboxNote(name: string, text: string): InboxNote {
  const split = splitFrontMatter(text);
  // `---` lines around ordinary text are dividers, not front matter: nothing may get lost.
  const firstLine = split.raw.split(/\r?\n/).find((l) => l.trim() && !l.trim().startsWith('#')) ?? '';
  const { body, tags, raw } = /^["'\w][^:]*:(?:\s|$)/.test(firstLine) ? split : { body: text, tags: [], raw: '' };

  const doc = body.trim() ? htmlToDoc(privateMarkdownToHtml(body)) : null;
  const blocks = doc?.content ?? [];
  const textOf = (n: DocNode) => extractDoc({ type: 'doc', content: [n] }).text;
  const headingAt = blocks.findIndex((n) => n.type === 'heading' && n.attrs?.level === 1 && !!oneLine(textOf(n)));
  const heading = headingAt < 0 ? null : blocks[headingAt];
  const headingText = heading ? textOf(heading) : '';
  // Private text in a heading stays in the note, where the markers protect it.
  const headingTitle = oneLine(hasPrivateMarkers(headingText) ? redactPlainText(headingText) : headingText);

  const title = (oneLine(frontMatterValue(raw, 'title') ?? '') || headingTitle || name.replace(/\.md$/i, '')).slice(0, 500);
  const plain = heading?.content?.every((n) => n.type === 'text' && !n.marks?.some((m) => m.type === 'link'));
  const rest = headingAt === 0 && plain && oneLine(headingText) === title ? blocks.slice(1) : blocks;
  return {
    title,
    content: rest.length ? { ...doc!, content: rest } : null,
    tags: tags.filter((tag) => tag.replace(/^#/, '').trim() && !hasPrivateMarkers(tag)).slice(0, 20),
    webOrigin: sourceUrl(raw),
  };
}

/** The workspace's inbox page; made again when it is gone, in the trash or archived. */
async function inboxPage(tx: Executor, repos: Repos, workspaceId: string, title: string): Promise<string> {
  const key = inboxPageKey(workspaceId);
  const row = await tx.get<{ value_json: string }>('SELECT value_json FROM settings WHERE key = ?', [key]);
  const id = row ? (JSON.parse(row.value_json) as string | null) : null;
  const page = id ? await tx.get<Page>('SELECT * FROM pages WHERE id = ?', [id]) : undefined;
  if (page && page.workspace_id === workspaceId && page.kind === 'page' && !page.deleted_at && !page.archived_at) return page.id;
  const created = await repos.pages.createIn(tx, { workspaceId, title, icon: '📥' });
  await repos.settings.set(key, created.id, tx);
  return created.id;
}

// ------------------------------------------------------------ one scan

export interface InboxScannerOptions {
  repos: Repos;
  files: InboxFolderFiles;
  /** The folder, so that markers of another folder are never used for this one. */
  root: string;
  /** Asked before every note: the workspace that is open. */
  workspaceId: () => string | null;
  inboxTitle: () => string;
  /** True when the scan should stop after the current file (quitting, folder removed). */
  stopped?: () => boolean;
  /** Puts committed notes safely on the disk before their files are moved. */
  persist?: () => Promise<void>;
  now?: () => number;
}

const sigOf = (f: { size: number; modified: number }) => `${f.size}:${f.modified}`;
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Remembers between scans which files are still changing. Callers must not run scans in parallel. */
export function createInboxScanner(o: InboxScannerOptions): { scan(): Promise<ScanResult> } {
  const now = o.now ?? Date.now;
  /** Name → what the file looked like, and since when. */
  let seen = new Map<string, { sig: string; since: number }>();
  /** Files with a lasting problem; read again only when they change. */
  let rejected = new Map<string, FailedFile>();

  const loadPending = async (): Promise<PendingMoves> => {
    const saved = await o.repos.settings.get<PendingMoves | null>(INBOX_PENDING_KEY, null);
    if (saved && saved.root === o.root && saved.files && typeof saved.files === 'object') return { root: o.root, files: { ...saved.files } };
    return { root: o.root, files: {} };
  };

  async function createNote(note: InboxNote, name: string, marker: PendingMove, pending: PendingMoves, workspaceId: string) {
    const next: PendingMoves = { root: o.root, files: { ...pending.files, [name]: marker } };
    await o.repos.db.transaction(async (tx) => {
      const parentId = await inboxPage(tx, o.repos, workspaceId, o.inboxTitle());
      const page = await o.repos.pages.createIn(tx, { workspaceId, parentId, title: note.title, content: note.content, webOrigin: note.webOrigin });
      for (const tag of note.tags) await o.repos.pages.addTagIn(tx, page.id, tag);
      await o.repos.settings.set(INBOX_PENDING_KEY, next, tx);
    });
    pending.files = next.files;
  }

  async function scan(): Promise<ScanResult> {
    const listing = await o.files.list();
    const pending = await loadPending();
    const savePending = () => o.repos.settings.set(INBOX_PENDING_KEY, pending);
    const result: ScanResult = { imported: 0, waiting: 0, more: listing.more, failed: [] };
    const fail = (name: string, sig: string, reason: InboxFailure, lasting = false) => {
      const failed = { name, reason, sig };
      result.failed.push(failed);
      if (lasting) rejected.set(name, failed);
    };
    for (const s of listing.skipped) fail(s.name, '', s.reason);

    const present = new Set([...listing.files, ...listing.skipped].map((f) => f.name));
    seen = new Map([...seen].filter(([name]) => present.has(name)));
    rejected = new Map([...rejected].filter(([name]) => present.has(name)));
    // The file left the inbox, so its marker has done its job. A cut-off listing proves nothing.
    if (!listing.more) {
      const gone = Object.keys(pending.files).filter((name) => !present.has(name));
      for (const name of gone) delete pending.files[name];
      if (gone.length) await savePending();
    }

    const toMove: { file: InboxFile; fresh: boolean }[] = [];
    for (const file of listing.files) {
      if (o.stopped?.()) return result;
      const { name } = file;
      const sig = sigOf(file);
      const marker = pending.files[name];
      if (marker?.sig === sig) {
        toMove.push({ file, fresh: false });
        continue;
      }
      const before = seen.get(name);
      if (before?.sig !== sig) seen.set(name, { sig, since: now() });
      if (!before || before.sig !== sig || now() - before.since < SETTLE_MS) {
        result.waiting++;
        continue;
      }
      const known = rejected.get(name);
      if (known?.sig === sig) {
        result.failed.push(known);
        continue;
      }
      if (result.imported >= MAX_PER_SCAN) {
        result.more = true;
        continue;
      }

      let read: InboxRead;
      try {
        read = await o.files.read(name);
      } catch (e) {
        const message = errorText(e);
        if (message === 'inbox-file-missing') continue;
        if (message === 'inbox-file-changed') {
          seen.delete(name);
          result.waiting++;
        } else {
          console.warn('inbox folder: read', message);
          fail(name, sig, 'read');
        }
        continue;
      }
      if (sigOf(read) !== sig) {
        seen.set(name, { sig: sigOf(read), since: now() });
        result.waiting++;
        continue;
      }
      const hash = await sha256Hex(read.bytes);
      if (marker?.hash === hash) {
        // Same content, only the time differs: this is the file that was imported already.
        marker.sig = sig;
        toMove.push({ file, fresh: false });
        continue;
      }
      const text = decodeUtf8(read.bytes);
      if (text === null) {
        fail(name, sig, 'encoding', true);
        continue;
      }
      if (!text.trim()) {
        fail(name, sig, 'empty', true);
        continue;
      }
      let note: InboxNote;
      try {
        note = parseInboxNote(name, text);
      } catch (e) {
        console.warn('inbox folder: convert', e);
        fail(name, sig, 'convert', true);
        continue;
      }
      const workspaceId = o.workspaceId();
      if (!workspaceId || o.stopped?.()) return result;
      try {
        await createNote(note, name, { hash, sig, target: read.target }, pending, workspaceId);
      } catch (e) {
        console.warn('inbox folder: save', e);
        fail(name, sig, 'save');
        continue;
      }
      // A file dropped under this name later has to settle like any other.
      seen.delete(name);
      result.imported++;
      toMove.push({ file, fresh: true });
    }

    if (toMove.some((m) => m.fresh)) await o.persist?.();
    for (const { file, fresh } of toMove) {
      if (o.stopped?.()) return result;
      const { name } = file;
      const marker = pending.files[name];
      try {
        let done = await o.files.move(name, marker.target, file);
        // Another file took the planned name since it was read: plan a new one, saved before use.
        for (let i = 0; done === 'exists' && fresh && i < 3; i++) {
          marker.target = (await o.files.read(name)).target;
          await savePending();
          done = await o.files.move(name, marker.target, file);
        }
        if (done === 'moved' || done === 'missing' || (done === 'exists' && !fresh)) {
          // `exists` for an older marker: its file was moved before a crash and this one was
          // dropped again. Without the marker, the next scans import it as a new note.
          delete pending.files[name];
          await savePending();
        }
        if (done === 'changed' || (done === 'exists' && !fresh)) result.waiting++;
        else if (done === 'exists') fail(name, sigOf(file), 'move');
      } catch (e) {
        console.warn('inbox folder: move', e);
        fail(name, sigOf(file), 'move');
      }
    }
    return result;
  }

  return { scan };
}
