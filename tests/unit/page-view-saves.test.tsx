// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ComponentProps } from 'react';
import { DialogHost } from '../../src/components/ui';
import { flushAllWrites } from '../../src/app/pendingWrites';
import { DEFAULT_PREFS, useApp } from '../../src/app/state';
import type { SqlValue } from '../../src/core/db/driver';
import { NodeDriver } from '../../src/core/db/node-driver';
import { docFromParagraphs } from '../../src/core/doc';
import { openStore, type Repos } from '../../src/core/store';
import { PageView } from '../../src/features/pages/PageView';
import type { NoteEditor } from '../../src/editor/Editor';

type EditorProps = ComponentProps<typeof NoteEditor>;
/** What the page currently shows: the props of the mounted editor and the document "typed" into it. */
const shown = vi.hoisted(() => ({ props: null as unknown, doc: null as unknown }));

vi.mock('../../src/editor/Editor', async (importOriginal) => {
  const { useEffect, useState } = await import('react');
  return {
    ...(await importOriginal<object>()),
    NoteEditor(props: EditorProps) {
      const [initial] = useState(props.initialContent);
      useEffect(() => {
        shown.doc = initial;
        props.onReady?.({ isDestroyed: false, getJSON: () => shown.doc, getText: () => '', on: () => undefined, off: () => undefined, commands: { setContent: (doc: unknown) => type(doc) } } as never);
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, []);
      shown.props = props;
      return null;
    },
  };
});
vi.mock('../../src/editor/comments', async (importOriginal) => ({ ...(await importOriginal<object>()), CommentList: () => null }));
vi.mock('../../src/editor/footnote', async (importOriginal) => ({ ...(await importOriginal<object>()), FootnoteList: () => null }));
vi.mock('../../src/features/graph/LocalGraph', () => ({ LocalGraph: () => null }));

function type(doc: unknown) {
  shown.doc = doc;
  (shown.props as EditorProps).onChange(doc as never, { getText: () => '' } as never);
}
const typeText = (text: string) => act(() => type(docFromParagraphs([text])));
const shownText = () => JSON.stringify(shown.doc);

/** Lets a test hold or fail single statements, as a busy disk or a lock would. */
class ControlledDriver extends NodeDriver {
  before: (sql: string) => Promise<void> | void = () => undefined;
  override async exec(sql: string, params: SqlValue[] = []) {
    await this.before(sql);
    return super.exec(sql, params);
  }
}

const sleep = (ms: number) => act(() => new Promise<void>((r) => setTimeout(r, ms)));
function gate() {
  let open!: () => void;
  const wait = new Promise<void>((r) => { open = r; });
  return { wait, open };
}

describe('page body saves and writes made outside the editor', () => {
  let driver: ControlledDriver;
  let repos: Repos;
  let pageId: string;
  let workspaceId: string;

  beforeEach(async () => {
    shown.doc = shown.props = null;
    driver = new ControlledDriver();
    repos = await openStore(driver);
    workspaceId = (await repos.workspaces.create('Main')).id;
    pageId = (await repos.pages.create({ workspaceId, title: 'Note', content: docFromParagraphs(['Start']) })).id;
    useApp.setState({ repos, workspaceId, lang: 'en', prefs: { ...DEFAULT_PREFS }, toasts: [], pageReloads: {}, route: { name: 'page', id: pageId } });
  });
  afterEach(async () => {
    driver.before = () => undefined;
    cleanup();
    await flushAllWrites();
    await driver.close();
  });

  const open = async () => {
    const view = render(<><PageView id={pageId} /><DialogHost labels={{ ok: 'OK', cancel: 'Cancel' }} /></>);
    await waitFor(() => expect(shownText()).toContain('Start'));
    return view;
  };
  const stored = async () => (await repos.pages.get(pageId))!.content_json!;
  const history = async () => (await repos.pages.listSnapshots(pageId)).map((s) => s.content_json).join('\n');
  /** Another process replaces the body: no snapshot, no notice to the app. */
  const writeOutside = (text: string) =>
    driver.exec('UPDATE pages SET content_json = ? WHERE id = ?', [JSON.stringify(docFromParagraphs([text])), pageId]);
  const detect = () => act(async () => { useApp.getState().bump(); });
  const conflicts = () => useApp.getState().toasts.filter((x) => x.message.includes('changed outside'));

  it('a slow save followed by another one is not taken for an external write', async () => {
    await open();
    const slow = gate();
    driver.before = (sql) => (sql === 'COMMIT' ? slow.wait : undefined);
    typeText('First');
    await sleep(600);
    typeText('First and second');
    await sleep(600);
    slow.open();
    await act(flushAllWrites);
    expect(await stored()).toContain('First and second');
    expect(conflicts()).toHaveLength(0);
  });

  it('the retry of a failed save never overwrites newer text', async () => {
    await open();
    let failures = 1;
    driver.before = (sql) => { if (sql === 'BEGIN IMMEDIATE' && failures-- > 0) throw new Error('database is locked'); };
    typeText('Older');
    await sleep(520);
    typeText('Older, then newer');
    await sleep(100);
    // Leaving the field saves at once, while the failed save is still waiting for its retry.
    await act(flushAllWrites);
    await sleep(800);
    expect(await stored()).toContain('Older, then newer');
    expect(conflicts()).toHaveLength(0);
  });

  it('text typed while an outside change is being loaded is kept, and so is the outside version', async () => {
    await open();
    await writeOutside('Outside');
    const slow = gate();
    driver.before = (sql) => (sql.startsWith('SELECT * FROM pages WHERE id') ? slow.wait : undefined);
    await detect();
    typeText('Typed meanwhile');
    slow.open();
    await sleep(50);
    expect(shownText()).toContain('Typed meanwhile');
    await sleep(600);
    await act(flushAllWrites);
    expect(await stored()).toContain('Typed meanwhile');
    expect(await history()).toContain('Outside');
    expect(conflicts()).toHaveLength(1);
  });

  it('an outside write over text that was just saved leaves that text in the history', async () => {
    await open();
    typeText('Minutes of work');
    await act(flushAllWrites);
    // Another save within the five minutes takes no periodic snapshot.
    typeText('Minutes of work, finished');
    await act(flushAllWrites);
    await writeOutside('Outside');
    await detect();
    await waitFor(() => expect(shownText()).toContain('Outside'));
    await act(flushAllWrites);
    expect(await history()).toContain('Minutes of work, finished');
    expect(conflicts()).toHaveLength(0);
  });

  it('text typed while a replaced page is loading again is kept, and so is the other version', async () => {
    await open();
    await writeOutside('Outside');
    const slow = gate();
    driver.before = (sql) => (sql.startsWith('SELECT * FROM pages WHERE id') ? slow.wait : undefined);
    await act(async () => useApp.getState().markPageReplaced(pageId));
    typeText('Typed meanwhile');
    slow.open();
    await sleep(600);
    await act(flushAllWrites);
    expect(shownText()).toContain('Typed meanwhile');
    expect(await stored()).toContain('Typed meanwhile');
    expect(await history()).toContain('Outside');
  });

  it('an in-app replacement does not discard text typed after its flush', async () => {
    await open();
    await act(flushAllWrites);
    typeText('Typed during the approval');
    await repos.pages.saveContent(pageId, docFromParagraphs(['From the assistant']));
    await act(async () => useApp.getState().markPageReplaced(pageId));
    await sleep(600);
    await act(flushAllWrites);
    expect(shownText()).toContain('Typed during the approval');
    expect(await stored()).toContain('Typed during the approval');
    expect(await history()).toContain('From the assistant');
  });

  it('text that cannot be saved because the page was locked outside goes to the history', async () => {
    await open();
    await driver.exec('UPDATE pages SET is_locked = 1 WHERE id = ?', [pageId]);
    typeText('Typed before the lock was seen');
    await act(flushAllWrites);
    expect(await stored()).toContain('Start');
    expect(await history()).toContain('Typed before the lock was seen');
  });

  it('a page opened again while its last save is running shows the saved text and has no conflict', async () => {
    const first = await open();
    const slow = gate();
    driver.before = (sql) => (sql === 'COMMIT' ? slow.wait : undefined);
    typeText('One');
    await sleep(600);
    typeText('One two');
    first.unmount();
    shown.doc = null;
    render(<PageView id={pageId} />);
    slow.open();
    await waitFor(() => expect(shownText()).toContain('One two'));
    typeText('One two three');
    await act(flushAllWrites);
    expect(await stored()).toContain('One two three');
    expect(conflicts()).toHaveLength(0);
  });

  it('quitting right after leaving a page waits for a save that is being retried', async () => {
    const view = await open();
    let failures = 1;
    driver.before = (sql) => { if (sql === 'BEGIN IMMEDIATE' && failures-- > 0) throw new Error('database is locked'); };
    typeText('Last words');
    view.unmount();
    await flushAllWrites();
    expect(await stored()).toContain('Last words');
  });

  it("a page whose links the app itself rewrote reloads instead of reporting a conflict later", async () => {
    const source = await repos.pages.create({ workspaceId, title: 'Source', content: docFromParagraphs(['x']) });
    const target = await repos.pages.create({ workspaceId, title: 'Target', content: docFromParagraphs(['y']) });
    const doc = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Start' }, { type: 'pageMention', attrs: { id: source.id, label: 'Source' } }] }] };
    await repos.pages.saveContent(pageId, doc);
    await open();
    const merged = await repos.pages.mergePages(workspaceId, target.id, [source.id]);
    expect(merged.redirectedPages).toBe(1);
    await detect();
    await waitFor(() => expect(shownText()).toContain(target.id));
  });

  it('restoring a version keeps the replaced text in the history', async () => {
    await open();
    await writeOutside('Outside');
    typeText('My own text');
    await act(flushAllWrites);
    expect(conflicts()).toHaveLength(1);
    await act(async () => conflicts()[0].action!.run());
    const dialog = await screen.findByRole('dialog');
    fireEvent.click((await within(dialog).findAllByRole('button', { name: 'Restore' }))[0]);
    fireEvent.click(await screen.findByRole('button', { name: 'OK' }));
    await waitFor(() => expect(shownText()).toContain('Outside'));
    await act(flushAllWrites);
    expect(await stored()).toContain('Outside');
    expect(await history()).toContain('My own text');
  });

  it('refreshes that change nothing in the body leave the editor and history alone', async () => {
    await open();
    const before = shown.doc;
    await repos.pages.updateMeta(pageId, { title: 'Renamed outside' });
    await detect();
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Page title' })).toHaveValue('Renamed outside'));
    expect(shown.doc).toBe(before);
    expect(await history()).toBe('');
  });

  it('an unsaved title survives a body that is reloaded', async () => {
    await open();
    await writeOutside('Outside');
    fireEvent.change(screen.getByRole('textbox', { name: 'Page title' }), { target: { value: 'My title' } });
    await detect();
    await waitFor(() => expect(shownText()).toContain('Outside'));
    await act(flushAllWrites);
    expect((await repos.pages.get(pageId))!.title).toBe('My title');
  });
});

describe('NoteEditor', () => {
  it('locking a page is not an edit', async () => {
    const { NoteEditor: Real } = await vi.importActual<typeof import('../../src/editor/Editor')>('../../src/editor/Editor');
    const onChange = vi.fn();
    const props = { pageId: 'p', initialContent: docFromParagraphs(['Text']), onChange };
    const view = render(<Real {...props} editable />);
    await sleep(20);
    view.rerender(<Real {...props} editable={false} />);
    await sleep(20);
    expect(view.container.querySelector('.noesis-editor')).toHaveAttribute('contenteditable', 'false');
    expect(onChange).not.toHaveBeenCalled();
    cleanup();
  });
});

