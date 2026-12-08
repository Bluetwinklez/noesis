import { beforeEach, describe, expect, it } from 'vitest';
import { Schema } from '@tiptap/pm/model';
import type { Repos } from '../../src/core/store';
import type { DocNode } from '../../src/core/doc';
import { eligibleLinkText, findMentionRanges, linkedPageIds, LinkTitleIndex, LINK_TEXT_LIMIT, suggestLinks } from '../../src/core/link-suggestions';
import { memoryStore } from '../helpers';

const schema = new Schema({
  nodes: {
    doc: { content: 'block+' },
    paragraph: { group: 'block', content: 'inline*' },
    codeBlock: { group: 'block', content: 'text*', code: true, marks: '' },
    text: { group: 'inline' },
    pageMention: { group: 'inline', inline: true, atom: true, attrs: { id: {}, label: {} } },
  },
  marks: { bold: {}, code: { code: true }, link: { attrs: { href: {} } } },
});

const textNode = (text: string, ...marks: NonNullable<DocNode['marks']>): DocNode => ({ type: 'text', text, marks });
const paragraph = (...content: DocNode[]): DocNode => ({ type: 'paragraph', content });
const documentWith = (...content: DocNode[]) => schema.nodeFromJSON({ type: 'doc', content });

describe('suggestLinks (local, offline)', () => {
  it('matches NFC-equivalent titles and returns offsets into the original UTF-16 text', () => {
    const pasted = '🧭 I\u0307stanbul and Évreux';
    expect(findMentionRanges(pasted, 'İstanbul')).toEqual([{ from: 3, to: 12 }]);
    expect(findMentionRanges(pasted, 'E\u0301vreux')).toEqual([{ from: 17, to: 23 }]);
    expect(suggestLinks(pasted, [], [{ id: 'city', title: 'İstanbul' }])).toEqual([
      { id: 'city', title: 'İstanbul', count: 1 },
    ]);
  });

  it('finds whole-word case-insensitive mentions and counts occurrences', () => {
    const candidates = [
      { id: 'p-paris', title: 'Paris' },
      { id: 'p-rome', title: 'Rome' },
      { id: 'p-lisbon', title: 'Lisbon' },
    ];
    const out = suggestLinks(
      'We flew to paris in spring, spent a week in PARIS, and took a train to Rome.',
      [],
      candidates,
    );
    expect(out).toEqual([
      { id: 'p-paris', title: 'Paris', count: 2 },
      { id: 'p-rome', title: 'Rome', count: 1 },
    ]);
  });

  it('enforces Unicode whole-word boundaries for letters and digits', () => {
    const candidates = [
      { id: 'p-art', title: 'Art' },
      { id: 'p-cay', title: 'Çay' },
      { id: 'p-es', title: 'ES2020' },
    ];
    const noMatch = suggestLinks('Start a smart cart party near Çayır with ES20201.', [], candidates);
    expect(noMatch).toEqual([]);

    const withPunctuation = suggestLinks("Modern (art), art's value, sıcak çay, and ES2020.", [], candidates);
    expect(withPunctuation).toEqual([
      { id: 'p-es', title: 'ES2020', count: 1 },
      { id: 'p-art', title: 'Art', count: 2 },
      { id: 'p-cay', title: 'Çay', count: 1 },
    ]);
  });

  it('handles Turkish İ/i and I/ı alongside default English I/i casing', () => {
    const candidates = [
      { id: 'p-ist', title: 'İstanbul' },
      { id: 'p-isik', title: 'Işık' },
      { id: 'p-idx', title: 'Index' },
    ];
    const out = suggestLinks(
      "Bu yaz istanbul ve İSTANBUL'da doğal ışık, IŞIK, see the index and INDEX.",
      [],
      candidates,
    );
    expect(out).toEqual([
      { id: 'p-ist', title: 'İstanbul', count: 2 },
      { id: 'p-idx', title: 'Index', count: 2 },
      { id: 'p-isik', title: 'Işık', count: 2 },
    ]);
  });

  it('ignores short titles (< 3 chars), Untitled, self/linked ids, empty text, and honours limit', () => {
    const candidates = [
      { id: 'p-self', title: 'Self Page' },
      { id: 'p-linked', title: 'Already Linked' },
      { id: 'p-short', title: 'AI' },
      { id: 'p-spaces', title: '  Go  ' },
      { id: 'p-untitled', title: 'Untitled' },
      { id: 'p-untitled-lower', title: 'untitled' },
      { id: 'p-alpha', title: 'Alpha' },
      { id: 'p-beta', title: 'Beta' },
    ];
    const text = 'Self Page, Already Linked, AI, Go, Untitled, Alpha, and Beta.';
    expect(suggestLinks(text, ['p-self', 'p-linked'], candidates)).toEqual([
      { id: 'p-alpha', title: 'Alpha', count: 1 },
      { id: 'p-beta', title: 'Beta', count: 1 },
    ]);
    expect(suggestLinks(text, ['p-self', 'p-linked'], candidates, 1)).toEqual([
      { id: 'p-alpha', title: 'Alpha', count: 1 },
    ]);
    expect(suggestLinks(text, [], candidates, 0)).toEqual([]);
    expect(suggestLinks('   ', [], candidates)).toEqual([]);
  });

  it('prefers longer titles, then higher count, then alphabetical order', () => {
    const candidates = [
      { id: 'p-react', title: 'React' },
      { id: 'p-router', title: 'React Router' },
      { id: 'p-zeta', title: 'Zeta' },
      { id: 'p-beta', title: 'Beta' },
    ];
    const out = suggestLinks(
      'We use React Router with React and React again. Mention Beta once and Zeta twice: Zeta.',
      [],
      candidates,
    );
    expect(out.map((s) => s.title)).toEqual(['React Router', 'React', 'Zeta', 'Beta']);
  });

  it('escapes regex metacharacters in titles and maps exact UTF-16 ranges after Turkish İ', () => {
    const text = 'İstanbul notes cover C++ (v2) and index lookups.';
    expect(suggestLinks(text, [], [{ id: 'p-cpp', title: 'C++ (v2)' }])).toEqual([
      { id: 'p-cpp', title: 'C++ (v2)', count: 1 },
    ]);
    const idxRanges = findMentionRanges(text, 'Index');
    expect(idxRanges).toHaveLength(1);
    expect(text.slice(idxRanges[0].from, idxRanges[0].to)).toBe('index');
  });
});

