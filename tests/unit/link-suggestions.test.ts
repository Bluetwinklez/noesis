import { beforeEach, describe, expect, it } from 'vitest';
import type { Repos } from '../../src/core/store';
import { findMentionRanges, suggestLinks } from '../../src/core/link-suggestions';
import { memoryStore } from '../helpers';

describe('suggestLinks (local, offline)', () => {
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

describe('PageRepo.suggestLinks', () => {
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

    const out = await s.pages.suggestLinks(source.id);
    expect(out).toEqual([{ id: istanbul.id, title: 'İstanbul', count: 1 }]);
    expect(await s.pages.suggestLinks('missing-id')).toEqual([]);
  });
});
