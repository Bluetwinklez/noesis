import { describe, expect, it } from 'vitest';
import { docFromParagraphs } from '../../src/core/doc';
import { DIGEST_PAGE_CHARS, buildDigestInput, isDigestEmpty, type DigestPage, type DigestTask } from '../../src/core/weekly-digest';

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 6, 12);
const SINCE = NOW - 7 * DAY;
const page = (title: string, text: string, updatedDaysAgo: number, createdDaysAgo = 30): DigestPage => ({
  title,
  content_json: JSON.stringify(docFromParagraphs([text])),
  created_at: NOW - createdDaysAgo * DAY,
  updated_at: NOW - updatedDaysAgo * DAY,
});
const task = (title: string, status: string, completedDaysAgo: number | null, createdDaysAgo = 30): DigestTask => ({
  title,
  status,
  completed_at: completedDaysAgo === null ? null : NOW - completedDaysAgo * DAY,
  created_at: NOW - createdDaysAgo * DAY,
});

describe('weekly digest input', () => {
  it('includes only pages changed in the period, newest first, marked new or edited', () => {
    const input = buildDigestInput([page('Old', 'stale', 20), page('Edited', 'edited text', 3), page('Fresh', 'fresh text', 1, 1)], [], SINCE, NOW);
    expect(input.pages).toBe(2);
    expect(input.text).not.toContain('Old');
    expect(input.text.indexOf('## Fresh (new, 2026-12-05)')).toBeGreaterThan(0);
    expect(input.text.indexOf('## Fresh')).toBeLessThan(input.text.indexOf('## Edited (edited, 2026-12-03)'));
    expect(input.text.startsWith('Period: 2026-11-29 to 2026-12-06')).toBe(true);
  });

  it('never includes private text', () => {
    const input = buildDigestInput([page('Diary', 'public <private>secret plan</private> more <private>unclosed tail', 1)], [], SINCE, NOW);
    expect(input.text).toContain('public');
    expect(input.text).toContain('more');
    expect(input.text).not.toContain('secret plan');
    expect(input.text).not.toContain('unclosed tail');
  });

  it('truncates long pages and reports pages that did not fit', () => {
    const long = 'word '.repeat(2000);
    const one = buildDigestInput([page('Long', long, 1)], [], SINCE, NOW);
    expect(one.text.length).toBeLessThan(DIGEST_PAGE_CHARS + 200);
    const many = buildDigestInput([page('A', long, 1), page('B', long, 2), page('C', long, 3)], [], SINCE, NOW, 3400);
    expect(many.pages).toBe(2);
    expect(many.skippedPages).toBe(1);
  });

  it('skips edited pages with no text but keeps newly created empty ones', () => {
    const input = buildDigestInput([page('Blank old', '   ', 1), page('Blank new', '', 1, 1)], [], SINCE, NOW);
    expect(input.pages).toBe(1);
    expect(input.skippedPages).toBe(0);
    expect(input.text).toContain('## Blank new (new, 2026-12-05)\n(empty page)');
  });

  it('lists tasks completed and opened in the period', () => {
    const input = buildDigestInput(
      [],
      [task('Ship release', 'done', 2), task('Done long ago', 'done', 20), task('Write docs', 'todo', null, 1), task('Dropped', 'cancelled', null, 1), task('Old open', 'todo', null, 40)],
      SINCE,
      NOW,
    );
    expect(input.completedTasks).toBe(1);
    expect(input.openedTasks).toBe(1);
    expect(input.text).toContain('## Tasks completed\n- Ship release');
    expect(input.text).toContain('## Tasks opened\n- Write docs');
    expect(input.text).not.toContain('Dropped');
    expect(isDigestEmpty(input)).toBe(false);
  });

  it('reports an empty week', () => {
    expect(isDigestEmpty(buildDigestInput([page('Old', 'x', 30)], [task('Old', 'todo', null, 30)], SINCE, NOW))).toBe(true);
  });

  it('charges task headings, rows and separators to the same budget', () => {
    const tasks = Array.from({ length: 3 }, () => task('a'.repeat(500), 'todo', null, 1));
    const input = buildDigestInput([page('Note', 'recent text', 1)], tasks, SINCE, NOW, 310);
    expect(input.text.length).toBeLessThanOrEqual(310);
    expect(input.text).toContain('## Tasks opened\n- ' + 'a'.repeat(200));
    expect(input.text).not.toContain('a'.repeat(201));
    expect(input.openedTasks).toBe(1);
  });
});