describe('eligible editor text', () => {
  it('excludes case-insensitive private markers and spans across marks and blocks', () => {
    const doc = documentWith(
      paragraph(textNode('<PRI'), textNode('VATE>', { type: 'bold' }), textNode(' Project Atlas')),
      paragraph(textNode('Project Atlas </private> Project Atlas </PRIVATE>')),
      paragraph(textNode('<private> Project Atlas')),
      paragraph(textNode('Project Atlas')),
    );
    const ranges = eligibleLinkText(doc);
    const index = new LinkTitleIndex([{ id: 'private', title: 'private' }, { id: 'atlas', title: 'Project Atlas' }]);
    expect(index.suggestions(ranges, [])).toEqual([{ id: 'atlas', title: 'Project Atlas', count: 1 }]);
    expect(findMentionRanges(ranges, 'private')).toEqual([]);
    const [match] = findMentionRanges(ranges, 'Project Atlas');
    expect(match.from).toBe(doc.child(0).nodeSize + 1 + 'Project Atlas </private> '.length);
  });

  it('excludes code, inline code, hyperlinks and mentions and respects boundaries at excluded nodes', () => {
    const linked = { type: 'link', attrs: { href: 'noesis://page/linked' } };
    const doc = documentWith(
      { type: 'codeBlock', content: [textNode('Project Atlas')] },
      paragraph(textNode('Project Atlas', { type: 'code' })),
      paragraph(textNode('Project Atlas', linked)),
      paragraph({ type: 'pageMention', attrs: { id: 'mentioned', label: 'Project Atlas' } }),
      paragraph(textNode('my', linked), textNode('Project Atlas')),
      paragraph(textNode('Project ')),
      paragraph(textNode('Atlas')),
    );
    const ranges = eligibleLinkText(doc);
    expect(new LinkTitleIndex([{ id: 'atlas', title: 'Project Atlas' }]).suggestions(ranges, [])).toEqual([]);
    expect(findMentionRanges(ranges, 'Project Atlas')).toEqual([]);
    expect(linkedPageIds(doc)).toEqual(new Set(['linked', 'mentioned']));
  });

  it('finds the first occurrence across formatting with ProseMirror offsets', () => {
    const doc = documentWith(paragraph(textNode('See '), textNode('Project', { type: 'bold' }), textNode(' Atlas and Project Atlas')));
    const ranges = eligibleLinkText(doc);
    expect(new LinkTitleIndex([{ id: 'atlas', title: 'Project Atlas' }]).suggestions(ranges, [])[0]?.count).toBe(2);
    expect(findMentionRanges(ranges, 'Project Atlas')).toEqual([{ from: 5, to: 18 }, { from: 23, to: 36 }]);
  });

  it('caps matching while retaining the context needed to reject a partial word at the cutoff', () => {
    const candidates = Array.from({ length: 5_000 }, (_, id) => ({ id: String(id), title: `Project ${id}` }));
    const filler = ' '.repeat(LINK_TEXT_LIMIT - 'Project 42'.length);
    expect(suggestLinks(`${filler}Project 420 and Project 42`, [], candidates)).toEqual([]);
    const doc = documentWith(paragraph(textNode(`Project 42${filler}Project 43`)));
    expect(new LinkTitleIndex(candidates).suggestions(eligibleLinkText(doc), [])).toEqual([
      { id: '42', title: 'Project 42', count: 1 },
    ]);
  });
});

