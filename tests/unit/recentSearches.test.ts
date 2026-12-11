import { describe, expect, it } from 'vitest';
import { MAX_RECENT, addRecent } from '../../src/lib/recentSearches';

describe('recent searches', () => {
  it('puts the newest search first and keeps each one once', () => {
    expect(addRecent(['basalt', 'tomatoes'], 'Tomatoes')).toEqual(['Tomatoes', 'basalt']);
  });

  it('tidies spaces and ignores empty searches', () => {
    expect(addRecent([], '  sea   glass ')).toEqual(['sea glass']);
    expect(addRecent(['a'], '   ')).toEqual(['a']);
  });

  it('never keeps a search with a private section', () => {
    expect(addRecent(['a'], 'pin <private>1234</private>')).toEqual(['a']);
  });

  it('keeps only the latest few', () => {
    let list: string[] = [];
    for (let i = 0; i < MAX_RECENT + 3; i++) list = addRecent(list, `q${i}`);
    expect(list).toHaveLength(MAX_RECENT);
    expect(list[0]).toBe(`q${MAX_RECENT + 2}`);
  });
});