describe('PageRepo.linkTitleIndex', () => {
  let s: Repos;
  let ws: string;

  beforeEach(async () => {
    s = await memoryStore();
    ws = (await s.workspaces.create('Main')).id;
  });

  it('suggests unlinked workspace pages and skips linked, trashed, template, archived and foreign pages', async () => {
    const istanbul = await s.pages.create({ workspaceId: ws, title: 'İstanbul' });
    const linked = await s.pages.create({ workspaceId: ws, title: 'Project Alpha' });
    const trashed = await s.pages.create({ workspaceId: ws, title: 'Trashed Note' });
    await s.pages.trash(trashed.id);
    const archived = await s.pages.create({ workspaceId: ws, title: 'Archived Note' });
    await s.pages.setArchived(archived.id, true);
    await s.pages.create({ workspaceId: ws, title: 'Meeting Template', isTemplate: true });

    const otherWs = (await s.workspaces.create('Other')).id;
    await s.pages.create({ workspaceId: otherWs, title: 'Foreign Page' });

    const source = await s.pages.create({
      workspaceId: ws,
      title: 'Journal',
      content: {
        type: 'doc',
        content: [
          {
            type: 'paragraph',
            content: [
              {
                type: 'text',
                text: 'Journal mentions istanbul, Trashed Note, Archived Note, Meeting Template, Foreign Page and ',
              },
              { type: 'pageMention', attrs: { id: linked.id, label: linked.title } },
              { type: 'text', text: '.' },
            ],
          },
        ],
      },
    });

    const doc = schema.nodeFromJSON(JSON.parse(source.content_json!));
    const ranges = eligibleLinkText(doc);
    const linkedIds = linkedPageIds(doc).add(source.id);
    const index = await s.pages.linkTitleIndex(source.id);
    const out = index.suggestions(ranges, linkedIds);
    expect(out).toEqual([{ id: istanbul.id, title: 'İstanbul', count: 1 }]);
    expect(await s.pages.linkTitleIndex(source.id)).toBe(index);
    await s.pages.updateMeta(istanbul.id, { title: 'Journal' });
    const refreshed = await s.pages.linkTitleIndex(source.id);
    expect(refreshed).not.toBe(index);
    expect(refreshed.suggestions(ranges, linkedIds)).toEqual([{ id: istanbul.id, title: 'Journal', count: 1 }]);
    expect((await s.pages.linkTitleIndex('missing-id')).suggestions(ranges, linkedIds)).toEqual([]);
  });
});
